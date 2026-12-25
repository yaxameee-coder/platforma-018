import express from 'express';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import { html, raw } from './html.js';
import { UserError } from './service.js';
import { makeToken } from './token.js';
import { WEEKDAYS, addMonths, fmtDate, fmtMonth, fmtSum, isDate, isMonth, localHM, monthOf, weekday } from './time.js';

const hm = (ms) => (ms ? localHM(ms) : '—');
const NAV = [['/', 'Bugun'], ['/statistika', 'Statistika'], ['/oylik', 'Oylik'], ['/xodimlar', 'Xodimlar'], ['/sorovlar', "So'rovlar"], ['/sozlamalar', 'Sozlamalar']];

const shell = (title, body) => html`<!doctype html><html lang="uz"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Davomat</title><link rel="stylesheet" href="/style.css"><body>${body}</body></html>`.toString();

export function dayStatus(d) {
  if (d.check) return ['warn', 'Tekshirilsin'];
  switch (d.kind) {
    case 'worked': {
      const extra = [d.earlyMin && `${d.earlyMin} daqiqa erta ketdi`, d.noOut && 'ketishi belgilanmagan'].filter(Boolean).join(', ');
      if (d.lateMin) return ['bad', `${d.lateMin} daqiqa kechikdi${extra && `, ${extra}`}`];
      if (extra) return ['warn', extra[0].toUpperCase() + extra.slice(1)];
      return ['good', d.row.out_at ? 'Ishladi' : 'Ishda'];
    }
    case 'excused': return ['info', 'Ruxsat bilan yo\'q'];
    case 'unexcused': return ['bad', 'Kelmagan'];
    case 'waiting': return ['warn', 'Hali kelmadi'];
    case 'off': return ['mute', 'Dam olish kuni'];
    case 'future': return ['mute', 'Kutilmoqda'];
    default: return ['mute', '—'];
  }
}
const badge = (d) => { const [c, t] = dayStatus(d); return html`<span class="badge ${c}">${t}</span>`; };

export function createWeb(svc, bot) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render HTTPS ni o'zi qabul qiladi
  // UptimeRobot shu manzilni tekshirib turadi (parolsiz, ma'lumot bermaydi)
  app.get('/salom', (_req, res) => res.type('text').send('ishlayapti'));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    // Diqqat: 'no-referrer' bo'lsa, brauzer o'z formalarimizda ham Origin: null yuboradi.
    if (req.method === 'POST') {
      const o = req.headers.origin;
      let same = !o;
      try { same ||= new URL(o).host === req.headers.host; } catch { /* "null" manba: rad etiladi */ }
      if (!same) return res.status(403).send('Ruxsat yo\'q');
    }
    next();
  });
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(express.urlencoded({ extended: false, limit: '50kb' }));

  const cookie = (req) => /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
  const login = async (req, res) => res.cookie('sid', await svc.createSession(), { httpOnly: true, secure: req.secure, sameSite: 'strict', maxAge: 12 * 3600_000 });

  // ---------- Monitor uchun QR oynasi (parolsiz, maxfiy havola bilan) ----------
  const screen = async (req, res, next) => (req.params.key === (await svc.screenKey()) ? next() : res.status(404).send('Havola bekor qilingan'));
  app.get('/ekran/:key', screen, (req, res) => res.send(shell('QR kod', html`<main class="screen">
    <h1>Keldingizmi yoki ketyapsizmi?</h1><p>Telefon kamerasi bilan kodni skanerlang</p>
    <div id="qr" class="qr"></div><div id="clock" class="clock"></div>
    <script src="/ekran.js"></script></main>`)));
  app.get('/ekran/:key/qr.json', screen, async (_req, res) => {
    const time = localHM(svc.now());
    if (!bot.online || !bot.username) return res.json({ time, error: bot.problem ?? 'Internet bilan aloqa yo\'q. Belgilash vaqtincha ishlamaydi.' });
    const svg = await QRCode.toString(`https://t.me/${bot.username}?start=${makeToken(await svc.qrSecret(), svc.now())}`, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
    res.json({ time, svg });
  });

  // ---------- Kirish ----------
  const authPage = (msg) => shell('Kirish', html`<main class="auth"><form method="post" action="/kirish" class="card">
    <h1>Kirish</h1>${msg && html`<p class="flash bad">${msg}</p>`}
    <label>Parol<input type="password" name="password" required autofocus autocomplete="current-password"></label>
    <button>Kirish</button></form></main>`);
  const tries = new Map(); // IP -> { fails, until }: bir kishi hammani bloklab qo'ymasin
  app.get('/kirish', async (_req, res) => res.send(authPage((await svc.hasPassword()) ? null : "Parol o'rnatilmagan. Render'da ADMIN_PASSWORD ni kiriting.")));
  app.post('/kirish', async (req, res) => {
    if (tries.size > 10_000) tries.clear();
    const t = tries.get(req.ip) ?? { fails: 0, until: 0 };
    tries.set(req.ip, t);
    if (Date.now() < t.until) return res.status(429).send(authPage("Juda ko'p urinish. 1 daqiqadan keyin qayta urining."));
    // Tekshiruvdan oldin sanaladi: bir vaqtda yuborilgan urinishlar ham hisobga kiradi
    if (++t.fails >= 5) { t.fails = 0; t.until = Date.now() + 60_000; }
    if (!(await svc.checkPassword(req.body?.password))) return res.status(401).send(authPage("Parol noto'g'ri"));
    tries.delete(req.ip);
    await login(req, res); res.redirect('/');
  });
  app.use(async (req, res, next) => ((await svc.validSession(cookie(req))) ? next() : res.redirect('/kirish')));
  app.post('/chiqish', async (req, res) => { await svc.dropSession(cookie(req)); res.clearCookie('sid'); res.redirect('/kirish'); });
  app.post('/monitor', async (req, res) => { await svc.dropSession(cookie(req)); res.clearCookie('sid'); res.redirect(`/ekran/${await svc.screenKey()}`); });

  // ---------- Umumiy ko'rinish ----------
  const page = async (req, res, title, body) => {
    const pending = await svc.pendingCount();
    const at = NAV.map(([u]) => u).filter((u) => u !== '/' && req.path.startsWith(u))[0] ?? (req.path.startsWith('/xodim/') ? '/statistika' : '/');
    res.send(shell(title, html`<header><b class="logo">Davomat</b><nav>${NAV.map(([u, t]) => html`<a href="${u}" ${u === at && raw('aria-current="page"')}>${t}${u === '/sorovlar' && pending ? html` <i class="count">${pending}</i>` : ''}</a>`)}</nav>
      <form method="post" action="/chiqish"><button class="link">Chiqish</button></form></header>
      <main>${bot.problem && html`<p class="flash warn">${bot.problem}</p>`}
      ${req.query.xato && html`<p class="flash bad">${req.query.xato}</p>`}${req.query.ok && html`<p class="flash good">Saqlandi</p>`}
      <h1>${title}</h1>${body}</main>`));
  };
  /** Amalni bajaradi va sahifaga "Saqlandi" yoki xato matni bilan qaytadi. */
  const act = (path, back, fn) => app.post(path, async (req, res) => {
    const to = (r) => (typeof back === 'function' ? back(req, r) : back);
    const go = (url, q) => res.redirect(url + (url.includes('?') ? '&' : '?') + q);
    try { go(to(await fn(req.body ?? {}, req)), 'ok=1'); } catch (e) {
      if (!(e instanceof UserError)) throw e;
      go(to(), `xato=${encodeURIComponent(e.message)}`);
    }
  });
  const monthQ = (req) => {
    const cur = monthOf(svc.today());
    return isMonth(req.query.oy) && req.query.oy <= cur ? req.query.oy : cur;
  };
  const monthNav = (base, m) => html`<div class="months"><a href="${base}?oy=${addMonths(m, -1)}">← ${fmtMonth(addMonths(m, -1))}</a><b>${fmtMonth(m)}</b>
    ${m < monthOf(svc.today()) ? html`<a href="${base}?oy=${addMonths(m, 1)}">${fmtMonth(addMonths(m, 1))} →</a>` : ''}</div>`;

  // ---------- Bugun ----------
  app.get('/', async (req, res) => {
    const rows = await svc.today_();
    const n = (f) => rows.filter(({ day }) => f(day)).length;
    page(req, res, `Bugun, ${fmtDate(svc.today())}`, html`
      <div class="top"><div class="stats">
        <div><b>${n((d) => d.kind === 'worked')}</b>Keldi</div><div><b>${n((d) => d.lateMin > 0)}</b>Kechikdi</div>
        <div><b>${n((d) => ['waiting', 'unexcused', 'check'].includes(d.kind))}</b>Yo'q</div><div><b>${n((d) => d.kind === 'excused')}</b>Ruxsat bilan</div></div>
        <form method="post" action="/monitor"><button class="big">QR kodni ochish</button><small>Bu oynada platformadan chiqiladi, faqat QR kod qoladi.</small></form></div>
      ${rows.length ? html`<div class="table"><table><thead><tr><th>Ism<th>Ish vaqti<th>Keldi<th>Ketdi<th>Holati<th class="num">Jarima</thead><tbody>
      ${rows.map(({ employee: e, day: d }) => html`<tr><td><a href="/xodim/${e.id}">${e.name}</a><td>${d.work ? `${d.start}–${d.end}` : '—'}<td>${hm(d.row?.in_at)}<td>${hm(d.row?.out_at)}<td>${badge(d)}<td class="num">${d.fine ? fmtSum(d.fine) : '—'}`)}
      </tbody></table></div>` : html`<p class="empty">Hali xodim qo'shilmagan. <a href="/xodimlar">Birinchi xodimni qo'shing</a>.</p>`}`);
  });

  // ---------- Statistika ----------
  app.get('/statistika', async (req, res) => {
    const m = monthQ(req);
    const { rows } = await svc.report(m);
    page(req, res, 'Statistika', html`${monthNav('/statistika', m)}
      ${rows.length ? html`<div class="table"><table><thead><tr><th>Ism<th class="num">Ishladi<th class="num">Kechikdi<th class="num">Jami daqiqa<th class="num">Kelmadi<th class="num">Ruxsat bilan<th class="num">Erta ketdi<th class="num">Ketishi belgilanmagan<th class="num">Jarima</thead><tbody>
      ${rows.map((r) => html`<tr><td><a href="/xodim/${r.id}?oy=${m}">${r.name}</a>${r.checks ? html` <span class="badge warn">${r.checks} kun tekshirilsin</span>` : ''}<td class="num">${r.worked}<td class="num">${r.late}<td class="num">${r.lateMin}<td class="num">${r.unexcused}<td class="num">${r.excused}<td class="num">${r.early}<td class="num">${r.noOut}<td class="num">${fmtSum(r.fines)}`)}
      </tbody></table></div><p class="hint">Kunma-kun ko'rish va tuzatish uchun ism ustiga bosing.</p>` : html`<p class="empty">Bu oyda ma'lumot yo'q.</p>`}`);
  });

  app.get('/xodim/:id', async (req, res) => {
    const m = monthQ(req);
    const e = await svc.employee(req.params.id);
    const s = await svc.monthOf(e, m);
    const closed = await svc.isClosed(m);
    const open = isDate(req.query.kun) && !closed ? s.days.find((d) => d.date === req.query.kun && d.date <= svc.today()) : null;
    const f = (what) => html`<input type="hidden" name="amal" value="${what}"><input type="hidden" name="kun" value="${open.date}">`;
    const reason = html`<label>Sababi (xodimga ham boradi)<input name="sabab" required maxlength="300"></label>`;
    page(req, res, e.name, html`${monthNav(`/xodim/${e.id}`, m)}
      ${closed && html`<p class="flash">Bu oy yopilgan, o'zgartirib bo'lmaydi.</p>`}
      ${open && html`<section class="card" id="tuzat"><h2>${fmtDate(open.date)} ${badge(open)}</h2><div class="forms">
        <form method="post" action="/xodim/${e.id}/tuzat">${f('vaqt')}<h3>Vaqtni yozish</h3>
          <label>Keldi<input type="time" name="keldi" required value="${open.row?.in_at ? hm(open.row.in_at) : ''}"></label>
          <label>Ketdi<input type="time" name="ketdi" value="${open.row?.out_at ? hm(open.row.out_at) : ''}"></label>${reason}<button>Saqlash</button></form>
        ${open.row && (open.check || open.row.fine > 0) && html`<form method="post" action="/xodim/${e.id}/tuzat">${f('jarima')}<h3>Jarima: ${fmtSum(open.row.fine)} so'm${open.row.cancelled ? ' (bekor qilingan)' : ''}</h3>${reason}
          ${(open.check || !open.row.cancelled) && html`<button name="qaror" value="bekor">Jarimasiz</button>`}
          ${(open.check || !!open.row.cancelled) && html`<button name="qaror" value="kuchda" class="ghost">Jarima yozilsin</button>`}</form>`}
        ${open.work && !open.row?.absent && html`<form method="post" action="/xodim/${e.id}/tuzat">${f('kelmagan')}<h3>Aslida kelmagan</h3>${reason}<button class="ghost">Kelmagan deb belgilash</button></form>`}
      </div></section>`}
      <div class="table"><table><thead><tr><th>Kun<th>Keldi<th>Ketdi<th>Holati<th class="num">Jarima<th>Izoh<th></thead><tbody>
      ${s.days.filter((d) => d.date <= svc.today()).reverse().map((d) => html`<tr class="${!d.work && 'dim'}"><td>${fmtDate(d.date)} ${WEEKDAYS[weekday(d.date) - 1]}<td>${hm(d.row?.in_at)}<td>${hm(d.row?.out_at)}<td>${badge(d)}
        <td class="num">${d.row?.cancelled ? 'bekor' : d.fine ? fmtSum(d.fine) : '—'}<td>${d.row?.note}<td>${!closed && d.kind !== 'notemployed' && html`<a href="/xodim/${e.id}?oy=${m}&kun=${d.date}#tuzat">Tuzatish</a>`}`)}
      </tbody></table></div>`);
  });
  act('/xodim/:id/tuzat', (req) => `/xodim/${Number(req.params.id)}?oy=${isDate(req.body.kun) ? monthOf(req.body.kun) : ''}`, async (b, req) => {
    const id = Number(req.params.id);
    if (b.amal === 'vaqt') await svc.setTimes(id, b.kun, b.keldi, b.ketdi, b.sabab);
    else if (b.amal === 'kelmagan') await svc.markAbsent(id, b.kun, b.sabab);
    else if (b.amal === 'jarima') await svc.setFine(id, b.kun, b.qaror === 'kuchda', b.sabab);
    else throw new UserError('Noto\'g\'ri amal');
  });

  // ---------- Oylik ----------
  app.get('/oylik', async (req, res) => {
    const m = monthQ(req);
    const { rows, closed } = await svc.report(m);
    const { capPct } = await svc.settings();
    const ended = m < monthOf(svc.today());
    const total = rows.reduce((s, r) => s + r.net, 0);
    page(req, res, 'Oylik hisobi', html`${monthNav('/oylik', m)}
      <p class="flash ${closed ? 'good' : ''}">${closed ? 'Oy yopilgan. Raqamlar endi o\'zgarmaydi.' : ended ? 'Oy tugagan, lekin hali yopilmagan. Tekshirib, "Oyni yopish"ni bosing.' : 'Taxminiy hisob: oyning qolgan kunlari ishlangan deb olindi.'}</p>
      ${capPct == null && html`<p class="flash warn">Jarima chegarasi kiritilmagan, hozircha jarima to'liq ushlanmoqda. <a href="/sozlamalar">Sozlamalarda kiriting</a>.</p>`}
      ${rows.length ? html`<div class="table"><table><thead><tr><th>Ism<th class="num">Oylik<th class="num">Ish kuni<th class="num">Kunlik haq<th class="num">Kelmagan kun<th class="num">Kelmagani uchun<th class="num">Jarimalar<th class="num">Ushlanadi<th class="num">Qo'lga tegadi</thead><tbody>
      ${rows.map((r) => html`<tr><td><a href="/xodim/${r.id}?oy=${m}">${r.name}</a>${r.checks ? html` <span class="badge warn">${r.checks} kun tekshirilsin</span>` : ''}${r.notEmployed ? html`<small>${r.notEmployed} ish kuni ishlamagan davr: −${fmtSum(r.notEmployedCut)}</small>` : ''}<td class="num">${fmtSum(r.salary)}<td class="num">${r.planned}<td class="num">${fmtSum(r.daily)}<td class="num">${r.excused + r.unexcused}<td class="num">${r.absentCut ? `−${fmtSum(r.absentCut)}` : '0'}<td class="num">${fmtSum(r.fines)}<td class="num">${r.withheld ? `−${fmtSum(r.withheld)}` : '0'}${r.withheld < r.fines ? html`<small>chegara</small>` : ''}<td class="num"><b>${fmtSum(r.net)}</b>`)}
      </tbody><tfoot><tr><td colspan="8">Jami<td class="num"><b>${fmtSum(total)}</b></tfoot></table></div>
      <div class="row"><a class="button ghost" href="/oylik.csv?oy=${m}">Excel uchun yuklab olish</a>
      ${ended && !closed && html`<form method="post" action="/oylik/yopish" onsubmit="return confirm('Oy yopilgach, raqamlarni o\\'zgartirib bo\\'lmaydi. Yopilsinmi?')"><input type="hidden" name="oy" value="${m}"><button>Oyni yopish</button></form>`}</div>` : html`<p class="empty">Bu oyda xodim yo'q.</p>`}
      <p class="hint">Summalar so'mda. Soliq hisobga olinmagan.</p>`);
  });
  act('/oylik/yopish', (req) => `/oylik?oy=${isMonth(req.body.oy) ? req.body.oy : ''}`, (b) => svc.closeMonth(b.oy));
  app.get('/oylik.csv', async (req, res) => {
    const m = monthQ(req);
    const cell = (v) => { const s = String(v); return `"${(/^[=+\-@\t\r]/.test(s) && typeof v === 'string' ? `'${s}` : s).replace(/"/g, '""')}"`; };
    const lines = [['Ism', 'Oylik', 'Ish kuni', 'Kunlik haq', 'Kechikish soni', 'Kelmagan kun', 'Ruxsat bilan kelmagan', 'Ishlamagan davr uchun', 'Kelmagani uchun', 'Jarimalar', 'Ushlanadi', "Qo'lga tegadi"],
      ...(await svc.report(m)).rows.map((r) => [r.name, r.salary, r.planned, r.daily, r.late, r.unexcused, r.excused, r.notEmployedCut, r.absentCut, r.fines, r.withheld, r.net])];
    res.type('text/csv').set('Content-Disposition', `attachment; filename="oylik-${m}.csv"`).send(`\ufeffsep=;\r\n${lines.map((l) => l.map(cell).join(';')).join('\r\n')}`);
  });

  // ---------- Xodimlar ----------
  const empForm = (e, action) => {
    const t = e?.term ?? { work_start: '09:00', work_end: '18:00', work_days: '1,2,3,4,5,6', salary: '' };
    return html`<form method="post" action="${action}" class="grid">
      <label>Ism va familiya<input name="name" required maxlength="100" value="${e?.name}"></label>
      <label>Telefon raqami<input name="phone" required inputmode="tel" placeholder="+998 90 123 45 67" value="${e?.phone}"></label>
      <label>Oylik (so'm)<input name="salary" required inputmode="numeric" value="${t.salary && fmtSum(t.salary)}"></label>
      ${e ? html`<label>Yangi oylik va ish vaqti qaysi kundan<input type="date" name="from_date" required min="${svc.today()}" value="${svc.today()}"></label>`
        : html`<label>Ish boshlagan sana<input type="date" name="start_date" required value="${svc.today()}"></label>`}
      <label>Ish boshlanishi<input type="time" name="work_start" required value="${t.work_start}"></label>
      <label>Ish tugashi<input type="time" name="work_end" required value="${t.work_end}"></label>
      <fieldset><legend>Ish kunlari</legend>${WEEKDAYS.map((w, i) => html`<label class="chk"><input type="checkbox" name="work_days" value="${i + 1}" ${t.work_days.split(',').includes(String(i + 1)) && raw('checked')}>${w}</label>`)}</fieldset>
      <div><button>${e ? 'Saqlash' : 'Xodimni qo\'shish'}</button></div></form>`;
  };
  app.get('/xodimlar', async (req, res) => {
    const list = await svc.employees();
    const old = await svc.employees(0);
    page(req, res, 'Xodimlar', html`
      ${list.length ? html`<div class="table"><table><thead><tr><th>Ism<th>Telefon<th>Ish vaqti<th>Ish kunlari<th class="num">Oylik<th>Bot<th></thead><tbody>
      ${list.map((e) => html`<tr><td>${e.name}<td>${e.phone}<td>${e.term.work_start}–${e.term.work_end}<td>${e.term.work_days.split(',').map((d) => WEEKDAYS[d - 1]).join(', ')}<td class="num">${fmtSum(e.term.salary)}<td>${e.tg_id ? html`<span class="badge good">Ulangan</span>` : html`<span class="badge mute">Ulanmagan</span>`}<td><a href="/xodimlar/${e.id}">Tahrirlash</a>`)}
      </tbody></table></div>` : html`<p class="empty">Hali xodim yo'q. Pastdagi shaklni to'ldiring.</p>`}
      <section class="card"><h2>Yangi xodim</h2>${empForm(null, '/xodimlar')}
      <p class="hint">Qo'shilganidan keyin xodim ${bot.username ? html`<b>@${bot.username}</b> botiga` : 'botga'} kirib, telefon raqamini yuboradi.</p></section>
      ${old.length > 0 && html`<details><summary>Arxiv (${old.length})</summary><ul>${old.map((e) => html`<li>${e.name}, oxirgi ish kuni ${fmtDate(e.end_date)}`)}</ul></details>`}`);
  });
  act('/xodimlar', '/xodimlar', async (b) => { await svc.addEmployee(b); });
  app.get('/xodimlar/:id', async (req, res) => {
    const e = await svc.employee(req.params.id);
    if (!e.active) return res.redirect('/xodimlar');
    const next = await svc.nextTerm(e.id);
    page(req, res, e.name, html`${next && html`<p class="flash">${fmtDate(next.from_date)} dan: oylik ${fmtSum(next.salary)}, ish vaqti ${next.work_start}–${next.work_end}.</p>`}
      <section class="card">${empForm(e, `/xodimlar/${e.id}`)}<p class="hint">Oylik o'zgarsa, yangi summa o'sha oyning butun hisobiga qo'llanadi. Telefon raqami o'zgarsa, xodim botga qayta ulanadi.</p></section>
      <div class="row">${e.tg_id && html`<form method="post" action="/xodimlar/${e.id}/uzish"><button class="ghost">Botdan uzish</button></form>`}
      <form method="post" action="/xodimlar/${e.id}/arxiv" class="row" onsubmit="return confirm('Xodim arxivga o\\'tkazilsinmi?')"><label>Oxirgi ish kuni<input type="date" name="end_date" required max="${svc.today()}" value="${svc.today()}"></label><button class="ghost danger">Ishdan ketdi</button></form></div>`);
  });
  const empUrl = (req) => `/xodimlar/${Number(req.params.id)}`;
  act('/xodimlar/:id', empUrl, async (b, req) => { await svc.updateEmployee(req.params.id, b); });
  act('/xodimlar/:id/uzish', empUrl, async (_b, req) => { await svc.unlink(req.params.id); });
  act('/xodimlar/:id/arxiv', (req, r) => (r ? '/xodimlar' : empUrl(req)), async (b, req) => { await svc.archive(req.params.id, b.end_date); return true; });

  // ---------- So'rovlar ----------
  app.get('/sorovlar', async (req, res) => {
    const label = { pending: ['warn', 'Javob kutmoqda'], approved: ['good', 'Tasdiqlangan'], rejected: ['bad', 'Rad etilgan'] };
    const btn = (r, v, t, c) => html`<form method="post" action="/sorovlar/${r.id}"><button name="javob" value="${v}" class="${c}">${t}</button></form>`;
    const list = await svc.requests();
    page(req, res, "So'rovlar", list.length ? html`<div class="table"><table><thead><tr><th>Ism<th>Kun<th>Sababi<th>Holati<th></thead><tbody>
      ${list.map((r) => html`<tr><td>${r.name}<td>${svc.rangeText(r)}<td class="wrap">${r.reason}<td><span class="badge ${label[r.status][0]}">${label[r.status][1]}</span><td><div class="row">${r.status !== 'approved' && btn(r, 'approved', 'Tasdiqlash', '')}${r.status === 'pending' && btn(r, 'rejected', 'Rad etish', 'ghost')}</div>`)}
      </tbody></table></div>` : html`<p class="empty">Hali so'rov yo'q. Xodimlar ularni bot orqali yuboradi.</p>`);
  });
  act('/sorovlar/:id', '/sorovlar', async (b, req) => { await svc.decide(req.params.id, b.javob); });

  // ---------- Sozlamalar ----------
  app.get('/sozlamalar', async (req, res) => {
    const s = await svc.settings();
    const holidays = await svc.holidays();
    const screenKey = await svc.screenKey();
    const names = ['1–5 daqiqa', '6–15 daqiqa', '16–30 daqiqa', '31 daqiqa va ko\'p'];
    page(req, res, 'Sozlamalar', html`
      <section class="card"><h2>Jarimalar (so'm)</h2><form method="post" action="/sozlamalar/jarima" class="grid">
        ${names.map((t, i) => html`<label>Kechikish: ${t}<input name="tier${i + 1}" required inputmode="numeric" value="${fmtSum(s.tiers[i])}"></label>`)}
        <label>Ruxsatsiz kelmaganlik<input name="absent_fine" required inputmode="numeric" value="${fmtSum(s.absentFine)}"></label>
        <label>Chegara: oylikning ko'pi bilan necha foizi<input name="cap_pct" inputmode="decimal" placeholder="masalan, buxgalter aytgan foiz" value="${s.capPct}"></label>
        <div><button>Saqlash</button></div></form><p class="hint">O'zgarish faqat keyingi jarimalarga ta'sir qiladi. Chegara foizini buxgalter yoki yuristdan aniqlang.</p></section>
      <section class="card"><h2>Rahbarning Telegram'i ${s.managerLinked ? html`<span class="badge good">Ulangan</span>` : html`<span class="badge mute">Ulanmagan</span>`}</h2><form method="post" action="/sozlamalar/rahbar" class="grid">
        <label>Telefon raqamingiz<input name="phone" required inputmode="tel" placeholder="+998 90 123 45 67" value="${s.managerPhone}"></label><div><button>Saqlash</button></div></form>
        <p class="hint">Saqlagach, botga kirib raqamingizni yuboring. So'rovlar o'sha yerga keladi.</p></section>
      <section class="card"><h2>Bayram kunlari</h2><form method="post" action="/sozlamalar/bayram" class="grid"><label>Sana<input type="date" name="date" required></label><label>Nomi<input name="name" maxlength="100"></label><div><button>Qo'shish</button></div></form>
        <ul>${holidays.map((h) => html`<li>${fmtDate(h.date)} — ${h.name} ${h.date > svc.today() && html`<form method="post" action="/sozlamalar/bayram-ochir" class="inline"><button class="link" name="date" value="${h.date}">O'chirish</button></form>`}`)}</ul></section>
      <section class="card"><h2>Monitor havolasi</h2><p>QR kod boshqa kompyuterda tursa, shu havolani o'sha yerda oching. U faqat QR kodni ko'rsatadi.</p>
        <p><code>${req.protocol}://${req.headers.host}/ekran/${screenKey}</code></p><form method="post" action="/sozlamalar/havola"><button class="ghost">Eski havolani bekor qilib, yangisini olish</button></form></section>
      <section class="card"><h2>Parolni almashtirish</h2><form method="post" action="/sozlamalar/parol" class="grid"><label>Hozirgi parol<input type="password" name="old" required autocomplete="current-password"></label><label>Yangi parol<input type="password" name="password" required autocomplete="new-password"></label><div><button>Almashtirish</button></div></form></section>`);
  });
  act('/sozlamalar/jarima', '/sozlamalar', async (b) => { await svc.saveFines(b); });
  act('/sozlamalar/rahbar', '/sozlamalar', async (b) => { await svc.saveManagerPhone(b.phone); });
  act('/sozlamalar/bayram', '/sozlamalar', async (b) => { await svc.addHoliday(b.date, b.name); });
  act('/sozlamalar/bayram-ochir', '/sozlamalar', async (b) => { await svc.removeHoliday(b.date); });
  act('/sozlamalar/havola', '/sozlamalar', async () => { await svc.resetScreenKey(); });
  act('/sozlamalar/parol', '/sozlamalar', async (b) => { if (!(await svc.checkPassword(b.old))) throw new UserError('Hozirgi parol noto\'g\'ri'); await svc.setPassword(b.password); });

  app.use((_req, res) => res.status(404).send(shell('Topilmadi', html`<main class="auth"><p>Bunday sahifa yo'q. <a href="/">Bosh sahifa</a></p></main>`)));
  app.use((err, _req, res, _next) => {
    const user = err instanceof UserError;
    if (!user) console.error('Platforma xatosi:', err);
    res.status(user ? 400 : 500).send(shell('Xato', html`<main class="auth"><p>${user ? err.message : 'Xatolik yuz berdi.'} <a href="/">Bosh sahifa</a></p></main>`));
  });
  return app;
}
