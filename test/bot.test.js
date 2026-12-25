import test from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers.js';
import { createService } from '../src/service.js';
import { createBot, parseRange } from '../src/bot.js';
import { makeToken } from '../src/token.js';
import { toMs } from '../src/time.js';

async function setup(hm = '09:12') {
  const clock = { t: toMs('2026-12-01', '07:00') };
  const svc = createService(await testDb(), () => clock.t);
  await svc.saveFines({ tier1: 10000, tier2: 30000, tier3: 50000, tier4: 80000, absent_fine: 100000, cap_pct: 30 });
  await svc.saveManagerPhone('901112233');
  await svc.addEmployee({ name: 'Xodim A', phone: '901234567', salary: 4600000, start_date: '2026-01-01', work_start: '09:00', work_end: '18:00', work_days: ['1', '2', '3', '4', '5'] });
  await svc.heartbeat();
  while (clock.t < toMs('2026-12-01', hm)) { clock.t += 60_000; await svc.heartbeat(); }
  const sent = [];
  const bot = createBot('1:x', svc, { botInfo: { id: 1, is_bot: true, first_name: 'b', username: 'b' } });
  bot.api.config.use(async (_p, method, payload) => { sent.push({ method, ...payload }); return { ok: true, result: true }; });
  let n = 1;
  const user = (id) => ({ id, is_bot: false, first_name: 'u' });
  const deliver = async (u) => { try { await bot.handleUpdate({ update_id: n++, ...u }); } catch (e) { await bot.errorHandler(e); } return sent.at(-1)?.text; };
  const msg = (id, extra) => deliver({ message: { message_id: n, date: Math.floor(clock.t / 1000), chat: { id, type: 'private', first_name: 'u' }, from: user(id), ...extra } });
  const text = (id, t) => msg(id, { text: t, ...(t.startsWith('/') && { entities: [{ type: 'bot_command', offset: 0, length: t.split(' ')[0].length }] }) });
  const contact = (id, phone, owner = id) => msg(id, { contact: { phone_number: phone, first_name: 'u', user_id: owner } });
  const press = (id, data) => deliver({ callback_query: { id: 'q', from: user(id), chat_instance: 'c', data, message: { message_id: 1, date: 1, chat: { id, type: 'private', first_name: 'u' }, text: 'x' } } });
  return { clock, svc, sent, text, contact, press, scan: async (id) => text(id, `/start ${makeToken(await svc.qrSecret(), clock.t)}`) };
}

test('ulanish va kelish: birinchi skanerdan jarimagacha', async () => {
  const x = await setup();
  assert.match(await x.scan(7), /telefon raqamingizni/);
  assert.match(await x.contact(7, '998901234567', 8), /o'zingizning/);
  assert.equal(await x.svc.byTg(7), undefined);
  assert.match(await x.contact(7, '998901234567'), /tasdiqlang/);
  const r = await x.press(7, 'punch:in');
  assert.match(r, /09:12 da keldingiz[\s\S]*12 daqiqa[\s\S]*30 000 so'm[\s\S]*1-marta/);
  assert.match(await x.press(7, 'punch:in'), /qayta skanerlang/);
  assert.match(await x.text(7, '📊 Bu oyim'), /1 marta[\s\S]*30 000/);
});

test('eskirgan kod, kechikib bosish, skanersiz bosish', async () => {
  const x = await setup();
  await x.contact(7, '901234567');
  const old = makeToken(await x.svc.qrSecret(), x.clock.t);
  x.clock.t += 95_000;
  assert.match(await x.text(7, `/start ${old}`), /eskirgan/);
  assert.match(await x.press(7, 'punch:in'), /qayta skanerlang/);
  await x.scan(7);
  x.clock.t += 121_000;
  assert.match(await x.press(7, 'punch:in'), /qayta skanerlang/);
});

test('ro\'yxatda yo\'q odam', async () => {
  const x = await setup();
  assert.match(await x.contact(50, '998990000000'), /ro'yxatda yo'q/);
  assert.match(await x.text(50, '📊 Bu oyim'), /telefon raqamingizni/);
});

test('so\'rov: xodim yuboradi, faqat rahbar tasdiqlaydi', async () => {
  const x = await setup();
  await x.contact(7, '901234567');
  await x.contact(1, '901112233');
  await x.press(7, 'abs:0');
  assert.match(x.sent.at(-1).text, /boshlangan/);
  await x.press(7, 'abs:other');
  assert.match(await x.text(7, 'ertaga'), /tushunmadim/);
  assert.match(await x.text(7, '02.12-03.12'), /Sababini/);
  assert.match(await x.text(7, 'Shifokorga boraman'), /yuborildi/);
  const out = (await x.svc.outbox()).find((o) => o.chat_id === 1);
  assert.match(out.text, /Shifokorga/);
  await x.press(7, 'req:a:1');
  assert.equal(await x.svc.pendingCount(), 1);
  assert.match(await x.press(1, 'req:a:1'), /Tasdiqlandi/);
  assert.match((await x.svc.outbox()).at(-1).text, /tasdiqlandi/);
  assert.match(await x.press(1, 'req:r:1'), /allaqachon/);
});

test('sana o\'qish', async () => {
  assert.deepEqual(parseRange('25.12', '2026-12-23'), ['2026-12-25', '2026-12-25']);
  assert.deepEqual(parseRange('30.12 - 02.01', '2026-12-23'), ['2026-12-30', '2027-01-02']);
  assert.deepEqual(parseRange('20.12', '2026-12-23'), ['2026-12-20', '2026-12-20']);
  assert.equal(parseRange('31.02', '2026-12-23'), null);
});
