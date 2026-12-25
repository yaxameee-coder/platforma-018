import test from 'node:test';
import assert from 'node:assert/strict';
import { GrammyError } from 'grammy';
import { testDb } from './helpers.js';
import { createService } from '../src/service.js';
import { createWeb } from '../src/web.js';
import { createSender } from '../src/jobs.js';
import { toMs } from '../src/time.js';

async function site(t) {
  const clock = { t: toMs('2026-12-01', '08:00') };
  const db = await testDb();
  const svc = createService(db, () => clock.t);
  await svc.heartbeat();
  const srv = createWeb(svc, { username: 'davomat_bot', online: true, problem: null }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  t.after(() => { srv.close(); srv.closeAllConnections(); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  let jar = '';
  const call = async (path, body, headers = {}) => {
    const r = await fetch(base + path, { redirect: 'manual', method: body ? 'POST' : 'GET', headers: { cookie: jar, ...headers }, body: body && new URLSearchParams(body) });
    const c = r.headers.get('set-cookie'); if (c) jar = c.split(';')[0];
    return { status: r.status, to: r.headers.get('location') ?? '', text: await r.text() };
  };
  return { svc, call, clock, db };
}
const A = [['name', '<b>Ali</b>'], ['phone', '901234567'], ['salary', '4 600 000'], ['start_date', '2026-01-01'], ['work_start', '09:00'], ['work_end', '18:00'], ...['1', '2', '3', '4', '5'].map((d) => ['work_days', d])];

test('kirish himoyasi va asosiy yo\'l', async (t) => {
  const { svc, call, clock } = await site(t);
  assert.equal((await call('/oylik')).to, '/kirish');
  assert.equal((await call('/xodimlar', A, { origin: 'null' })).status, 403);
  assert.match((await call('/kirish')).text, /ADMIN_PASSWORD/);
  assert.equal(await svc.applyAdminPassword('sinov-parol'), true);
  assert.equal(await svc.applyAdminPassword('sinov-parol'), false);
  assert.equal((await call('/kirish', { password: 'sinov-parol' })).to, '/');
  assert.equal((await call('/xodimlar', A, { origin: 'http://yomon.example' })).status, 403);
  assert.match((await call('/xodimlar', A)).to, /ok=1/);
  assert.match((await call('/xodimlar', A)).to, /xato=/);
  await call('/sozlamalar/jarima', { tier1: 1000, tier2: 2000, tier3: 3000, tier4: 4000, absent_fine: 5000, cap_pct: 20 });
  while (clock.t < toMs('2026-12-01', '09:10')) { clock.t += 60_000; await svc.heartbeat(); }
  await svc.checkIn(await svc.employee(1), clock.t);
  const home = (await call('/')).text;
  assert.match(home, /10 daqiqa kechikdi/);
  assert.ok(!home.includes('<b>Ali</b>'));
  for (const p of ['/statistika', '/oylik', '/xodimlar', '/xodimlar/1', '/xodim/1?kun=2026-12-01', '/sorovlar', '/sozlamalar']) assert.equal((await call(p)).status, 200, p);
  assert.match((await call('/xodim/1/tuzat', { amal: 'jarima', kun: '2026-12-01', qaror: 'bekor', sabab: 'uzrli' })).to, /ok=1/);
  assert.equal((await svc.day(1, '2026-12-01')).fine, 0);
  assert.match((await call('/oylik.csv')).text, /"4600000"/);
  assert.equal((await call('/xodim/99')).status, 400);
});

test('monitor rejimi platformadan chiqaradi, havola bekor bo\'ladi', async (t) => {
  const { svc, call } = await site(t);
  await svc.setPassword('sinov-parol');
  await call('/kirish', { password: 'sinov-parol' });
  const { to } = await call('/monitor', {});
  assert.match(to, /^\/ekran\//);
  assert.match((await call(`${to}/qr.json`)).text, /<svg/);
  assert.equal((await call('/')).to, '/kirish');
  await svc.resetScreenKey();
  assert.equal((await call(to)).status, 404);
});

test('parolni ketma-ket topishga urinish to\'xtatiladi', async (t) => {
  const { svc, call } = await site(t);
  await svc.setPassword('sinov-parol');
  for (let i = 0; i < 5; i++) assert.equal((await call('/kirish', { password: 'x' })).status, 401);
  assert.equal((await call('/kirish', { password: 'sinov-parol' })).status, 429);
});

test('xabarlar: internet yo\'q bo\'lsa qoladi, bloklangan bo\'lsa o\'tkaziladi', async (t) => {
  const { svc, db } = await site(t);
  const add = (id) => db.query('INSERT INTO outbox (chat_id,text) VALUES ($1,$2)', [id, 'x']);
  await add(1); await add(2);
  await createSender(svc, async () => { throw new Error('tarmoq'); })();
  assert.equal((await svc.outbox()).length, 2);
  const got = [];
  await createSender(svc, async (id) => { if (id === 1) throw new GrammyError('x', { ok: false, error_code: 403, description: 'blocked' }, 'sendMessage', {}); got.push(id); })();
  assert.deepEqual([got, (await svc.outbox()).length], [[2], 0]);
});

test('UptimeRobot manzili parolsiz; bazada jadvallar tashqaridan yopiq', async (t) => {
  const { call, db } = await site(t);
  assert.deepEqual([(await call('/salom')).status, (await call('/salom')).text], [200, 'ishlayapti']);
  const open = await db.query("SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND NOT relrowsecurity");
  assert.deepEqual(open, []);
});

test('brauzer formalari o\'z manzilini yuborishi uchun Referrer-Policy same-origin', async (t) => {
  const { svc } = await site(t);
  const srv = createWeb(svc, {}).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  t.after(() => { srv.close(); srv.closeAllConnections(); });
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/kirish`, { redirect: 'manual' });
  assert.equal(r.headers.get('referrer-policy'), 'same-origin');
});
