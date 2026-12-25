import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { lateMinutes, fineFor, payroll } from './rules.js';
import {
  localDate, localHM, toMs, addDays, weekday, monthOf, monthDays, addMonths,
  isDate, isMonth, isHM, fmtDate, fmtMonth, fmtSum,
} from './time.js';

/** Foydalanuvchiga ko'rsatiladigan tushunarli xato. */
export class UserError extends Error {}
const fail = (msg) => { throw new UserError(msg); };

const MIN = 60_000;
const GAP = 3 * MIN; // shundan uzoq jimlik "platforma o'chiq edi" deb hisoblanadi
const sha = (s) => createHash('sha256').update(s).digest('hex');
const toId = (v, msg) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 2 ** 31 ? n : fail(msg);
};

export function normalizePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.length === 9) d = `998${d}`;
  return d.length >= 10 && d.length <= 15 ? `+${d}` : null;
}
const parseSum = (v, label) => {
  const s = String(v ?? '').replace(/[\s,.']/g, '');
  if (!/^\d{1,12}$/.test(s)) fail(`${label}: faqat raqam yozing`);
  return Number(s);
};
const rangeText = (r) => (r.from_date === r.to_date ? fmtDate(r.from_date) : `${fmtDate(r.from_date)} – ${fmtDate(r.to_date)}`);

export function createService(db, now = Date.now) {
  const all = (sql, ...a) => db.query(sql, a);
  const get = async (sql, ...a) => (await db.query(sql, a))[0];
  const today = () => localDate(now());
  const svc = { now, today, rangeText, onQueue: () => {} };

  // ---------- Sozlamalar ----------
  const setting = async (k) => (await get('SELECT value FROM settings WHERE key=$1', k))?.value ?? null;
  const setSetting = (k, v, q = db.query) =>
    q('INSERT INTO settings VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=excluded.value', [k, v == null ? null : String(v)]);
  const secret = async (k) => {
    const v = await setting(k);
    if (v) return v;
    await all('INSERT INTO settings VALUES ($1,$2) ON CONFLICT (key) DO NOTHING', k, randomBytes(24).toString('base64url'));
    return setting(k);
  };
  svc.qrSecret = () => secret('qr_secret');
  svc.screenKey = () => secret('screen_key');
  svc.resetScreenKey = () => setSetting('screen_key', randomBytes(24).toString('base64url'));
  svc.settings = async () => {
    const s = Object.fromEntries((await all('SELECT key, value FROM settings')).map((r) => [r.key, r.value]));
    return {
      tiers: [1, 2, 3, 4].map((i) => Number(s[`tier${i}`] ?? 0)),
      absentFine: Number(s.absent_fine ?? 0),
      capPct: s.cap_pct == null ? null : Number(s.cap_pct),
      managerPhone: s.manager_phone ?? '',
      managerLinked: !!s.manager_tg,
    };
  };
  svc.saveFines = async (f) => {
    const tiers = [1, 2, 3, 4].map((i) => parseSum(f[`tier${i}`], `${i}-bosqich`));
    const absent = parseSum(f.absent_fine, 'Kelmaganlik jarimasi');
    const capRaw = String(f.cap_pct ?? '').trim().replace(',', '.');
    if (capRaw && !(Number(capRaw) >= 0 && Number(capRaw) <= 100)) fail('Chegara 0 dan 100 gacha foiz bo\'lishi kerak');
    await db.tx(async (q) => {
      for (const [i, v] of tiers.entries()) await setSetting(`tier${i + 1}`, v, q);
      await setSetting('absent_fine', absent, q);
      await setSetting('cap_pct', capRaw ? Number(capRaw) : null, q);
    });
  };
  svc.saveManagerPhone = async (raw) => {
    const p = normalizePhone(raw) ?? fail('Telefon raqami noto\'g\'ri');
    if (p !== (await setting('manager_phone'))) { await setSetting('manager_phone', p); await setSetting('manager_tg', null); }
  };
  svc.isManager = async (tgId) => (await setting('manager_tg')) === String(tgId);

  // ---------- Parol va sessiya ----------
  const hashPw = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
  const samePw = (pw, stored) => !!stored && timingSafeEqual(Buffer.from(hashPw(String(pw ?? ''), stored.split(':')[0])), Buffer.from(stored));
  svc.hasPassword = async () => !!(await setting('password'));
  svc.setPassword = async (pw) => {
    if (String(pw ?? '').length < 8) fail('Parol kamida 8 ta belgidan iborat bo\'lsin');
    await setSetting('password', hashPw(pw));
    await all('DELETE FROM sessions');
  };
  /** Render'dagi ADMIN_PASSWORD o'zgarsa, parol shunga almashadi (parol unutilganda ham shu yo'l). */
  svc.applyAdminPassword = async (pw) => {
    if (samePw(pw, await setting('admin_env'))) return false;
    await svc.setPassword(pw);
    await setSetting('admin_env', hashPw(pw));
    return true;
  };
  svc.checkPassword = async (pw) => samePw(pw, await setting('password'));
  svc.createSession = async () => {
    const t = randomBytes(32).toString('base64url');
    await all('DELETE FROM sessions WHERE expires<$1', now());
    await all('INSERT INTO sessions VALUES ($1,$2)', sha(t), now() + 12 * 60 * MIN);
    return t;
  };
  svc.validSession = async (t) => !!t && !!(await get('SELECT 1 FROM sessions WHERE hash=$1 AND expires>$2', sha(t), now()));
  svc.dropSession = async (t) => { if (t) await all('DELETE FROM sessions WHERE hash=$1', sha(t)); };

  // ---------- Telegram'ga chiqadigan xabarlar navbati ----------
  const queue = async (chatId, text, buttons) => {
    if (!chatId) return;
    await all('INSERT INTO outbox (chat_id,text,buttons) VALUES ($1,$2,$3)', Number(chatId), text, buttons ? JSON.stringify(buttons) : null);
    svc.onQueue();
  };
  const tellManager = async (text, buttons) => queue(await setting('manager_tg'), text, buttons);
  const tellEmployee = async (emp, text) => { if (emp.active) await queue(emp.tg_id, text); };
  svc.outbox = () => all('SELECT * FROM outbox ORDER BY id LIMIT 50');
  svc.outboxDone = async (id) => { await all('DELETE FROM outbox WHERE id=$1', id); };

  // ---------- Kunlarni hisoblash ----------
  // Baza uzoqda bo'lgani uchun kerakli ma'lumot bir marta yuklanadi, keyin xotirada hisoblanadi.
  async function load(ids, from, to) {
    const [terms, days, requests, holidays, closed] = await Promise.all([
      all('SELECT * FROM terms WHERE employee_id = ANY($1::int[]) ORDER BY from_date DESC', ids),
      all('SELECT * FROM days WHERE employee_id = ANY($1::int[]) AND date BETWEEN $2 AND $3', ids, from, to),
      all("SELECT * FROM requests WHERE status='approved' AND employee_id = ANY($1::int[]) AND from_date<=$3 AND to_date>=$2", ids, from, to),
      all('SELECT date FROM holidays WHERE date BETWEEN $1 AND $2', from, to),
      all('SELECT month FROM closures'),
    ]);
    const byId = new Map();
    for (const t of terms) byId.set(t.employee_id, [...(byId.get(t.employee_id) ?? []), t]);
    return {
      termAt: (id, date) => { const list = byId.get(id); return list.find((t) => t.from_date <= date) ?? list.at(-1); },
      rows: new Map(days.map((r) => [`${r.employee_id}|${r.date}`, r])),
      approved: (id, date) => requests.some((r) => r.employee_id === id && r.from_date <= date && r.to_date >= date),
      holidays: new Set(holidays.map((h) => h.date)),
      closed: new Set(closed.map((c) => c.month)),
    };
  }
  const planned = (c, id, date) => c.termAt(id, date).work_days.split(',').includes(String(weekday(date))) && !c.holidays.has(date);
  const employed = (e, date) => date >= e.start_date && (!e.end_date || date <= e.end_date);

  /** Bitta xodimning bitta kuni: hamma sahifa va hisob shu natijadan foydalanadi. */
  function evaluate(c, e, date) {
    const work = planned(c, e.id, date);
    const t = c.termAt(e.id, date);
    const r = c.rows.get(`${e.id}|${date}`);
    const d = { date, work, start: t.work_start, end: t.work_end, row: r, kind: 'off', lateMin: 0, fine: 0, earlyMin: 0, noOut: false, check: false };
    if (!employed(e, date)) return { ...d, kind: 'notemployed' };
    const ok = c.approved(e.id, date);
    d.approved = ok;
    if (r?.in_at) {
      const fined = work && !ok;
      d.kind = 'worked';
      d.lateMin = work ? r.late_min : 0;
      d.check = fined && !!r.needs_check;
      d.fine = fined && !r.cancelled && !r.needs_check ? r.fine : 0;
      if (work && r.out_at) d.earlyMin = Math.max(0, Math.floor((toMs(date, t.work_end) - r.out_at) / MIN));
      d.noOut = !r.out_at && now() >= toMs(date, t.work_end);
      return d;
    }
    if (!work) return d;
    if (ok) return { ...d, kind: 'excused' };
    if (r?.absent) {
      return { ...d, kind: r.needs_check ? 'check' : 'unexcused', check: !!r.needs_check, fine: r.needs_check || r.cancelled ? 0 : r.fine };
    }
    if (date < e.tracked_from) return { ...d, kind: 'untracked' };
    return { ...d, kind: date > today() || now() < toMs(date, t.work_start) ? 'future' : 'waiting' };
  }
  const dayOf = async (e, date) => evaluate(await load([e.id], date, date), e, date);

  // ---------- Xodimlar ----------
  const employee = async (id) =>
    (await get('SELECT * FROM employees WHERE id=$1', toId(id, 'Xodim topilmadi'))) ?? fail('Xodim topilmadi');
  const termAt = async (id, date) =>
    (await get('SELECT * FROM terms WHERE employee_id=$1 AND from_date<=$2 ORDER BY from_date DESC LIMIT 1', id, date)) ??
    get('SELECT * FROM terms WHERE employee_id=$1 ORDER BY from_date LIMIT 1', id);
  const withTerm = async (e) => e && { ...e, term: await termAt(e.id, today()) };
  svc.employee = async (id) => withTerm(await employee(id));
  svc.nextTerm = (id) => get('SELECT * FROM terms WHERE employee_id=$1 AND from_date>$2 ORDER BY from_date LIMIT 1', Number(id), today());
  svc.employees = async (active = 1) => {
    const list = await all('SELECT * FROM employees WHERE active=$1 ORDER BY name', active);
    if (!list.length) return [];
    const c = await load(list.map((e) => e.id), today(), today());
    return list.map((e) => ({ ...e, term: c.termAt(e.id, today()) }));
  };
  svc.byTg = async (tgId) => withTerm(await get('SELECT * FROM employees WHERE tg_id=$1 AND active=1', tgId));
  svc.day = async (id, date) => dayOf(await employee(id), date);
  svc.today_ = async () => {
    const list = await all('SELECT * FROM employees WHERE active=1 ORDER BY name');
    if (!list.length) return [];
    const c = await load(list.map((e) => e.id), today(), today());
    return list.map((e) => ({ employee: e, day: evaluate(c, e, today()) }));
  };

  function readTerm(f) {
    const days = [].concat(f.work_days ?? []).map(Number).filter((d) => d >= 1 && d <= 7);
    if (!days.length) fail('Kamida bitta ish kunini belgilang');
    if (!isHM(f.work_start) || !isHM(f.work_end)) fail('Ish vaqtini to\'g\'ri kiriting');
    if (f.work_start >= f.work_end) fail('Ish tugashi boshlanishidan keyin bo\'lishi kerak');
    const salary = parseSum(f.salary, 'Oylik');
    if (!salary) fail('Oylikni kiriting');
    return [salary, f.work_start, f.work_end, [...new Set(days)].sort().join(',')];
  }
  async function readPerson(f, id = 0) {
    const name = String(f.name ?? '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 100) fail('Ismni kiriting');
    const phone = normalizePhone(f.phone) ?? fail('Telefon raqami noto\'g\'ri');
    if (await get('SELECT 1 FROM employees WHERE phone=$1 AND active=1 AND id<>$2', phone, id)) fail('Bu telefon raqami boshqa xodimga yozilgan');
    return { name, phone };
  }
  svc.addEmployee = async (f) => {
    const { name, phone } = await readPerson(f);
    const term = readTerm(f);
    if (!isDate(f.start_date)) fail('Ish boshlagan sanani kiriting');
    // Platformaga qo'shilgunicha bo'lgan kunlar "kelmagan" deb hisoblanmaydi.
    const t = today();
    const from = now() < toMs(t, term[1]) ? t : addDays(t, 1);
    return db.tx(async (q) => {
      const [{ id }] = await q('INSERT INTO employees (name,phone,start_date,tracked_from) VALUES ($1,$2,$3,$4) RETURNING id',
        [name, phone, f.start_date, f.start_date > from ? f.start_date : from]);
      await q('INSERT INTO terms VALUES ($1,$2,$3,$4,$5,$6)', [id, f.start_date < t ? f.start_date : t, ...term]);
      return id;
    });
  };
  svc.updateEmployee = async (id, f) => {
    const e = await employee(id);
    const { name, phone } = await readPerson(f, e.id);
    const term = readTerm(f);
    const from = f.from_date || today();
    if (!isDate(from) || from < today()) fail('O\'zgarish sanasi bugundan oldin bo\'lmasin');
    await db.tx(async (q) => {
      await q('UPDATE employees SET name=$1, phone=$2, tg_id=CASE WHEN phone=$2 THEN tg_id ELSE NULL END WHERE id=$3', [name, phone, e.id]);
      await q(`INSERT INTO terms VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (employee_id,from_date) DO UPDATE SET
        salary=excluded.salary, work_start=excluded.work_start, work_end=excluded.work_end, work_days=excluded.work_days`, [e.id, from, ...term]);
    });
  };
  svc.unlink = async (id) => { await all('UPDATE employees SET tg_id=NULL WHERE id=$1', (await employee(id)).id); };
  svc.archive = async (id, endDate) => {
    const e = await employee(id);
    if (!isDate(endDate) || endDate < e.start_date || endDate > today()) fail('Oxirgi ish kuni noto\'g\'ri');
    if ((await isClosed(monthOf(endDate))) || (await isClosed(addMonths(monthOf(endDate), 1)))) fail('Bu oy yopilgan, boshqa sanani tanlang');
    await all('UPDATE employees SET active=0, end_date=$1, tg_id=NULL WHERE id=$2', endDate, e.id);
  };

  /** Bot: tugma orqali kelgan, egasi tekshirilgan raqamni ulaydi. */
  svc.linkPhone = async (tgId, raw) => {
    const phone = normalizePhone(raw);
    const manager = !!phone && phone === (await setting('manager_phone'));
    if (manager) await setSetting('manager_tg', tgId);
    const e = phone && (await get('SELECT * FROM employees WHERE phone=$1 AND active=1', phone));
    if (e) await db.tx(async (q) => {
      await q('UPDATE employees SET tg_id=NULL WHERE tg_id=$1', [tgId]);
      await q('UPDATE employees SET tg_id=$1 WHERE id=$2', [tgId, e.id]);
    });
    return { manager, employee: await svc.byTg(tgId) };
  };

  // ---------- Bayramlar ----------
  svc.holidays = () => all('SELECT * FROM holidays ORDER BY date DESC');
  svc.addHoliday = async (date, name) => {
    if (!isDate(date)) fail('Bayram sanasini kiriting');
    if (await isClosed(monthOf(date))) fail('Bu oy yopilgan');
    await all('INSERT INTO holidays VALUES ($1,$2) ON CONFLICT (date) DO UPDATE SET name=excluded.name', date, String(name ?? '').trim().slice(0, 100) || 'Bayram');
  };
  svc.removeHoliday = async (date) => {
    if (!isDate(date)) fail('Sana noto\'g\'ri');
    if (await isClosed(monthOf(date))) fail('Bu oy yopilgan');
    // Bayram bekor qilinsa, o'tgan kun birdan "kelmagan"ga aylanib qolmasin.
    if (date <= today()) fail('O\'tgan bayramni o\'chirib bo\'lmaydi');
    await all('DELETE FROM holidays WHERE date=$1', date);
  };

  svc.heartbeat = async () => {
    const last = Number((await setting('last_alive')) ?? 0);
    if (now() - last > GAP) await all('INSERT INTO outages VALUES ($1,$2)', last, now());
    await setSetting('last_alive', now());
  };
  const wasDown = async (from, to) => {
    const last = Number((await setting('last_alive')) ?? 0);
    return !!(await get('SELECT 1 FROM outages WHERE from_ms<$1 AND to_ms>$2', to, from)) || (now() - last > GAP && last < to);
  };

  // ---------- Keldi / ketdi ----------
  svc.nextAction = async (e, at) => {
    const r = await get('SELECT in_at, out_at FROM days WHERE employee_id=$1 AND date=$2', e.id, localDate(at));
    return !r?.in_at ? 'in' : !r.out_at ? 'out' : 'done';
  };

  svc.checkIn = async (e, at) => {
    const date = localDate(at);
    if (!employed(e, date)) fail('Ish boshlash sanangiz hali kelmagan. Rahbarga murojaat qiling.');
    const month = monthDays(monthOf(date));
    let c = await load([e.id], month[0], date);
    const old = c.rows.get(`${e.id}|${date}`);
    if (old?.in_at) fail('Bugun kelganingiz allaqachon yozilgan.');
    if (old?.absent) fail('Bugungi ish vaqti tugagan. Rahbarga murojaat qiling.');
    const t = c.termAt(e.id, date);
    const work = planned(c, e.id, date);
    const start = toMs(date, t.work_start);
    if (work && at >= toMs(date, t.work_end)) fail('Bugungi ish vaqti tugagan. Rahbarga murojaat qiling.');
    const late = work && date >= e.tracked_from ? lateMinutes(start, at) : 0;
    const fine = fineFor(late, (await svc.settings()).tiers);
    const check = late > 0 && (await wasDown(start - 5 * MIN, at)) ? 1 : 0;
    const added = await all(`INSERT INTO days (employee_id,date,in_at,late_min,fine,needs_check) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (employee_id,date) DO NOTHING RETURNING date`, e.id, date, at, late, fine, check);
    if (!added.length) fail('Bugun kelganingiz allaqachon yozilgan.');
    c = await load([e.id], month[0], date);
    const d = evaluate(c, e, date);
    if (d.check) await tellManager(`⚠️ ${e.name} ${localHM(at)} da belgilandi (${late} daqiqa kech), lekin platforma shu orada o'chiq bo'lgan. Jarimani platformada tekshiring.`);
    const count = late ? month.filter((x) => x <= date && evaluate(c, e, x).lateMin > 0).length : 0;
    return { ...d, at, count };
  };
  svc.checkOut = async (e, at) => {
    const date = localDate(at);
    const done = 'Bugun ketganingiz allaqachon yozilgan yoki hali kelmagansiz.';
    const r = await get('SELECT in_at, out_at FROM days WHERE employee_id=$1 AND date=$2', e.id, date);
    if (!r?.in_at || r.out_at) fail(done);
    if (at < r.in_at) fail('QR kodni qayta skanerlang.');
    const saved = await all('UPDATE days SET out_at=$1 WHERE employee_id=$2 AND date=$3 AND out_at IS NULL RETURNING date', at, e.id, date);
    if (!saved.length) fail(done);
    const d = await dayOf(e, date);
    if (d.earlyMin > 0) await tellManager(`🚪 ${e.name} ${localHM(at)} da ketdi, ish tugashiga ${d.earlyMin} daqiqa bor edi.`);
    return { ...d, at };
  };

  // ---------- Kelolmaslik so'rovlari ----------
  svc.checkRange = async (e, from, to, at = now()) => {
    const t = localDate(at);
    if (!isDate(from) || !isDate(to) || from > to) fail('Sana noto\'g\'ri yozilgan.');
    if (from < t) fail('O\'tib ketgan kun uchun so\'rov yuborib bo\'lmaydi.');
    if (to > addDays(t, 365)) fail('Sana juda uzoq.');
    const c = await load([e.id], from, to);
    if (from === t && planned(c, e.id, t) && at >= toMs(t, c.termAt(e.id, t).work_start)) fail('Bugungi ish vaqti boshlangan. So\'rov ish boshlanishidan oldin yuboriladi.');
    let any = false;
    for (let d = from; d <= to; d = addDays(d, 1)) any ||= planned(c, e.id, d) && employed(e, d);
    if (!any) fail('Bu kunlarda sizda ish kuni yo\'q, so\'rov kerak emas.');
    if (await get("SELECT 1 FROM requests WHERE employee_id=$1 AND status<>'rejected' AND from_date<=$2 AND to_date>=$3", e.id, to, from)) fail('Bu kunlar uchun so\'rov allaqachon yuborilgan.');
  };
  svc.createRequest = async (e, from, to, reason, at = now()) => {
    await svc.checkRange(e, from, to, at);
    const text = String(reason ?? '').trim();
    if (!text) fail('Sababini yozing.');
    if (text.length > 500) fail('Sabab juda uzun, 500 belgidan oshmasin.');
    const [{ id }] = await all('INSERT INTO requests (employee_id,from_date,to_date,reason,created_at) VALUES ($1,$2,$3,$4,$5) RETURNING id', e.id, from, to, text, at);
    await tellManager(`🗓 ${e.name} kelolmasligini aytdi\nKun: ${rangeText({ from_date: from, to_date: to })}\nSabab: ${text}`,
      [[{ text: '✅ Tasdiqlash', data: `req:a:${id}` }, { text: '❌ Rad etish', data: `req:r:${id}` }]]);
    return id;
  };
  svc.requests = () => all(`SELECT r.*, e.name FROM requests r JOIN employees e ON e.id=r.employee_id
    ORDER BY (r.status='pending') DESC, r.from_date DESC, r.id DESC LIMIT 200`);
  svc.pendingCount = async () => (await get("SELECT count(*) AS n FROM requests WHERE status='pending'")).n;
  svc.decide = async (id, status) => {
    const r = (await get('SELECT * FROM requests WHERE id=$1', toId(id, 'So\'rov topilmadi'))) ?? fail('So\'rov topilmadi');
    if (!['approved', 'rejected'].includes(status)) fail('Noto\'g\'ri amal');
    const already = (s) => fail(`So'rovga allaqachon javob berilgan: ${s === 'approved' ? 'tasdiqlangan' : 'rad etilgan'}.`);
    if (r.status === status || r.status === 'approved') already(r.status);
    for (let m = monthOf(r.from_date); m <= monthOf(r.to_date); m = addMonths(m, 1)) if (await isClosed(m)) fail(`${fmtMonth(m)} yopilgan, javobni o'zgartirib bo'lmaydi.`);
    const saved = await all("UPDATE requests SET status=$1, decided_at=$2 WHERE id=$3 AND status<>'approved' AND status<>$1 RETURNING id", status, now(), r.id);
    if (!saved.length) already(status);
    const e = await employee(r.employee_id);
    await tellEmployee(e, status === 'approved'
      ? `✅ So'rovingiz tasdiqlandi: ${rangeText(r)}. Bu kunlar uchun jarima yozilmaydi.`
      : `❌ So'rovingiz rad etildi: ${rangeText(r)}. Kelmasangiz, jarima yoziladi.`);
    return { ...r, status, name: e.name };
  };

  // ---------- Har daqiqalik ish: kun yakuni va eslatma ----------
  svc.finalize = async () => {
    const t = today();
    const list = await all('SELECT * FROM employees');
    if (!list.length) return;
    const since = addDays(t, -62);
    const c = await load(list.map((e) => e.id), since, t);
    const { absentFine } = await svc.settings();
    for (const e of list) {
      for (let date = since > e.tracked_from ? since : e.tracked_from; date <= t; date = addDays(date, 1)) {
        if (c.closed.has(monthOf(date))) continue;
        const d = evaluate(c, e, date);
        const end = toMs(date, d.end);
        if (d.kind === 'waiting' && now() >= end) {
          const start = toMs(date, d.start);
          const check = (await wasDown(start - 30 * MIN, start + 30 * MIN)) ? 1 : 0;
          const added = await all(`INSERT INTO days (employee_id,date,absent,fine,needs_check) VALUES ($1,$2,1,$3,$4)
            ON CONFLICT (employee_id,date) DO NOTHING RETURNING date`, e.id, date, absentFine, check);
          if (!added.length) continue;
          if (check) await tellManager(`⚠️ ${e.name}, ${fmtDate(date)}: kelgani belgilanmagan, lekin platforma ish boshlanishida o'chiq bo'lgan. Platformada tekshiring.`);
          else {
            const pending = await get("SELECT 1 FROM requests WHERE employee_id=$1 AND status='pending' AND from_date<=$2 AND to_date>=$2", e.id, date);
            await tellEmployee(e, `❗️ ${fmtDate(date)}: ishga kelmadingiz. Jarima: ${fmtSum(absentFine)} so'm.${pending ? '\nSo\'rovingizga hali javob berilmagan. Tasdiqlansa, jarima olib tashlanadi.' : ''}`);
          }
        }
        if (date === t && d.work && d.kind === 'worked' && !d.row.out_at && !d.row.reminded && now() >= end + 15 * MIN) {
          const marked = await all('UPDATE days SET reminded=1 WHERE employee_id=$1 AND date=$2 AND reminded=0 RETURNING date', e.id, date);
          if (marked.length) await tellEmployee(e, '🔔 Ish vaqtingiz tugadi, lekin "Ketdim" bosilmagan. Ketayotganda QR kodni skanerlab belgilang.');
        }
      }
    }
  };

  // ---------- Rahbar tuzatishlari ----------
  async function openDay(id, date) {
    const e = await employee(id);
    if (!isDate(date) || date > today()) fail('Sana noto\'g\'ri');
    if (!employed(e, date)) fail('Bu kunda xodim ishlamagan');
    if (await isClosed(monthOf(date))) fail('Bu oy yopilgan, o\'zgartirib bo\'lmaydi');
    return { e, c: await load([e.id], date, date) };
  }
  const needReason = (r) => String(r ?? '').trim().slice(0, 300) || fail('Sababini yozing');
  svc.setTimes = async (id, date, inHM, outHM, reason) => {
    const { e, c } = await openDay(id, date);
    if (!isHM(inHM) || (outHM && !isHM(outHM))) fail('Vaqtni to\'g\'ri kiriting');
    if (outHM && outHM <= inHM) fail('Ketgan vaqt kelgan vaqtdan keyin bo\'lsin');
    if (toMs(date, outHM || inHM) > now()) fail('Hali kelmagan vaqtni yozib bo\'lmaydi');
    const note = needReason(reason);
    const old = c.rows.get(`${e.id}|${date}`);
    const same = old?.in_at && localHM(old.in_at) === inHM;
    const late = date >= e.tracked_from && planned(c, e.id, date) ? lateMinutes(toMs(date, c.termAt(e.id, date).work_start), toMs(date, inHM)) : 0;
    const v = same ? old : { in_at: toMs(date, inHM), late_min: late, fine: fineFor(late, (await svc.settings()).tiers), needs_check: 0, cancelled: 0 };
    const out = !outHM ? null : old?.out_at && localHM(old.out_at) === outHM ? old.out_at : toMs(date, outHM);
    await all(`INSERT INTO days (employee_id,date,in_at,out_at,late_min,fine,needs_check,cancelled,note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (employee_id,date) DO UPDATE SET in_at=excluded.in_at, out_at=excluded.out_at, late_min=excluded.late_min,
      fine=excluded.fine, needs_check=excluded.needs_check, cancelled=excluded.cancelled, note=excluded.note, absent=0`,
      e.id, date, v.in_at, out, v.late_min, v.fine, v.needs_check, v.cancelled, note);
    const d = await dayOf(e, date);
    await tellEmployee(e, `✏️ Rahbar ${fmtDate(date)} kunini tuzatdi: ${inHM} – ${outHM || '…'}. Jarima: ${fmtSum(d.fine)} so'm.\nSabab: ${note}`);
  };
  svc.markAbsent = async (id, date, reason) => {
    const { e, c } = await openDay(id, date);
    if (!planned(c, e.id, date)) fail('Bu dam olish kuni');
    if (now() < toMs(date, c.termAt(e.id, date).work_end)) fail('Ish kuni hali tugamagan');
    const note = needReason(reason);
    await all(`INSERT INTO days (employee_id,date,absent,fine,note) VALUES ($1,$2,1,$3,$4) ON CONFLICT (employee_id,date) DO UPDATE SET
      in_at=NULL, out_at=NULL, late_min=0, absent=1, fine=excluded.fine, needs_check=0, cancelled=0, note=excluded.note`,
      e.id, date, (await svc.settings()).absentFine, note);
    await tellEmployee(e, `✏️ Rahbar ${fmtDate(date)} kunini "kelmagan" deb belgiladi. Jarima: ${fmtSum((await dayOf(e, date)).fine)} so'm.\nSabab: ${note}`);
  };
  /** apply=true: jarima kuchda; false: bekor. "Tekshirilsin" holatini ham shu hal qiladi. */
  svc.setFine = async (id, date, apply, reason) => {
    const { e, c } = await openDay(id, date);
    if (!c.rows.has(`${e.id}|${date}`)) fail('Bu kunda yozuv yo\'q');
    const note = needReason(reason);
    await all('UPDATE days SET cancelled=$1, needs_check=0, note=$2 WHERE employee_id=$3 AND date=$4', apply ? 0 : 1, note, e.id, date);
    await tellEmployee(e, apply
      ? `✏️ ${fmtDate(date)} uchun jarima: ${fmtSum((await dayOf(e, date)).fine)} so'm.\nSabab: ${note}`
      : `✅ ${fmtDate(date)} kungi jarima bekor qilindi.\nSabab: ${note}`);
  };

  // ---------- Oy hisobi ----------
  const isClosed = async (m) => !!(await get('SELECT 1 FROM closures WHERE month=$1', m));
  svc.isClosed = isClosed;
  function summary(c, e, month) {
    const days = monthDays(month).map((d) => evaluate(c, e, d));
    const n = (f) => days.filter(f).length;
    return {
      days, late: n((d) => d.lateMin > 0), lateMin: days.reduce((s, d) => s + d.lateMin, 0),
      excused: n((d) => d.kind === 'excused'), unexcused: n((d) => d.kind === 'unexcused'),
      early: n((d) => d.earlyMin > 0), noOut: n((d) => d.noOut), checks: n((d) => d.check),
      worked: n((d) => d.kind === 'worked'), fines: days.reduce((s, d) => s + d.fine, 0),
    };
  }
  svc.monthOf = async (e, month) => {
    const days = monthDays(month);
    return summary(await load([e.id], days[0], days.at(-1)), e, month);
  };
  svc.report = async (month) => {
    if (!isMonth(month)) fail('Oy noto\'g\'ri');
    const closed = await get('SELECT * FROM closures WHERE month=$1', month);
    if (closed) return { month, closed: true, rows: JSON.parse(closed.data) };
    const days = monthDays(month);
    const { capPct } = await svc.settings();
    const list = await all('SELECT * FROM employees WHERE start_date<=$1 AND (end_date IS NULL OR end_date>=$2) ORDER BY name', days.at(-1), days[0]);
    const c = list.length ? await load(list.map((e) => e.id), days[0], days.at(-1)) : null;
    const rows = list.map((e) => {
      const { days: ds, ...m } = summary(c, e, month);
      const salary = c.termAt(e.id, days.at(-1)).salary;
      const work = ds.filter((d) => d.work);
      const notEmployed = work.filter((d) => d.kind === 'notemployed').length;
      const pay = payroll({ salary, planned: work.length, notEmployed, absent: m.excused + m.unexcused, fines: m.fines, capPct });
      return { id: e.id, name: e.name, salary, planned: work.length, notEmployed, ...m, ...pay };
    });
    return { month, closed: false, rows };
  };
  svc.closeMonth = async (month) => {
    if (!isMonth(month) || month >= monthOf(today())) fail('Oy hali tugamagan');
    if (await isClosed(month)) fail('Bu oy allaqachon yopilgan');
    if ((await svc.settings()).capPct == null) fail('Avval Sozlamalarda jarima chegarasini (foiz) kiriting');
    await svc.finalize();
    const { rows } = await svc.report(month);
    const bad = rows.filter((r) => r.checks);
    if (bad.length) fail(`Avval "tekshirilsin" kunlarni hal qiling: ${bad.map((r) => r.name).join(', ')}`);
    if (await get("SELECT 1 FROM requests WHERE status='pending' AND from_date<=$1 AND to_date>=$2", `${month}-31`, `${month}-01`)) fail('Avval bu oydagi javobsiz so\'rovlarga javob bering');
    await all('INSERT INTO closures VALUES ($1,$2,$3) ON CONFLICT (month) DO NOTHING', month, JSON.stringify(rows), now());
  };
  return svc;
}
