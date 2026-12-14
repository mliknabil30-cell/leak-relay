'use strict';
// وسيط: رسائل واتساب المحوَّلة إلى بوت تيليغرام -> استخراج الحقول -> تعبئة نموذج الإبلاغ.
const { chromium } = require('playwright');

const env = process.env;
const TOKEN = env.TELEGRAM_TOKEN;
const OWNER = String(env.TELEGRAM_CHAT_ID || '');
const FORM_URL = env.FORM_URL;
const GEMINI_KEY = env.GEMINI_API_KEY;
const GEMINI_MODEL = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const DEFAULT_PHONE = env.DEFAULT_PHONE || '';

const DELEGATIONS = [
  'صفاقس المدينة', 'صفاقس الجنوبية', 'طينة', 'عقارب',
  'الغريبة', 'بئر علي بن خليفة', 'الصخيرة', 'المحرس',
];
// المفتاح -> جزء من نص الخيار في القائمة (للمطابقة)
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

// ---------- Gemini ----------
async function extract(text) {
  const prompt = `أنت تستخرج بيانات بلاغ تسرب مياه من رسالة واتساب (بالدارجة التونسية أو العربية أو الفرنسية).
أرجع JSON فقط بهذه الحقول، وضع null لأي حقل غير مذكور صراحة. لا تخمّن ولا تخترع قيماً.
- meter: رقم العداد (أرقام فقط) أو null
- delegation: واحدة حرفياً من ${JSON.stringify(DELEGATIONS)} أو null إن لم تُذكر أو لم تطابق بوضوح
- leak_type: "tuyau" (تسرب بأنبوب) أو "canalisation" (تسرب بالقناة/canalisation) أو "coffret" (تسرب بصندوق العداد/coffret compteur) أو null
- place: مكان التسرب (الحي، الشارع، علامة قريبة) كما ورد أو null
- phone: رقم هاتف صاحب البلاغ (8 أرقام) أو null
- name: اسم صاحب البلاغ أو null
- notes: أي معلومة إضافية مفيدة (حجم التسرب، منذ متى) أو null
الرسالة:
"""${text}"""`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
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
    return JSON.parse(t.replace(/^```json|```$/g, '').trim());
  }
  throw new Error('Gemini غير متاح الآن (حدّ الاستعمال أو خلل مؤقت)');
}

// ---------- التحقق ----------
function buildNotes(d, short) {
  const parts = [];
  if (d.usedDefault) parts.push('الرقم الأصلي غير متوفر (رقم افتراضي)');
  if (!short) {
    if (d.notes) parts.push(d.notes);
    parts.push('الرسالة الأصلية: ' + String(d.original || '').replace(/\s+/g, ' ').slice(0, 120));
  }
  return parts.join(' | ').slice(0, short ? 100 : 300);
}

function validate(raw, originalText) {
  const d = {
    meter: normMeter(raw.meter),
    delegation: DELEGATIONS.includes(raw.delegation) ? raw.delegation : null,
    leak: LEAK_TYPES[raw.leak_type] ? raw.leak_type : null,
    place: clean(raw.place),
    phone: normPhone(raw.phone),
    name: clean(raw.name),
    notes: clean(raw.notes),
  };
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
    await page.waitForTimeout(9000);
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
  // المحاولة 1: عادية. إن رفضها النموذج صراحةً: محاولة 2 بملاحظات قصيرة وتعبئة بطيئة.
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

// ---------- التشغيل ----------
async function main() {
  const upd = await tg('getUpdates', { timeout: 0, allowed_updates: ['message'] });
  const updates = upd.result || [];
  if (!updates.length) return console.log('لا رسائل جديدة');
  // نؤكد الاستلام أولاً حتى لا يُسجَّل البلاغ مرتين إن تعطّل شيء لاحقاً
  const maxId = Math.max(...updates.map((u) => u.update_id));
  await tg('getUpdates', { offset: maxId + 1, timeout: 0 });
  console.log('رسائل واردة:', updates.length);

  const seen = new Set();
  for (const u of updates) {
    const m = u.message;
    if (!m) continue;
    const chatId = m.chat.id;
    if (String(chatId) !== OWNER) {
      await say(chatId, 'هذا البوت خاص. رقم محادثتك: ' + chatId);
      continue;
    }
    let text = (m.text || m.caption || '').trim();
    if (m.location) text += `\nالموقع: https://maps.google.com/?q=${m.location.latitude},${m.location.longitude}`;
    if (!text || text.startsWith('/start')) {
      await say(chatId, 'حوّل إليّ رسالة البلاغ من واتساب وسأسجلها.');
      continue;
    }
    try {
      const { d, missing } = validate(await extract(text), text);
      if (missing.length) {
        await say(chatId, 'لم يُسجَّل البلاغ. ينقص: ' + missing.join('، ') + '\n\n«' + text.slice(0, 150) + '»');
        continue;
      }
      const key = d.meter + '|' + d.place;
      if (seen.has(key)) {
        await say(chatId, 'تجاهلت بلاغاً مكرراً في نفس الدفعة (نفس العداد والمكان): عداد ' + d.meter);
        continue;
      }
      seen.add(key);
      const res = await submitReport(d, chatId);
      await say(
        chatId,
        (res.ok ? 'تم التسجيل ✅' : 'لم أتأكد من التسجيل ⚠️ راجع الجدول قبل إعادة الإرسال') +
          `\nعداد ${d.meter} | ${d.delegation} | ${LEAK_TYPES[d.leak].label}\n${d.place}` +
          (d.usedDefault ? '\n(سُجّل الرقم الافتراضي)' : '') +
          (res.ok ? '\n(طريقة: ' + res.mode + ')' : res.text ? '\n\nرد الصفحة: ' + res.text : '')
      );
    } catch (e) {
      console.log('خطأ:', e.message); // لا نطبع محتوى الرسائل (السجل علني في مستودع عام)
      await say(chatId, 'تعذّر التسجيل: ' + String(e.message).slice(0, 300) + '\nأعد إرسال الرسالة لاحقاً.');
    }
  }
}

module.exports = { submitReport, validate, normPhone, normMeter, fillForm, findFormFrame, DELEGATIONS };
if (require.main === module) main().catch((e) => { console.error('فشل عام:', e.message); process.exit(1); });
