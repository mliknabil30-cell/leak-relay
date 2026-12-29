'use strict';
// وسيط: رسائل واتساب المحوَّلة إلى بوت تيليغرام -> استخراج الحقول (نصوص وصور) -> تعبئة نموذج الإبلاغ.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');

const env = process.env;
const TOKEN = env.TELEGRAM_TOKEN;
// يمكن وضع عدة أرقام محادثات مفصولة بفاصلة في TELEGRAM_CHAT_ID (مثال: 123,456)
const ALLOWED = String(env.TELEGRAM_CHAT_ID || '').split(',').map((x) => x.trim()).filter(Boolean);
const isAllowed = (id) => ALLOWED.includes(String(id));
const FORM_URL = env.FORM_URL;
const GEMINI_KEY = env.GEMINI_API_KEY;
const GEMINI_MODEL = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const DEFAULT_PHONE = env.DEFAULT_PHONE || '58304844';
const DEF_DELEGATION = env.DEFAULT_DELEGATION || '';
const DEF_LEAK = env.DEFAULT_LEAK || 'tuyau';
const DEF_METER = env.DEFAULT_METER || '';

const DELEGATIONS = [
  'صفاقس الجنوبية', 'طينة', 'عقارب',
  'الغريبة', 'بئر علي بن خليفة', 'الصخيرة', 'المحرس',
];
const LEAK_TYPES = {
  tuyau: { match: 'بالأنبوب', label: 'تسرب بالأنبوب' },
  canalisation: { match: 'بالقناة', label: 'تسرب بالقناة' },
  coffret: { match: 'بصندوق العداد', label: 'تسرب بصندوق العداد' },
};

// تخزين مؤقت للبلاغات الناقصة بانتظار اختيار المستخدم عبر الأزرار التفاعلية
const PENDING_FILE = path.join(os.tmpdir(), 'leak_bot_pending.json');
const STATS_FILE = path.join(os.tmpdir(), 'leak_bot_stats.json');

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function saveJson(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch (_) {}
}
function recordStat(d) {
  const today = new Date().toISOString().slice(0, 10);
  const all = loadJson(STATS_FILE, {});
  const s = all[today] || { total: 0, reminders: 0, urgent: 0, byDelegation: {} };
  s.total += 1;
  if (d.isReminder) s.reminders += 1;
  if (d.isUrgent) s.urgent += 1;
  s.byDelegation[d.delegation] = (s.byDelegation[d.delegation] || 0) + 1;
  all[today] = s;
  saveJson(STATS_FILE, all);
}

// ---------- أدوات مساعدة ----------
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
function toLatinDigits(s) {
  return String(s || '').replace(/[٠-٩]/g, (d) => AR_DIGITS.indexOf(d));
}
function normPhone(s) {
  let d = toLatinDigits(s).replace(/\D/g, '');
  if (d.startsWith('00216')) d = d.slice(5);
  else if (d.startsWith('216') && d.length === 11) d = d.slice(3);
  return /^\d{8}$/.test(d) ? d : null;
}
function normMeter(s) {
  const d = toLatinDigits(s).replace(/[^\d]/g, '');
  return d.length >= 1 ? d : null;
}
function clean(s) {
  const t = String(s == null ? '' : s).trim();
  return t || null;
}

// معالجة وتنسيق رقم العداد / عقد الاشتراك ليتوافق مع بنك المعلومات (إقليم 34)
function processMeterNumber(rawMeter) {
  const d = normMeter(rawMeter);
  if (!d) return { meter: null, note: null, reject: null };

  // 1. عقد جديد مسبوق برمز الإقليم 34 (9 أرقام: 34 + 7 أرقام تبدأ بـ 59 فما فوق)
  if (d.length === 9 && d.startsWith('34') && Number(d.slice(2, 4)) >= 59) {
    return { meter: d.slice(2), note: 'حُذف رمز الإقليم 34 للاكتفاء بالعقد الجديد (7 أرقام)', reject: null };
  }

  // 2. عقد جديد مباشرة (7 أرقام ويبدأ بـ 59 فما فوق)
  if (d.length === 7 && Number(d.slice(0, 2)) >= 59) {
    return { meter: d, note: null, reject: null };
  }

  // 3. عقد قديم يبدأ برمز الإقليم الصحيح 34 (من 3 إلى 8 أرقام)
  if (d.startsWith('34') && d.length >= 3 && d.length <= 8) {
    const sub = d.slice(2);
    const fixed = '34' + sub.padStart(6, '0');
    const note = d !== fixed ? `صُحّح العقد القديم من ${d} إلى ${fixed}` : null;
    return { meter: fixed, note, reject: null };
  }

  // 4. فحص رموز الأقاليم الأخرى (مثل 33، 35، 31...)
  const prefix2 = Number(d.slice(0, 2));
  if (
    prefix2 !== 34 &&
    ((d.length >= 6 && d.length <= 8 && prefix2 < 59) ||
      (d.length === 9 && Number(d.slice(2, 4)) >= 59))
  ) {
    return {
      meter: null,
      note: null,
      reject: `عقد الاشتراك (${d}) يبدأ برمز إقليم غير 34 ولا يتبع إقليم صفاقس`,
    };
  }

  // 5. عقد قديم بدون رمز الإقليم 34 (من 1 إلى 6 أرقام، مثل 20477 -> 34020477)
  if (d.length >= 1 && d.length <= 6) {
    const fixed = '34' + d.padStart(6, '0');
    return { meter: fixed, note: `أُضيف رمز الإقليم 34 والأصفار (${d} -> ${fixed})`, reject: null };
  }

  return { meter: d, note: null, reject: null };
}

// ---------- تيليغرام ----------
async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return r.json();
}
const say = (chat_id, text, extra = {}) =>
  tg('sendMessage', { chat_id, text: text.slice(0, 3900), ...extra });

async function sendPhoto(chat_id, buf, caption) {
  const fd = new FormData();
  fd.append('chat_id', String(chat_id));
  fd.append('caption', caption.slice(0, 900));
  fd.append('photo', new Blob([buf], { type: 'image/png' }), 'screen.png');
  await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: fd });
}

async function downloadTgFile(fileId, idx) {
  const info = await tg('getFile', { file_id: fileId });
  const filePath = info?.result?.file_path;
  if (!filePath) return null;
  const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${filePath}`);
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = path.extname(filePath) || '.jpg';
  const mime = ext.toLowerCase() === '.png' ? 'image/png' : 'image/jpeg';
  const localPath = path.join(os.tmpdir(), `leak_${Date.now()}_${idx}${ext}`);
  fs.writeFileSync(localPath, buf);
  return { localPath, base64: buf.toString('base64'), mime };
}

// ---------- Gemini ----------
async function extract(text, images = []) {
  const prompt = `أنت تستخرج بيانات بلاغات تسرب مياه من رسالة واتساب (بالدارجة التونسية أو العربية أو الفرنسية) ومن الصور المرفقة إن وُجدت (${images.length} صور مرفقة، مرقمة من 0 إلى ${Math.max(0, images.length - 1)}).
ملاحظة هامة: قد تحتوي الرسالة على بلاغ واحد أو عدة بلاغات منفصلة (مثلاً تسرب في طريق قابس وتسرب آخر في طريق قرمدة). افصل بينها حسب المعنى وأرجع مصفوفة JSON (Array) تحتوي على كائن لكل بلاغ.
ضع null لأي حقل غير مذكور صراحة. لا تخمّن ولا تخترع قيماً.

قواعد قراءة الصور وصناديق العدادات المجمعة:
- إذا ظهرت صورة لصندوق عداد أو فاتورة ماء، استخرج رقم العداد أو مرجع الاشتراك في حقل meter.
- انتبه: في صناديق العدادات المجمعة (نوريس)، قد يُكتب رقما اشتراك فوق بعضهما (مثلاً "34 35414" في الأعلى و "87446" في الأسفل). لا تدمجهما في رقم واحد! ضع الرقم الأول في meter، وضع الرقم الثاني في secondary_meters كقائمة مثل ["87446"].
- لا تستنتج leak_type من مجرد صورة باب صندوق مغلق أو فاتورة؛ استنتجه من الصورة فقط إذا ظهر ماء متسرب أو حفرة بوضوح في صندوق العداد (coffret) أو الطريق/القناة.

حقول كل كائن في المصفوفة:
- meter: رقم العداد أو مرجع الاشتراك الأساسي (أرقام فقط) أو null
- secondary_meters: مصفوفة أرقام العدادات الإضافية في نفس الصندوق المجمع إن وُجدت، أو []
- delegation: واحدة حرفياً من ${JSON.stringify(DELEGATIONS)}. ضعها إن ذُكرت صراحة. وإن لم تُذكر لكن الحي أو الشارع معروف بوضوح تام أنه يتبع واحدة منها فضعها وضع delegation_inferred=true. وإلا null
- delegation_inferred: true أو false
- km: رقم النقطة الكيلومترية للطريق إن ذُكر (مثل «الكلم 5» أو «كلم 5» فتكون 5) أو null. لا تضع مسافة بعيدة عن معلم
- in_gabes: true فقط إن كان العنوان يدل بوضوح على مدينة أو ولاية قابس (أما «طريق قابس» في صفاقس فهي false دائماً)، وإلا false
- in_sfax_medina: true فقط إن كان العنوان يتبع معتمدية «صفاقس المدينة» أو وسط المدينة (باب بحر، المدينة العتيقة، الناصرية...) وليس إقليم صفاقس الجنوبية، وإلا false
- leak_type: "tuyau" (تسرب بأنبوب) أو "canalisation" (تسرب بالقناة/canalisation) أو "coffret" (تسرب بصندوق العداد/coffret compteur) أو null
- place: مكان التسرب (الحي، الشارع، علامة قريبة) كما ورد أو null
- phone: رقم هاتف صاحب البلاغ (8 أرقام) أو null
- name: اسم صاحب البلاغ أو null
- is_reminder: true إذا كانت الرسالة تذكيراً ببلاغ سابق (مثل: «تذكير»، «تم الإبلاغ عليها سابقاً»، «لم يتم التدخل»، «عاودنا بلغنا»، «مازال التسرب»)، وإلا false
- first_report_date: تاريخ البلاغ الأول إن ذُكر في النص (مثل "12/12/2026" أو "يوم الاثنين") أو null
- is_urgent: true إذا كان البلاغ يدل على حالة طارئة أو خطيرة (مثل: «الماء قاطع»، «دار غرقت»، «فايض برشا»، «كاسور كبير»، «الطريق مقطوعة»، «خطر»)، وإلا false
- notes: أي معلومة إضافية مفيدة (حجم التسرب، منذ متى) أو null
- raw_snippet: الجزء النصي الخاص بهذا البلاغ تحديداً من الرسالة (مختصر في سطر واحد) أو null
- image_indices: مصفوفة أرقام الصور (0-based) التابعة لهذا البلاغ تحديداً (مثلاً [0] أو [0, 1])، أو [] إذا لم تكن له صور

الرسالة النصية:
` + '"""' + (text || '(لا يوجد نص مرافق، اعتمد على الصور)') + '"""';

  const parts = [{ text: prompt }];
  for (const img of images) {
    parts.push({ inlineData: { mimeType: img.mime, data: img.base64 } });
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0 },
        }),
      }
    );
    if (r.status === 429 || r.status >= 500) {
      await new Promise((s) => setTimeout(s, 4000 * (attempt + 1)));
      continue;
    }
    const j = await r.json();
    const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!t) throw new Error('رد Gemini فارغ: ' + JSON.stringify(j).slice(0, 200));
    const parsed = JSON.parse(t.replace(/^```json|```$/g, '').trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  throw new Error('Gemini غير متاح الآن (حدّ الاستعمال أو خلل مؤقت)');
}

// ---------- تحديد المعتمدية من الإحداثيات الجغرافية (GPS) ----------
const DELEGATION_CENTERS = [
  { name: 'طينة', lat: 34.661, lng: 10.678, maxKm: 14 },
  { name: 'صفاقس الجنوبية', lat: 34.725, lng: 10.695, maxKm: 15 },
  { name: 'عقارب', lat: 34.742, lng: 10.461, maxKm: 22 },
  { name: 'المحرس', lat: 34.525, lng: 10.495, maxKm: 20 },
  { name: 'الغريبة', lat: 34.535, lng: 10.225, maxKm: 22 },
  { name: 'بئر علي بن خليفة', lat: 34.738, lng: 10.095, maxKm: 25 },
  { name: 'الصخيرة', lat: 34.298, lng: 10.072, maxKm: 25 },
];

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function resolveDelegationFromCoords(coords) {
  if (!coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) return null;
  let best = null;
  for (const c of DELEGATION_CENTERS) {
    const dist = haversineKm(coords.lat, coords.lng, c.lat, c.lng);
    if (dist <= c.maxKm && (!best || dist < best.dist)) {
      best = { name: c.name, dist };
    }
  }
  return best ? best.name : null;
}

// ---------- قواعد المعتمديات ----------
// الحاجب وسيدي عبيد مستثناة من شرط الكلم (noKm: true) لأن كامل المنطقة تتبع طينة
const MIN_KM = { 'صفاقس الجنوبية': 4, 'طينة': 3 };
const AREA_RULES = {
  'صفاقس الجنوبية': [
    { kw: 'بوزيان' }, { kw: 'قرمدة' }, { kw: 'طبلبي' }, { kw: 'العين', needAl: true },
    { kw: 'الأفران' }, { kw: 'القائد محمد' }, { kw: 'منزل شاكر', road: true }, { kw: 'هنزل شاكر', road: true },
    { kw: 'العوابد' }, { kw: 'الخزانات' },
    { kw: 'عين روبش', noKm: true }, { kw: 'عين تركية', noKm: true },
    { kw: 'تنيور', range: [7, 14] },
    { kw: 'عين الشرفي', noKm: true }, { kw: 'عيون المايل', noKm: true }, { kw: 'أولاد يوسف', noKm: true },
    { kw: 'بن حليمة', noKm: true },
  ],
  'طينة': [
    { kw: 'المطار', road: true },
    { kw: 'الحاجب', noKm: true },
    { kw: 'قابس', road: true },
    { kw: 'سيدي عبيد', noKm: true },
    { kw: 'سكرة' }, { kw: 'المحارزة' }, { kw: 'طينة', road: true },
    { kw: 'سيدي سالم', road: true },
    { kw: 'التوتة' },
    { kw: 'حي الرياض' }, { kw: 'الرياض', needAl: true },
    { kw: 'حي الهواء' }, { kw: 'البدراني' }, { kw: 'المعز' }, { kw: 'زنقة الجامع' },
  ],
  'عقارب': [
    { kw: 'قرقور' }, { kw: 'بولذياب' }, { kw: 'المحروقة' }, { kw: 'بن سهلون' }, { kw: 'زليانة' },
  ],
  'المحرس': [
    { kw: 'الشفار' }, { kw: 'سيدي غريب' }, { kw: 'عيثة الشلايا' }, { kw: 'السمارة' },
    { kw: 'يونقة' }, { kw: 'المواساة' },
  ],
  'الغريبة': [
    { kw: 'الحشيشينة' }, { kw: 'الشعال' },
  ],
  'بئر علي بن خليفة': [
    { kw: 'السديرات' }, { kw: 'ودران' }, { kw: 'وادي الشيخ' }, { kw: 'القندول' },
    { kw: 'سيدي ظاهر' }, { kw: 'سيدي علي بلعابد' }, { kw: 'بوسليم' }, { kw: 'الناظور' },
  ],
  'الصخيرة': [
    { kw: 'صبيح' }, { kw: 'القنيطرة' }, { kw: 'الحمادة' },
  ],
};
const NAME_WORDS = {
  'طينة': ['طينة'],
  'عقارب': ['عقارب'],
  'الغريبة': ['الغريبة'],
  'بئر علي بن خليفة': ['بئر علي بن خليفة', 'بئر علي'],
  'الصخيرة': ['الصخيرة'],
  'المحرس': ['المحرس'],
};

function norm(s) {
  return toLatinDigits(String(s || '')).toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي').replace(/ؤ/g, 'و');
}
const AR = '\u0621-\u064A';
function wordRe(kw, o = {}) {
  const k = norm(kw).replace(/^ال/, '').replace(/\s+/g, '\\s+');
  const core = (o.needAl ? 'ال' : '(?:ال)?') + k;
  const pre = o.road ? '(?:الطريق|طريق|ط\\.|route|rte)\\s*' : o.plain ? '' : '[وبلفك]?';
  const lb = o.noRoadBefore ? '(?<!طريق\\s*)' : '';
  return new RegExp(`(?<![${AR}])${lb}${pre}${core}(?:(?![${AR}])|(?=كلم|كيلومتر))`, 'i');
}
const KM_WORDS = { الثاني: 2, الثالث: 3, الرابع: 4, الخامس: 5, السادس: 6, السابع: 7, الثامن: 8, التاسع: 9, العاشر: 10,
  اثنان: 2, ثلاثه: 3, اربعه: 4, خمسه: 5, سته: 6, سبعه: 7, ثمانيه: 8, تسعه: 9, عشره: 10 };
function extractKm(text) {
  const t = norm(text);
  const KM = `(?:(?<![${AR}])(?:الكلم|الكم|كم|الكيلومتر|كيلو|km|pk)|كلم|كيلومتر)`;
  const m = t.match(new RegExp(`${KM}\\s*\\.?\\s*(?:رقم\\s*)?(\\d{1,3}(?:[.,]\\d+)?)`, 'i'));
  if (m) return parseFloat(m[1].replace(',', '.'));
  const w = t.match(new RegExp(`${KM}\\s*(?:ال)?(${Object.keys(KM_WORDS).map((k) => k.replace(/^ال/, '')).join('|')})(?![${AR}])`));
  if (w) {
    const key = Object.keys(KM_WORDS).find((k) => k.replace(/^ال/, '') === w[1]);
    return KM_WORDS[key];
  }
  return null;
}

function resolveDelegation(raw, text, coords = null) {
  let t = norm(text);
  const tagRe = /صفاقس\s*الجنوب(?:يه)?/;
  const hasTag = tagRe.test(t);
  t = t.replace(tagRe, ' ');
  const notes = [];

  // 1. استبعاد معتمدية صفاقس المدينة (لا تتبع إقليم صفاقس الجنوبية)
  if (/صفاقس\s*المدين[هه]/.test(t) || raw.in_sfax_medina === true) {
    return { delegation: null, notes, reject: 'العنوان يتبع معتمدية صفاقس المدينة وهي خارج نطاق إقليم صفاقس الجنوبية' };
  }

  // 2. قابس: «طريق قابس» طريق في صفاقس تتبع طينة، أما مدينة/ولاية قابس فخطأ
  const isGabesRoad = /(?:طريق|ط\.?|route|rte)\s*(?:de\s*)?(?:قابس|gab[eè]s)/i.test(t);
  const gabesWord = /(?<![\u0621-\u064A])(?:ال)?قابس(?![\u0621-\u064A])/.test(t);
  const gabesExplicit = /(?:مدينه|ولايه)\s*قابس/.test(t) || (/gab[eè]s/i.test(t) && !isGabesRoad);
  if (!isGabesRoad && (gabesExplicit || gabesWord || raw.in_gabes === true)) {
    return { delegation: null, notes, reject: 'يبدو أن العنوان في مدينة قابس وليس في إقليمنا (خطأ في وصول البلاغ)' };
  }

  const cands = {};
  const add = (d, pts, why, kind, noKm = false) => {
    cands[d] = cands[d] || { score: 0, rule: 0, kmRule: 0, hits: [], explicit: false, inferred: false };
    cands[d].score += pts;
    if (kind === 'rule') {
      cands[d].rule += pts;
      if (!noKm) cands[d].kmRule += pts;
      cands[d].hits.push(why);
    }
    if (kind === 'explicit') cands[d].explicit = true;
    if (kind === 'inferred') cands[d].inferred = true;
  };
  if (isGabesRoad) add('طينة', 2, 'طريق قابس', 'rule', false);

  for (const [d, rules] of Object.entries(AREA_RULES)) {
    for (const r of rules) {
      if (r.kw === 'قابس' && isGabesRoad) continue;
      if (wordRe(r.kw, r).test(t) && (!r.range || (() => { const k = extractKm(text); return k === null || (k >= r.range[0] && k <= r.range[1]); })())) {
        add(d, 2, (r.road ? 'طريق ' : '') + r.kw, 'rule', Boolean(r.noKm));
      }
    }
  }
  for (const [d, words] of Object.entries(NAME_WORDS)) {
    if (words.some((w) => wordRe(w, { noRoadBefore: true }).test(t))) add(d, 3, d, 'explicit');
  }
  if (DELEGATIONS.includes(raw.delegation) && !(cands[raw.delegation] && cands[raw.delegation].explicit)) {
    if (raw.delegation_inferred) add(raw.delegation, 1, raw.delegation, 'inferred');
    else add(raw.delegation, 3, raw.delegation, 'explicit');
  }

  const km = extractKm(text) ?? (Number.isFinite(Number(raw.km)) && raw.km !== null ? Number(raw.km) : null);
  const outOfRegion = [];
  for (const [d, c] of Object.entries({ ...cands })) {
    if (c.kmRule > 0 && MIN_KM[d] != null && km !== null && km < MIN_KM[d]) {
      c.score -= c.rule;
      c.failKm = true;
      if (c.score <= 0) {
        outOfRegion.push(`${c.hits.join('، ')} عند الكلم ${km} (الحد ${MIN_KM[d]})`);
        delete cands[d];
      } else notes.push(`الكلم ${km} أقل من ${MIN_KM[d]} لكن ${d} مذكورة صراحة`);
    }
  }
  const list = Object.entries(cands).sort((x, y) => y[1].score - x[1].score || y[1].rule - x[1].rule);
  if (!list.length) {
    if (outOfRegion.length) return { delegation: null, notes, reject: 'لا تتبع الإقليم: ' + outOfRegion.join(' | ') };
    if (hasTag) return { delegation: 'صفاقس الجنوبية', notes: [...notes, 'من وسم «صفاقس الجنوبية» في العنوان'] };
    const gpsDel = resolveDelegationFromCoords(coords);
    if (gpsDel) return { delegation: gpsDel, notes: [...notes, 'مستنتجة من الموقع الجغرافي (GPS)'] };
    return { delegation: null, notes };
  }
  const [top, c] = list[0];
  if (list.length > 1) notes.push(`تعارض: رُجّحت ${top} على ${list.slice(1).map((x) => x[0]).join('، ')}`);
  if (c.rule > 0 && !c.explicit) {
    notes.push(`المعتمدية مستنتجة من ${c.hits.join('، ')}` + (km !== null ? ` (كلم ${km})` : c.kmRule > 0 ? ' — الكلم غير مذكور' : ''));
  } else if (c.kmRule > 0 && km === null && MIN_KM[top] != null) {
    notes.push('الكلم غير مذكور');
  }
  if (c.inferred && !c.explicit && c.rule === 0) notes.push('معتمدية مستنتجة (Gemini)');
  return { delegation: top, notes };
}

// ---------- التحقق وبناء الملاحظات ----------
const REMINDER_RE = /(?:تذكير|تم\s*ال[إا]بلاغ\s*عليه[ا]?\s*سابق|لم\s*يتم\s*التدخل|عاودنا\s*بلغن|مازال\s*التسرب|سبق\s*ال[إا]بلاغ)/i;

function extractReminderDate(text) {
  const t = toLatinDigits(String(text || ''));
  const m = t.match(/(\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4})/);
  return m ? m[1] : null;
}

function buildNotes(d, short) {
  const parts = [];
  // الأولوية 1: التذكير وتاريخ البلاغ الأول
  if (d.isReminder) {
    parts.push(d.firstReportDate ? `⚠️ تذكير (تاريخ البلاغ الأول: ${d.firstReportDate})` : '⚠️ تذكير ببلاغ سابق');
  }
  // الأولوية 2: درجة الخطورة
  if (d.isUrgent) parts.push('🚨 عاجل');
  // الأولوية 3: المرجع الرسمي والملاحظات الفنية
  if (d.petition) parts.push(`عريضة: ${d.petition}`);
  if (d.meterNotes && d.meterNotes.length) parts.push(d.meterNotes.join('؛ '));
  if (d.areaNotes && d.areaNotes.length) parts.push(d.areaNotes.join('؛ '));
  if (d.defaults && d.defaults.length) parts.push('قيم افتراضية: ' + d.defaults.join('، '));
  if (d.usedDefault) parts.push('الرقم الأصلي غير متوفر (رقم افتراضي)');
  if (d.imagePaths && d.imagePaths.length) parts.push(`مرفق ${d.imagePaths.length} صورة`);
  if (!short) {
    if (d.notes) parts.push(d.notes);
    if (d.original) parts.push('الرسالة الأصلية: ' + String(d.original).replace(/\s+/g, ' ').slice(0, 110));
  }
  return parts.join(' | ').slice(0, short ? 160 : 300);
}

function validate(raw, originalText, areaText, imagePaths = [], coords = null) {
  const checkText = areaText === undefined ? [originalText, raw.place].filter(Boolean).join(' ') : areaText;
  const area = resolveDelegation(raw, checkText, coords);
  if (area.reject) return { d: {}, missing: [], reject: area.reject };

  // «34» وحده هو رمز الإقليم وليس رقم عداد: نأخذ الرقم المجاور له من الصورة
  if (normMeter(raw.meter) === '34') {
    const rest = (Array.isArray(raw.secondary_meters) ? raw.secondary_meters : []).filter((m) => normMeter(m) && normMeter(m) !== '34');
    raw = { ...raw, meter: rest[0] || null, secondary_meters: rest.slice(1) };
  }

  const meterRes = processMeterNumber(raw.meter);
  if (meterRes.reject) return { d: {}, missing: [], reject: meterRes.reject };

  const meterNotes = [];
  if (meterRes.note) meterNotes.push(meterRes.note);

  if (Array.isArray(raw.secondary_meters) && raw.secondary_meters.length) {
    const secList = raw.secondary_meters
      .map((m) => processMeterNumber(m).meter || normMeter(m))
      .filter((m) => m && m !== meterRes.meter);
    if (secList.length) {
      meterNotes.push(`صندوق مجمع (عدادات إضافية: ${secList.join('، ')})`);
    }
  }

  const fullCheckStr = [originalText, raw.notes, raw.raw_snippet].filter(Boolean).join(' ');
  const isReminder = Boolean(raw.is_reminder || REMINDER_RE.test(fullCheckStr));
  const firstReportDate = clean(raw.first_report_date) || (isReminder ? extractReminderDate(fullCheckStr) : null);

  const d = {
    meter: meterRes.meter,
    delegation: area.delegation,
    leak: LEAK_TYPES[raw.leak_type] ? raw.leak_type : null,
    place: clean(raw.place),
    phone: normPhone(raw.phone),
    name: clean(raw.name),
    petition: clean(raw.petition),
    isReminder,
    firstReportDate,
    isUrgent: Boolean(raw.is_urgent),
    notes: clean(raw.notes),
    areaNotes: area.notes,
    meterNotes,
    imagePaths: imagePaths.slice(0, 3),
  };

  // إن لم يستخرج Gemini المكان، نستعمل نص الرسالة نفسه (مثل «تسرب عين روبش»)
  if (!d.place) {
    const fb = clean(raw.raw_snippet) || clean(originalText);
    if (fb && fb !== '(بلاغ مصور)') {
      d.place = fb.replace(/\s+/g, ' ').slice(0, 200);
      d.areaNotes = [...(d.areaNotes || []), 'المكان مأخوذ من نص الرسالة'];
    }
  }

  const defaults = [];
  if (!d.meter && normMeter(DEF_METER)) { d.meter = normMeter(DEF_METER); defaults.push('رقم العداد'); }
  if (!d.delegation && DELEGATIONS.includes(DEF_DELEGATION)) { d.delegation = DEF_DELEGATION; defaults.push('المعتمدية'); }
  if (!d.leak && LEAK_TYPES[DEF_LEAK]) { d.leak = DEF_LEAK; defaults.push('نوع التسرب (' + LEAK_TYPES[DEF_LEAK].label + ')'); }
  d.defaults = defaults;

  const missing = [];
  if (!d.meter) missing.push('رقم العداد');
  if (!d.delegation) missing.push('المعتمدية');
  if (!d.leak) missing.push('نوع التسرب');
  if (!d.place) missing.push('مكان التسرب');

  let usedDefault = false;
  if (!d.phone) {
    if (normPhone(DEFAULT_PHONE)) {
      d.phone = normPhone(DEFAULT_PHONE);
      usedDefault = true;
    } else missing.push('رقم الهاتف');
  }
  d.usedDefault = usedDefault;
  d.original = clean(raw.raw_snippet) || originalText;
  d.notesFinal = buildNotes(d, false);
  return { d, missing };
}

// ---------- تعبئة النموذج ----------
async function findFormFrame(page) {
  for (let i = 0; i < 40; i++) {
    for (const f of page.frames()) {
      try {
        if ((await f.locator('select').count()) >= 2) return f;
      } catch (_) {}
    }
    await page.waitForTimeout(500);
  }
  throw new Error('لم يظهر النموذج في الصفحة');
}

async function selectContaining(f, text) {
  const selects = f.locator('select');
  const n = await selects.count();
  for (let i = 0; i < n; i++) {
    const opts = await selects.nth(i).locator('option').allTextContents();
    const hit = opts.find((o) => o.includes(text));
    if (hit) {
      await selects.nth(i).selectOption({ label: hit });
      return;
    }
  }
  throw new Error('لم أجد الخيار في القوائم: ' + text);
}

async function put(loc, val, slow) {
  await loc.click();
  if (slow) await loc.pressSequentially(val, { delay: 60 });
  else await loc.fill(val);
  await loc.evaluate((el) => el.blur());
}

async function fillForm(f, d, slow) {
  const findField = async (keywords, tag) => {
    for (const kw of keywords) {
      const byPh = f.locator(`${tag}[placeholder*="${kw}"]:visible, ${tag}[aria-label*="${kw}"]:visible`);
      if (await byPh.count()) return byPh.first();
      const byLabel = f.getByLabel(kw).locator('visible=true');
      if (await byLabel.count()) return byLabel.first();
    }
    return null;
  };

  const inputs = f.locator(
    'input:visible:not([type=file]):not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=search])'
  );
  const textareas = f.locator('textarea:visible');

  const meter = (await findField(['رقم العداد', 'عقد'], 'input')) || inputs.nth(0);
  const phone = (await findField(['456', 'الهاتف', 'هاتف'], 'input')) || inputs.nth(1);
  let nameBox = await findField(['الاسم', 'اسم'], 'input');
  if (!nameBox) {
    const cnt = await inputs.count();
    for (let i = 0; i < cnt; i++) {
      const ph = (await inputs.nth(i).getAttribute('placeholder')) || '';
      if (ph.includes('رقم العداد') || ph.includes('456')) continue;
      nameBox = inputs.nth(i);
      break;
    }
  }
  const place = (await findField(['الحي', 'المكان', 'العنوان'], 'textarea')) || textareas.nth(0);
  const notes = (await findField(['أي معلومة', 'ملاحظات'], 'textarea')) || textareas.nth(1);
  const gap = () => f.page().waitForTimeout(slow ? 600 : 120);

  // الصفحة تطلب إدخال الهاتف أولاً
  await put(phone, d.phone, slow);
  await f.page().waitForTimeout(slow ? 3000 : 1500);
  await put(meter, d.meter, slow); await gap();
  await selectContaining(f, d.delegation); await gap();
  await selectContaining(f, LEAK_TYPES[d.leak].match); await gap();
  await put(place, d.place, slow); await gap();

  if (d.imagePaths && d.imagePaths.length) {
    const fileInput = f.locator('input[type="file"]');
    if (await fileInput.count()) {
      await fileInput.first().setInputFiles(d.imagePaths.slice(0, 3));
      await f.page().waitForTimeout(slow ? 2000 : 1200);
    }
  }

  if (d.name && nameBox) { await put(nameBox, d.name, slow); await gap(); }
  if (d.notesFinal) await put(notes, d.notesFinal, false);
}

async function attempt(d, short, slow) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 420, height: 1400 } });
  try {
    await page.goto(FORM_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const f = await findFormFrame(page);
    await page.waitForTimeout(slow ? 4000 : 2000);
    await fillForm(f, { ...d, notesFinal: buildNotes(d, short) }, slow);
    await page.waitForTimeout(slow ? 2500 : 1200);
    await f.locator('button:visible:not(#btnConfirm)', { hasText: 'إرسال الإعلام' }).first().click();
    // نافذة التأكيد: «نعم، إرسال الإعلام»
    const confirmBtn = f.locator('#btnConfirm');
    const asked = await confirmBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false);
    if (asked) await confirmBtn.click();

    const maxWait = d.imagePaths?.length ? 12000 : 8000;
    await f.waitForFunction(
      () => {
        const txt = document.body?.innerText || '';
        const firstInp = document.querySelector('input:not([type="file"]):not([type="hidden"])');
        const cleared = !firstInp || firstInp.value === '';
        return (
          cleared ||
          /تم تسجيل|تم إرسال|شكر|نجاح|Succ|enregistr|يرجى التثبت|غير صالح|حدث خطأ/i.test(txt)
        );
      },
      { timeout: maxWait }
    ).catch(() => {});

    let text = '';
    let formGone = false;
    try {
      const f2 = await findFormFrame(page).catch(() => null);
      if (!f2) formGone = true;
      else {
        text = (await f2.locator('body').innerText()).replace(/\s+/g, ' ').trim();
        const m = f2.locator('input:visible').first();
        formGone = !(await m.count()) || (await m.inputValue()) === '';
      }
    } catch (_) {}
    const rejected = /يرجى التثبت|غير صالح|حدث خطأ/.test(text);
    const ok = !rejected && (formGone || /تم تسجيل|تم إرسال|شكر|نجاح|Succ|enregistr/i.test(text));
    const shot = ok ? null : await page.screenshot({ fullPage: true });
    return { ok, rejected, text: text.slice(0, 400), shot };
  } finally {
    await browser.close();
  }
}

async function submitReport(d, chatId) {
  let res = await attempt(d, false, false);
  let mode = 'عادي';
  if (res.rejected) {
    res = await attempt(d, true, true);
    mode = 'ملاحظات قصيرة + تعبئة بطيئة';
  }
  if (!res.ok && res.shot) {
    await sendPhoto(chatId, res.shot, 'لم أتأكد من نجاح الإرسال. هذه الصفحة بعد الضغط على إرسال، راجعها.');
  }
  if (res.ok) recordStat(d);
  return { ok: res.ok, text: res.ok ? '' : res.text, mode };
}

// ---------- الرسائل المهيكلة (خلية الاستمرار) ----------
function splitBlocks(text) {
  const parts = text
    .split(/^(?=[‎‏]*(?:\[[^\]\n]*\][^\n]*?)?من خلية ال[إا]ستمرار)/m)
    .map((x) => x.trim())
    .filter(Boolean);
  return parts.length ? parts : [text];
}

function parseStructured(block) {
  if (!/^\s*العنوان\s*:/m.test(block) || !/^\s*الموضوع\s*:/m.test(block)) return null;
  const f = (names) => {
    for (const n of names) {
      const m = block.match(new RegExp('^\\s*' + n + '\\s*:[ \\t]*(.*)$', 'm'));
      if (m) return m[1].trim();
    }
    return '';
  };
  const count = (n) => (block.match(new RegExp('^\\s*' + n + '\\s*:', 'gm')) || []).length;
  const subject = f(['الموضوع']);
  const address = f(['العنوان']);
  const petition = f(['رقم العريضة']);
  const isReminder = REMINDER_RE.test(block);
  const firstReportDate = isReminder ? (f(['تاريخ البلاغ الأول', 'التاريخ']) || extractReminderDate(block)) : null;
  const leak = /العداد/.test(subject) ? 'coffret' : /قناة|قناه|canalisation/i.test(subject) ? 'canalisation' : 'tuyau';
  return {
    malformed: count('الموضوع') > 1 || count('العنوان') > 1,
    isLeak: /تسرب/.test(subject),
    subject, address, petition,
    raw: {
      meter: f(['عقد الاشتراك']),
      leak_type: leak,
      place: address.slice(0, 200),
      phone: f(['رقم الهاتف', 'الهاتف']),
      name: 'خلية الاستمرار',
      petition,
      is_reminder: isReminder,
      first_report_date: firstReportDate,
      notes: null,
    },
    original: 'العنوان: ' + address,
  };
}

// ---------- الأزرار التفاعلية لمعالجة النواقص ----------
function buildInteractiveKeyboard(pendingId, missing) {
  const rows = [];
  if (missing.includes('المعتمدية')) {
    for (let i = 0; i < DELEGATIONS.length; i += 2) {
      rows.push(
        DELEGATIONS.slice(i, i + 2).map((del) => ({
          text: `📍 ${del}`,
          callback_data: `fix_del:${pendingId}:${del}`,
        }))
      );
    }
  } else if (missing.includes('نوع التسرب')) {
    rows.push(
      Object.entries(LEAK_TYPES).map(([k, v]) => ({
        text: `💧 ${v.label}`,
        callback_data: `fix_leak:${pendingId}:${k}`,
      }))
    );
  }
  rows.push([{ text: '❌ إلغاء البلاغ', callback_data: `cancel:${pendingId}` }]);
  return { inline_keyboard: rows };
}

async function sendConfirmationMsg(chatId, d, res) {
  await say(
    chatId,
    (res.ok ? 'تم التسجيل ✅' : 'لم أتأكد من التسجيل ⚠️ راجع الجدول قبل إعادة الإرسال') +
      (d.isReminder ? '\n🔁 [تذكير]' : '') +
      (d.isUrgent ? ' 🚨 [عاجل]' : '') +
      `\nعداد ${d.meter} | ${d.delegation} | ${LEAK_TYPES[d.leak].label}\n${d.place}` +
      (d.name ? `\n👤 المُبلّغ: ${d.name}` : '') +
      (d.imagePaths?.length ? `\n📸 رُفعت ${d.imagePaths.length} صورة` : '') +
      (d.usedDefault ? '\n(سُجّل الرقم الافتراضي)' : '') +
      (d.meterNotes && d.meterNotes.length ? '\n🔢 ' + d.meterNotes.join('؛ ') : '') +
      (d.defaults && d.defaults.length ? '\n⚠️ قيم افتراضية: ' + d.defaults.join('، ') : '') +
      (d.areaNotes && d.areaNotes.length ? '\n📍 ' + d.areaNotes.join('؛ ') : '') +
      (res.ok ? '\n(طريقة: ' + res.mode + ')' : res.text ? '\n\nرد الصفحة: ' + res.text : '')
  );
}

async function processSingleValidation(chatId, result, tag, seen) {
  const { d, missing, reject } = result;
  if (reject) return say(chatId, 'لم يُسجَّل البلاغ.\n' + reject + '\n\n' + tag);

  // إذا كان النقص محصوراً في المعتمدية أو نوع التسرب، نعرض أزراراً تفاعلية للإكمال بضغطة زر
  const fixableOnly =
    missing.length > 0 &&
    missing.every((m) => m === 'المعتمدية' || m === 'نوع التسرب');

  if (fixableOnly) {
    const pending = loadJson(PENDING_FILE, {});
    const pid = String(Date.now()).slice(-6);
    pending[pid] = { d, missing, tag, createdAt: Date.now() };
    saveJson(PENDING_FILE, pending);
    return say(
      chatId,
      `⚠️ ينقص: ${missing.join('، ')}\nعداد: ${d.meter || '—'} | المكان: ${d.place || '—'}\nاختر من الأزرار لإتمام التسجيل فوراً:\n\n${tag}`,
      { reply_markup: buildInteractiveKeyboard(pid, missing) }
    );
  }

  if (missing.length) return say(chatId, 'لم يُسجَّل البلاغ. ينقص: ' + missing.join('، ') + '\n\n' + tag);

  if (seen.has(d.meter)) return say(chatId, 'تجاهلت بلاغاً مكرراً في نفس الدفعة: عداد ' + d.meter + '\n' + tag);
  seen.add(d.meter);

  const res = await submitReport(d, chatId);
  await sendConfirmationMsg(chatId, d, res);
}

async function handleCallback(cb) {
  const chatId = cb.message?.chat?.id;
  if (!isAllowed(chatId)) return;
  const data = cb.data || '';
  await tg('answerCallbackQuery', { callback_query_id: cb.id });

  const [action, pid, val] = data.split(':');
  const pending = loadJson(PENDING_FILE, {});
  const item = pending[pid];
  if (!item) {
    return say(chatId, 'انتهت صلاحية هذا البلاغ المؤقت أو تم التعامل معه مسبقاً.');
  }

  if (action === 'cancel') {
    delete pending[pid];
    saveJson(PENDING_FILE, pending);
    return tg('editMessageText', {
      chat_id: chatId,
      message_id: cb.message.message_id,
      text: '❌ تم إلغاء البلاغ.\n' + item.tag,
    });
  }

  if (action === 'fix_del') {
    item.d.delegation = val;
    item.d.areaNotes = [...(item.d.areaNotes || []), 'مختارة يدوياً عبر الزر'];
    item.missing = item.missing.filter((m) => m !== 'المعتمدية');
  } else if (action === 'fix_leak') {
    item.d.leak = val;
    item.missing = item.missing.filter((m) => m !== 'نوع التسرب');
  }

  if (item.missing.length > 0) {
    pending[pid] = item;
    saveJson(PENDING_FILE, pending);
    return tg('editMessageText', {
      chat_id: chatId,
      message_id: cb.message.message_id,
      text: `✅ تم التحديث. لا يزال ينقص: ${item.missing.join('، ')}\nاختر لإتمام التسجيل:`,
      reply_markup: buildInteractiveKeyboard(pid, item.missing),
    });
  }

  delete pending[pid];
  saveJson(PENDING_FILE, pending);
  item.d.notesFinal = buildNotes(item.d, false);
  await tg('editMessageText', {
    chat_id: chatId,
    message_id: cb.message.message_id,
    text: `⏳ جاري تسجيل البلاغ (عداد ${item.d.meter} - ${item.d.delegation})...`,
  });
  const res = await submitReport(item.d, chatId);
  await sendConfirmationMsg(chatId, item.d, res);
}

async function handleBundle(chatId, bundle, seen) {
  const { text, images, coords } = bundle;
  const imagePaths = images.map((img) => img.localPath);
  const tag = text ? '«' + text.replace(/\s+/g, ' ').slice(0, 80) + '»' : `«بلاغ بصورة (${images.length})»`;

  try {
    if (!images.length && text) {
      const sm = parseStructured(text);
      if (sm) {
        const sTag = '«' + (sm.address || sm.subject).slice(0, 80) + '»';
        if (sm.malformed) return say(chatId, 'لم يُسجَّل: رسالة مدمجة أو مشوّهة (فيها أكثر من بلاغ). أعد تحويل كل بلاغ وحده.\n' + sTag);
        if (!sm.isLeak) return say(chatId, 'ليس بلاغ تسرب (الموضوع: ' + sm.subject + ')، لم يُسجَّل.\n' + sTag);
        let raw = sm.raw;
        const first = resolveDelegation(raw, sm.address, coords);
        if (!first.delegation && !first.reject) {
          try {
            const items = await extract(sm.address);
            const g = items[0] || {};
            raw = {
              ...raw,
              delegation: g.delegation,
              delegation_inferred: g.delegation_inferred,
              km: g.km,
              in_gabes: g.in_gabes,
              in_sfax_medina: g.in_sfax_medina,
              is_urgent: g.is_urgent,
            };
          } catch (e) { console.log('تعذر استنتاج المعتمدية:', e.message); }
        }
        const res = validate(raw, sm.original, sm.address, [], coords);
        return await processSingleValidation(chatId, res, sTag, seen);
      }
    }

    const items = await extract(text, images);
    if (items.length > 1) {
      await say(chatId, `تم اكتشاف ${items.length} بلاغات منفصلة في الرسالة، سأعالجها تباعاً.`);
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const areaScope = items.length > 1
        ? [item.place, item.delegation, item.raw_snippet].filter(Boolean).join(' ')
        : [text, item.place].filter(Boolean).join(' ');
      const itemTag = items.length > 1 ? `«بلاغ ${i + 1}: ${item.place || item.meter || ''}»` : tag;

      let imgsForThis = [];
      if (imagePaths.length) {
        if (Array.isArray(item.image_indices) && item.image_indices.length) {
          imgsForThis = item.image_indices
            .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < imagePaths.length)
            .map((idx) => imagePaths[idx]);
        } else if (items.length === 1 || i === 0) {
          imgsForThis = imagePaths;
        }
      }

      const res = validate(item, item.raw_snippet || text || '(بلاغ مصور)', areaScope, imgsForThis, coords);
      await processSingleValidation(chatId, res, itemTag, seen);
    }
  } catch (e) {
    console.log('خطأ:', e.message);
    await say(chatId, 'تعذّر التسجيل: ' + String(e.message).slice(0, 300) + '\nأعد إرسال الرسالة لاحقاً.');
  }
}

// تجميع الرسائل: 10 ثوانٍ فقط إذا وُجدت صور أو موقع، وفصل تام للنصوص الخالصة
function groupMessages(messages) {
  const bundles = [];
  for (const m of messages) {
    const hasPhoto = Boolean(m.photo && m.photo.length);
    const coords = m.location ? { lat: m.location.latitude, lng: m.location.longitude } : null;
    let text = (m.text || m.caption || '').trim();
    if (coords) text += `\nالموقع: https://maps.google.com/?q=${coords.lat},${coords.lng}`;
    text = text.trim();

    if (!hasPhoto && !text) continue;

    const last = bundles[bundles.length - 1];
    const timeDiff = last ? Math.abs(m.date - last.lastDate) : Infinity;

    if (last && timeDiff <= 10 && (last.hasPhoto || hasPhoto || last.coords || coords)) {
      if (text) last.texts.push(text);
      if (hasPhoto) {
        last.hasPhoto = true;
        last.photoIds.push(m.photo[m.photo.length - 1].file_id);
      }
      if (coords) last.coords = coords;
      last.lastDate = m.date;
    } else {
      bundles.push({
        texts: text ? [text] : [],
        photoIds: hasPhoto ? [m.photo[m.photo.length - 1].file_id] : [],
        hasPhoto,
        coords,
        lastDate: m.date,
      });
    }
  }
  return bundles;
}

async function sendDailyStats(chatId) {
  const today = new Date().toISOString().slice(0, 10);
  const all = loadJson(STATS_FILE, {});
  const s = all[today];
  if (!s || !s.total) {
    return say(chatId, `📊 إحصائيات اليوم (${today}):\nلا توجد بلاغات مسجلة حتى الآن.`);
  }
  const delLines = Object.entries(s.byDelegation)
    .map(([k, v]) => `• ${k}: ${v}`)
    .join('\n');
  await say(
    chatId,
    `📊 ملخص بلاغات اليوم (${today}):\n` +
      `✅ الإجمالي: ${s.total}\n` +
      `🔁 التذكيرات: ${s.reminders}\n` +
      `🚨 الحالات العاجلة: ${s.urgent}\n\n` +
      `📍 حسب المعتمدية:\n${delLines}`
  );
}

async function main() {
  const upd = await tg('getUpdates', { timeout: 0, allowed_updates: ['message', 'callback_query'] });
  const updates = upd.result || [];
  if (!updates.length) return console.log('لا رسائل جديدة');

  const maxId = Math.max(...updates.map((u) => u.update_id));
  await tg('getUpdates', { offset: maxId + 1, timeout: 0 });
  console.log('تحديثات واردة:', updates.length);

  const validMsgs = [];
  for (const u of updates) {
    if (u.callback_query) {
      await handleCallback(u.callback_query);
      continue;
    }
    const m = u.message;
    if (!m) continue;
    const chatId = m.chat.id;
    if (!isAllowed(chatId)) {
      await say(chatId, 'هذا البوت خاص. رقم محادثتك: ' + chatId);
      continue;
    }
    const rawTxt = (m.text || '').trim();
    if (rawTxt.startsWith('/start') && !m.photo) {
      await say(chatId, 'حوّل إليّ رسالة البلاغ (نص أو صور أو موقع) من واتساب وسأسجلها.\nأرسل /stats لعرض ملخص اليوم.');
      continue;
    }
    if (rawTxt.startsWith('/stats')) {
      await sendDailyStats(chatId);
      continue;
    }
    validMsgs.push(m);
  }

  const seen = new Set();
  const bundles = [];
  for (const cid of new Set(validMsgs.map((m) => m.chat.id))) {
    for (const b of groupMessages(validMsgs.filter((m) => m.chat.id === cid))) {
      b.chatId = cid;
      bundles.push(b);
    }
  }

  for (const b of bundles) {
    const fullText = b.texts.join('\n');
    const images = [];
    for (let i = 0; i < Math.min(b.photoIds.length, 3); i++) {
      const img = await downloadTgFile(b.photoIds[i], i);
      if (img) images.push(img);
    }

    try {
      if (!images.length && fullText) {
        const blocks = splitBlocks(fullText);
        if (blocks.length > 1) await say(b.chatId, 'وصلت ' + blocks.length + ' رسائل مهيكلة، سأعالجها واحدة واحدة.');
        for (const blk of blocks) {
          await handleBundle(b.chatId, { text: blk, images: [], coords: b.coords }, seen);
        }
      } else {
        await handleBundle(b.chatId, { text: fullText, images, coords: b.coords }, seen);
      }
    } finally {
      for (const img of images) {
        try { fs.unlinkSync(img.localPath); } catch (_) {}
      }
    }
  }
}

module.exports = { parseStructured, splitBlocks, groupMessages, processMeterNumber, resolveDelegation, resolveDelegationFromCoords, extractKm, submitReport, validate, normPhone, normMeter, fillForm, findFormFrame, DELEGATIONS };
if (require.main === module) main().catch((e) => { console.error('فشل عام:', e.message); process.exit(1); });
