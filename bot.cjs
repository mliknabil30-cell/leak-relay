'use strict';
// وسيط: رسائل واتساب المحوَّلة إلى بوت تيليغرام -> استخراج الحقول (نصوص وصور) -> تعبئة نموذج الإبلاغ.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');

const env = process.env;
const TOKEN = env.TELEGRAM_TOKEN;
const OWNER = String(env.TELEGRAM_CHAT_ID || '');
const FORM_URL = env.FORM_URL;
const GEMINI_KEY = env.GEMINI_API_KEY;
const GEMINI_MODEL = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const DEFAULT_PHONE = env.DEFAULT_PHONE || '58304844';
const DEF_DELEGATION = env.DEFAULT_DELEGATION || '';
const DEF_LEAK = env.DEFAULT_LEAK || 'tuyau';
const DEF_METER = env.DEFAULT_METER || '';

const DELEGATIONS = [
  'صفاقس المدينة', 'صفاقس الجنوبية', 'طينة', 'عقارب',
  'الغريبة', 'بئر علي بن خليفة', 'الصخيرة', 'المحرس',
];
const LEAK_TYPES = {
  tuyau: { match: 'بالأنبوب', label: 'تسرب بالأنبوب' },
  canalisation: { match: 'بالقناة', label: 'تسرب بالقناة' },
  coffret: { match: 'بصندوق العداد', label: 'تسرب بصندوق العداد' },
};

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
const say = (chat_id, text) => tg('sendMessage', { chat_id, text: text.slice(0, 3900) });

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
  const prompt = `أنت تستخرج بيانات بلاغات تسرب مياه من رسالة واتساب (بالدارجة التونسية أو العربية أو الفرنسية) ومن الصور المرفقة إن وُجدت.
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
- leak_type: "tuyau" (تسرب بأنبوب) أو "canalisation" (تسرب بالقناة/canalisation) أو "coffret" (تسرب بصندوق العداد/coffret compteur) أو null
- place: مكان التسرب (الحي، الشارع، علامة قريبة) كما ورد أو null
- phone: رقم هاتف صاحب البلاغ (8 أرقام) أو null
- name: اسم صاحب البلاغ أو null
- notes: أي معلومة إضافية مفيدة (حجم التسرب، منذ متى) أو null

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

// ---------- قواعد المعتمديات ----------
const MIN_KM = { 'صفاقس الجنوبية': 4, 'طينة': 3 };
const AREA_RULES = {
  'صفاقس الجنوبية': [
    { kw: 'بوزيان' }, { kw: 'قرمدة' }, { kw: 'طبلبي' }, { kw: 'العين', needAl: true },
    { kw: 'الأفران' }, { kw: 'القائد محمد' }, { kw: 'منزل شاكر', road: true }, { kw: 'هنزل شاكر', road: true },
  ],
  'طينة': [
    { kw: 'المطار', road: true }, { kw: 'الحاجب', road: true }, { kw: 'قابس', road: true },
    { kw: 'سكرة' }, { kw: 'المحارزة' }, { kw: 'طينة', road: true },
    { kw: 'سيدي سالم', road: true },
    { kw: 'حي الهواء' }, { kw: 'البدراني' }, { kw: 'المعز' }, { kw: 'زنقة الجامع' },
  ],
};
const NAME_WORDS = {
  'صفاقس المدينة': ['صفاقس المدينة'],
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
  const k = norm(kw).replace(/^ال/, '').replace(/\s+/g, '\s+');
  const core = (o.needAl ? 'ال' : '(?:ال)?') + k;
  const pre = o.road ? '(?:الطريق|طريق|ط\.|route|rte)\s*' : o.plain ? '' : '[وبلفك]?';
  const lb = o.noRoadBefore ? '(?<!طريق\s*)' : '';
  return new RegExp(`(?<![${AR}])${lb}${pre}${core}(?:(?![${AR}])|(?=كلم|كيلومتر))`, 'i');
}
const KM_WORDS = { الثاني: 2, الثالث: 3, الرابع: 4, الخامس: 5, السادس: 6, السابع: 7, الثامن: 8, التاسع: 9, العاشر: 10,
  اثنان: 2, ثلاثه: 3, اربعه: 4, خمسه: 5, سته: 6, سبعه: 7, ثمانيه: 8, تسعه: 9, عشره: 10 };
function extractKm(text) {
  const t = norm(text);
  const KM = `(?:(?<![${AR}])(?:الكلم|الكم|كم|الكيلومتر|كيلو|km|pk)|كلم|كيلومتر)`;
  const m = t.match(new RegExp(`${KM}\s*\.?\s*(?:رقم\s*)?(\d{1,3}(?:[.,]\d+)?)`, 'i'));
  if (m) return parseFloat(m[1].replace(',', '.'));
  const w = t.match(new RegExp(`${KM}\s*(?:ال)?(${Object.keys(KM_WORDS).map((k) => k.replace(/^ال/, '')).join('|')})(?![${AR}])`));
  if (w) {
    const key = Object.keys(KM_WORDS).find((k) => k.replace(/^ال/, '') === w[1]);
    return KM_WORDS[key];
  }
  return null;
}

function resolveDelegation(raw, text) {
  let t = norm(text);
  const tagRe = /صفاقس\s*الجنوب(?:يه)?/;
  const hasTag = tagRe.test(t);
  t = t.replace(tagRe, ' ');
  const notes = [];

  // قابس: «طريق قابس» طريق في صفاقس تتبع طينة، أما مدينة/ولاية قابس فخطأ
  const isGabesRoad = /(?:طريق|ط\.?|route|rte)\s*(?:de\s*)?(?:قابس|gab[eè]s)/i.test(t);
  const gabesWord = /(?<![\u0621-\u064A])(?:ال)?قابس(?![\u0621-\u064A])/.test(t);
  const gabesExplicit = /(?:مدينه|ولايه)\s*قابس/.test(t) || (/gab[eè]s/i.test(t) && !isGabesRoad);
  if (!isGabesRoad && (gabesExplicit || gabesWord || raw.in_gabes === true)) {
    return { delegation: null, notes, reject: 'يبدو أن العنوان في مدينة قابس وليس في إقليمنا (خطأ في وصول البلاغ)' };
  }

  const cands = {};
  const add = (d, pts, why, kind) => {
    cands[d] = cands[d] || { score: 0, rule: 0, hits: [], explicit: false, inferred: false };
    cands[d].score += pts;
    if (kind === 'rule') { cands[d].rule += pts; cands[d].hits.push(why); }
    if (kind === 'explicit') cands[d].explicit = true;
    if (kind === 'inferred') cands[d].inferred = true;
  };
  if (isGabesRoad) add('طينة', 2, 'طريق قابس', 'rule');

  for (const [d, rules] of Object.entries(AREA_RULES)) {
    for (const r of rules) {
      if (r.kw === 'قابس' && isGabesRoad) continue;
      if (wordRe(r.kw, r).test(t)) add(d, 2, (r.road ? 'طريق ' : '') + r.kw, 'rule');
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
    if (c.rule > 0 && MIN_KM[d] != null && km !== null && km < MIN_KM[d]) {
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
    return { delegation: null, notes };
  }
  const [top, c] = list[0];
  if (list.length > 1) notes.push(`تعارض: رُجّحت ${top} على ${list.slice(1).map((x) => x[0]).join('، ')}`);
  if (c.rule > 0 && !c.explicit) {
    notes.push(`المعتمدية مستنتجة من ${c.hits.join('، ')}` + (km !== null ? ` (كلم ${km})` : ' — الكلم غير مذكور'));
  } else if (c.rule > 0 && km === null && MIN_KM[top] != null) {
    notes.push('الكلم غير مذكور');
  }
  if (c.inferred && !c.explicit && c.rule === 0) notes.push('معتمدية مستنتجة (Gemini)');
  return { delegation: top, notes };
}

// ---------- التحقق ----------
function buildNotes(d, short) {
  const parts = [];
  if (d.meterNotes && d.meterNotes.length) parts.push(d.meterNotes.join('؛ '));
  if (d.areaNotes && d.areaNotes.length) parts.push(d.areaNotes.join('؛ '));
  if (d.defaults && d.defaults.length) parts.push('قيم افتراضية: ' + d.defaults.join('، '));
  if (d.usedDefault) parts.push('الرقم الأصلي غير متوفر (رقم افتراضي)');
  if (d.imagePaths && d.imagePaths.length) parts.push(`مرفق ${d.imagePaths.length} صورة`);
  if (!short) {
    if (d.notes) parts.push(d.notes);
    if (d.original) parts.push('الرسالة الأصلية: ' + String(d.original).replace(/\s+/g, ' ').slice(0, 120));
  }
  return parts.join(' | ').slice(0, short ? 160 : 300);
}

function validate(raw, originalText, areaText, imagePaths = []) {
  const checkText = areaText === undefined ? [originalText, raw.place].filter(Boolean).join(' ') : areaText;
  const area = resolveDelegation(raw, checkText);
  if (area.reject) return { d: {}, missing: [], reject: area.reject };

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

  const d = {
    meter: meterRes.meter,
    delegation: area.delegation,
    leak: LEAK_TYPES[raw.leak_type] ? raw.leak_type : null,
    place: clean(raw.place),
    phone: normPhone(raw.phone),
    name: clean(raw.name),
    notes: clean(raw.notes),
    areaNotes: area.notes,
    meterNotes,
    imagePaths: imagePaths.slice(0, 3),
  };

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
  d.original = originalText;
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
    await page.waitForTimeout(1000);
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
  const byPh = async (ph, tag) => {
    const l = f.locator(`${tag}[placeholder*="${ph}"]`);
    return (await l.count()) ? l.first() : null;
  };
  const inputs = f.locator(
    'input:visible:not([type=file]):not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=search])'
  );
  const textareas = f.locator('textarea:visible');

  const meter = (await byPh('رقم العداد', 'input')) || inputs.nth(0);
  const phone = (await byPh('456', 'input')) || inputs.nth(1);
  let nameBox = null;
  const cnt = await inputs.count();
  for (let i = 0; i < cnt; i++) {
    const ph = (await inputs.nth(i).getAttribute('placeholder')) || '';
    if (ph.includes('رقم العداد') || ph.includes('456')) continue;
    nameBox = inputs.nth(i);
    break;
  }
  const place = (await byPh('الحي', 'textarea')) || textareas.nth(0);
  const notes = (await byPh('أي معلومة', 'textarea')) || textareas.nth(1);
  const gap = () => f.page().waitForTimeout(slow ? 700 : 150);

  await put(meter, d.meter, slow); await gap();
  await selectContaining(f, d.delegation); await gap();
  await selectContaining(f, LEAK_TYPES[d.leak].match); await gap();
  await put(place, d.place, slow); await gap();

  if (d.imagePaths && d.imagePaths.length) {
    const fileInput = f.locator('input[type="file"]');
    if (await fileInput.count()) {
      await fileInput.first().setInputFiles(d.imagePaths.slice(0, 3));
      await f.page().waitForTimeout(slow ? 2500 : 1500);
    }
  }

  await put(phone, d.phone, slow); await gap();
  if (d.name && nameBox) { await put(nameBox, d.name, slow); await gap(); }
  if (d.notesFinal) await put(notes, d.notesFinal, false);
}

async function attempt(d, short, slow) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 420, height: 1400 } });
  try {
    await page.goto(FORM_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const f = await findFormFrame(page);
    await page.waitForTimeout(slow ? 6000 : 3000);
    await fillForm(f, { ...d, notesFinal: buildNotes(d, short) }, slow);
    await page.waitForTimeout(slow ? 4000 : 2000);
    await f.locator('button', { hasText: 'إرسال الإعلام' }).first().click();
    await page.waitForTimeout(d.imagePaths?.length ? 12000 : 9000);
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
  const leak = /العداد/.test(subject) ? 'coffret' : /قناة|قناه|canalisation/i.test(subject) ? 'canalisation' : 'tuyau';
  return {
    malformed: count('الموضوع') > 1 || count('العنوان') > 1,
    reminder: /تذكير/.test(block),
    isLeak: /تسرب/.test(subject),
    subject, address, petition,
    raw: {
      meter: f(['عقد الاشتراك']), leak_type: leak, place: address.slice(0, 200),
      phone: f(['رقم الهاتف', 'الهاتف']), name: null, notes: null,
    },
    original: (petition ? 'عريضة ' + petition + ' | ' : '') + 'العنوان: ' + address,
  };
}

async function processSingleValidation(chatId, result, tag, seen) {
  const { d, missing, reject } = result;
  if (reject) return say(chatId, 'لم يُسجَّل البلاغ.\n' + reject + '\n\n' + tag);
  if (missing.length) return say(chatId, 'لم يُسجَّل البلاغ. ينقص: ' + missing.join('، ') + '\n\n' + tag);
  const key = d.meter + '|' + d.place;
  if (seen.has(key)) return say(chatId, 'تجاهلت بلاغاً مكرراً في نفس الدفعة: عداد ' + d.meter + '\n' + tag);
  seen.add(key);
  const res = await submitReport(d, chatId);
  await say(
    chatId,
    (res.ok ? 'تم التسجيل ✅' : 'لم أتأكد من التسجيل ⚠️ راجع الجدول قبل إعادة الإرسال') +
      `\nعداد ${d.meter} | ${d.delegation} | ${LEAK_TYPES[d.leak].label}\n${d.place}` +
      (d.imagePaths?.length ? `\n📸 رُفعت ${d.imagePaths.length} صورة` : '') +
      (d.usedDefault ? '\n(سُجّل الرقم الافتراضي)' : '') +
      (d.meterNotes && d.meterNotes.length ? '\n🔢 ' + d.meterNotes.join('؛ ') : '') +
      (d.defaults && d.defaults.length ? '\n⚠️ قيم افتراضية: ' + d.defaults.join('، ') : '') +
      (d.areaNotes && d.areaNotes.length ? '\n📍 ' + d.areaNotes.join('؛ ') : '') +
      (res.ok ? '\n(طريقة: ' + res.mode + ')' : res.text ? '\n\nرد الصفحة: ' + res.text : '')
  );
}

async function handleBundle(chatId, bundle, seen) {
  const { text, images } = bundle;
  const imagePaths = images.map((img) => img.localPath);
  const tag = text ? '«' + text.replace(/\s+/g, ' ').slice(0, 80) + '»' : `«بلاغ بصورة (${images.length})»`;

  try {
    if (!images.length && text) {
      const sm = parseStructured(text);
      if (sm) {
        const sTag = '«' + (sm.address || sm.subject).slice(0, 80) + '»';
        if (sm.malformed) return say(chatId, 'لم يُسجَّل: رسالة مدمجة أو مشوّهة (فيها أكثر من بلاغ). أعد تحويل كل بلاغ وحده.\n' + sTag);
        if (sm.reminder) return say(chatId, 'تذكير لبلاغ سابق، لم يُسجَّل.\n' + sTag);
        if (!sm.isLeak) return say(chatId, 'ليس بلاغ تسرب (الموضوع: ' + sm.subject + ')، لم يُسجَّل.\n' + sTag);
        let raw = sm.raw;
        const first = resolveDelegation(raw, sm.address);
        if (!first.delegation && !first.reject) {
          try {
            const items = await extract(sm.address);
            const g = items[0] || {};
            raw = { ...raw, delegation: g.delegation, delegation_inferred: g.delegation_inferred, km: g.km, in_gabes: g.in_gabes };
          } catch (e) { console.log('تعذر استنتاج المعتمدية:', e.message); }
        }
        const res = validate(raw, sm.original, sm.address, []);
        return await processSingleValidation(chatId, res, sTag, seen);
      }
    }

    const items = await extract(text, images);
    if (items.length > 1) {
      await say(chatId, `تم اكتشاف ${items.length} بلاغات منفصلة في الرسالة، سأعالجها تباعاً.`);
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const areaScope = items.length > 1 ? [item.place, item.delegation].filter(Boolean).join(' ') : [text, item.place].filter(Boolean).join(' ');
      const itemTag = items.length > 1 ? `«بلاغ ${i + 1}: ${item.place || item.meter || ''}»` : tag;
      const imgsForThis = i === 0 ? imagePaths : [];
      const res = validate(item, text || '(بلاغ مصور)', areaScope, imgsForThis);
      await processSingleValidation(chatId, res, itemTag, seen);
    }
  } catch (e) {
    console.log('خطأ:', e.message);
    await say(chatId, 'تعذّر التسجيل: ' + String(e.message).slice(0, 300) + '\nأعد إرسال الرسالة لاحقاً.');
  }
}

// تجميع الرسائل: 10 ثوانٍ فقط إذا وُجدت صور، وفصل تام للنصوص الخالصة
function groupMessages(messages) {
  const bundles = [];
  for (const m of messages) {
    const hasPhoto = Boolean(m.photo && m.photo.length);
    let text = (m.text || m.caption || '').trim();
    if (m.location) text += `\nالموقع: https://maps.google.com/?q=${m.location.latitude},${m.location.longitude}`;
    text = text.trim();

    if (!hasPhoto && !text) continue;

    const last = bundles[bundles.length - 1];
    const timeDiff = last ? Math.abs(m.date - last.lastDate) : Infinity;

    if (last && timeDiff <= 10 && (last.hasPhoto || hasPhoto)) {
      if (text) last.texts.push(text);
      if (hasPhoto) {
        last.hasPhoto = true;
        last.photoIds.push(m.photo[m.photo.length - 1].file_id);
      }
      last.lastDate = m.date;
    } else {
      bundles.push({
        texts: text ? [text] : [],
        photoIds: hasPhoto ? [m.photo[m.photo.length - 1].file_id] : [],
        hasPhoto,
        lastDate: m.date,
      });
    }
  }
  return bundles;
}

async function main() {
  const upd = await tg('getUpdates', { timeout: 0, allowed_updates: ['message'] });
  const updates = upd.result || [];
  if (!updates.length) return console.log('لا رسائل جديدة');

  const maxId = Math.max(...updates.map((u) => u.update_id));
  await tg('getUpdates', { offset: maxId + 1, timeout: 0 });
  console.log('رسائل واردة:', updates.length);

  const validMsgs = [];
  for (const u of updates) {
    const m = u.message;
    if (!m) continue;
    const chatId = m.chat.id;
    if (String(chatId) !== OWNER) {
      await say(chatId, 'هذا البوت خاص. رقم محادثتك: ' + chatId);
      continue;
    }
    const rawTxt = (m.text || '').trim();
    if (rawTxt.startsWith('/start') && !m.photo) {
      await say(chatId, 'حوّل إليّ رسالة البلاغ (نص أو صور) من واتساب وسأسجلها.');
      continue;
    }
    validMsgs.push(m);
  }

  const seen = new Set();
  const bundles = groupMessages(validMsgs);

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
        if (blocks.length > 1) await say(OWNER, 'وصلت ' + blocks.length + ' رسائل مهيكلة، سأعالجها واحدة واحدة.');
        for (const blk of blocks) {
          await handleBundle(OWNER, { text: blk, images: [] }, seen);
        }
      } else {
        await handleBundle(OWNER, { text: fullText, images }, seen);
      }
    } finally {
      for (const img of images) {
        try { fs.unlinkSync(img.localPath); } catch (_) {}
      }
    }
  }
}

module.exports = { parseStructured, splitBlocks, groupMessages, processMeterNumber, resolveDelegation, extractKm, submitReport, validate, normPhone, normMeter, fillForm, findFormFrame, DELEGATIONS };
if (require.main === module) main().catch((e) => { console.error('فشل عام:', e.message); process.exit(1); });
