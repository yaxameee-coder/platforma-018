import test from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers.js';
import { createService } from '../src/service.js';
import { toMs } from '../src/time.js';

const MIN = 60_000;
export async function setup(at = '2026-12-01', hm = '07:00') {
  const clock = { t: toMs(at, hm) };
  const svc = createService(await testDb(), () => clock.t);
  const go = async (d, h) => { // vaqtni platforma yoniq holda suradi
    const to = toMs(d, h);
    await svc.heartbeat();
    while (clock.t < to) { clock.t = Math.min(to, clock.t + 2 * MIN); await svc.heartbeat(); if (clock.t % (30 * MIN) === 0) await svc.finalize(); }
    await svc.finalize();
  };
  await svc.heartbeat();
  await svc.saveFines({ tier1: '10 000', tier2: '30000', tier3: '50000', tier4: '80000', absent_fine: '100000', cap_pct: '30' });
  await svc.saveManagerPhone('901112233');
  await svc.linkPhone(1, '+998901112233');
  const add = (o = {}) => svc.addEmployee({ name: 'Xodim A', phone: '90 123 45 67', salary: '4 600 000', start_date: '2026-01-01',
    work_start: '09:00', work_end: '18:00', work_days: ['1', '2', '3', '4', '5'], ...o });
  return { clock, svc, go, add };
}
const texts = async (svc) => (await svc.outbox()).map((o) => o.text).join('\n');

test('kechikish: jarima, soni, keyin summa o\'zgarsa eski jarima qoladi', async () => {
  const { svc, go, add } = await setup();
  const id = await add();
  await svc.linkPhone(7, '998901234567');
  await go('2026-12-01', '09:12');
  let r = await svc.checkIn(await svc.byTg(7), svc.now());
  assert.deepEqual([r.lateMin, r.fine, r.count], [12, 30000, 1]);
  await assert.rejects(async () => svc.checkIn(await svc.byTg(7), svc.now()), /allaqachon/);
  await svc.saveFines({ tier1: 1, tier2: 1, tier3: 1, tier4: 1, absent_fine: 1, cap_pct: 30 });
  assert.equal((await svc.day(id, '2026-12-01')).fine, 30000);
  await go('2026-12-01', '17:00');
  assert.equal((await svc.checkOut(await svc.byTg(7), svc.now())).earlyMin, 60);
  assert.match(await texts(svc), /ish tugashiga 60 daqiqa/);
});

test('kelmagan kun: jarima; kech tasdiqlansa jarima ketadi; oylik hisobi', async () => {
  const { svc, go, add } = await setup();
  const id = await add();
  const e = () => svc.employee(id);
  const req = await svc.createRequest(await e(), '2026-12-02', '2026-12-02', 'Shifokor');
  await go('2026-12-02', '18:30');
  assert.equal((await svc.day(id, '2026-12-01')).kind, 'unexcused');
  assert.equal((await svc.report('2026-12')).rows[0].fines, 200000);
  await svc.decide(req, 'approved');
  assert.equal((await svc.day(id, '2026-12-02')).kind, 'excused');
  const r = (await svc.report('2026-12')).rows[0]; // dekabrda 23 ish kuni, kunlik 200 000
  assert.deepEqual([r.planned, r.daily, r.absentCut, r.withheld, r.net], [23, 200000, 400000, 100000, 4100000]);
  await assert.rejects(() => svc.decide(req, 'rejected'), /allaqachon/);
});

test('so\'rov cheklovlari', async () => {
  const { svc, go, add } = await setup();
  const e = await svc.employee(await add());
  await assert.rejects(() => svc.createRequest(e, '2026-11-30', '2026-11-30', 'x'), /O'tib/);
  await assert.rejects(() => svc.createRequest(e, '2026-12-05', '2026-12-06', 'x'), /ish kuni yo'q/);
  await svc.createRequest(e, '2026-12-01', '2026-12-03', 'x');
  await assert.rejects(() => svc.createRequest(e, '2026-12-03', '2026-12-04', 'x'), /allaqachon/);
  await go('2026-12-01', '09:00');
  await assert.rejects(() => svc.checkRange(e, '2026-12-01', '2026-12-01'), /boshlangan/);
});

test('ruxsat olgan xodim kelsa: ishlangan, jarimasiz', async () => {
  const { svc, go, add } = await setup();
  const e = await svc.employee(await add());
  await svc.decide(await svc.createRequest(e, '2026-12-01', '2026-12-01', 'x'), 'approved');
  await go('2026-12-01', '11:00');
  const r = await svc.checkIn(e, svc.now());
  assert.deepEqual([r.kind, r.fine], ['worked', 0]);
});

test('kun o\'rtasida qo\'shilgan xodimga o\'tgan kunlar uchun jarima yo\'q', async () => {
  const { svc, go, add } = await setup('2026-12-16', '14:00');
  const id = await add();
  await go('2026-12-16', '19:00');
  const r = (await svc.report('2026-12')).rows[0];
  assert.deepEqual([r.unexcused, r.fines, r.net], [0, 0, 4600000]);
  await go('2026-12-17', '18:30');
  assert.equal((await svc.day(id, '2026-12-17')).kind, 'unexcused');
});

test('oy o\'rtasida ishga kirgan: faqat ishlagan qismi', async () => {
  const { svc, add } = await setup();
  await add({ start_date: '2026-12-16' }); // 23 kundan 11 tasi oldin
  const r = (await svc.report('2026-12')).rows[0];
  assert.deepEqual([r.notEmployed, r.net], [11, 2400000]);
});

test('platforma o\'chiq bo\'lsa: kelmaslik ham, kechikish ham tekshiriladi', async () => {
  const { svc, clock, go, add } = await setup();
  const a = await add();
  const b = await add({ name: 'Xodim B', phone: '901234568' });
  clock.t = toMs('2026-12-01', '09:20'); // 07:00 dan beri signal yo'q
  const r = await svc.checkIn(await svc.employee(a), svc.now());
  assert.deepEqual([r.check, r.fine], [true, 0]);
  await go('2026-12-01', '18:30');
  assert.equal((await svc.day(b, '2026-12-01')).kind, 'check');
  assert.equal((await svc.report('2026-12')).rows[1].absentCut, 0);
  await svc.setFine(a, '2026-12-01', true, 'haqiqatan kechikdi');
  assert.equal((await svc.day(a, '2026-12-01')).fine, 50000);
  await svc.setTimes(b, '2026-12-01', '08:55', '18:00', 'kelgan edi');
  assert.deepEqual([(await svc.day(b, '2026-12-01')).kind, (await svc.day(b, '2026-12-01')).fine], ['worked', 0]);
});

test('rahbar tuzatishi: ketish vaqtini yozish bekor qilingan jarimani qaytarmaydi', async () => {
  const { svc, go, add } = await setup();
  const id = await add();
  await go('2026-12-01', '09:40');
  await svc.checkIn(await svc.employee(id), svc.now());
  await svc.setFine(id, '2026-12-01', false, 'uzrli');
  await go('2026-12-01', '19:00');
  assert.ok((await svc.day(id, '2026-12-01')).noOut);
  await svc.setTimes(id, '2026-12-01', '09:40', '18:05', 'unutgan');
  const d = await svc.day(id, '2026-12-01');
  assert.deepEqual([d.fine, d.noOut, d.lateMin], [0, false, 40]);
  await assert.rejects(() => svc.setTimes(id, '2026-12-01', '09:00', '', ''), /Sabab/);
});

test('bayram, dam olish kuni va jadval o\'zgarishi o\'tgan kunga ta\'sir qilmaydi', async () => {
  const { svc, go, add } = await setup();
  const id = await add();
  await svc.addHoliday('2026-12-02', 'Bayram');
  await go('2026-12-05', '12:00'); // shanba
  assert.equal((await svc.day(id, '2026-12-02')).kind, 'off');
  const r = await svc.checkIn(await svc.employee(id), svc.now());
  assert.deepEqual([r.lateMin, r.fine], [0, 0]);
  const before = (await svc.day(id, '2026-12-04')).kind;
  await svc.updateEmployee(id, { name: 'Xodim A', phone: '901234567', salary: 5000000, work_start: '10:00', work_end: '19:00', work_days: '6', from_date: '2026-12-05' });
  assert.equal((await svc.day(id, '2026-12-04')).kind, before);
  assert.equal((await svc.day(id, '2026-12-04')).start, '09:00');
  assert.equal((await svc.report('2026-12')).rows[0].salary, 5000000);
});

test('eslatma bir marta yuboriladi', async () => {
  const { svc, go, add } = await setup();
  await add(); await svc.linkPhone(7, '901234567');
  await go('2026-12-01', '08:50'); await svc.checkIn(await svc.byTg(7), svc.now());
  await go('2026-12-01', '19:00');
  assert.equal((await svc.outbox()).filter((o) => /Ketdim/.test(o.text)).length, 1);
});

test('oyni yopish: raqamlar muzlaydi', async () => {
  const { svc, go, add } = await setup('2026-12-30', '07:00');
  const id = await add();
  await assert.rejects(() => svc.closeMonth('2026-12'), /tugamagan/);
  await go('2027-01-01', '10:00');
  await svc.closeMonth('2026-12');
  const net = (await svc.report('2026-12')).rows[0].net;
  await svc.saveFines({ tier1: 0, tier2: 0, tier3: 0, tier4: 0, absent_fine: 0, cap_pct: 0 });
  assert.equal((await svc.report('2026-12')).rows[0].net, net);
  assert.equal(net, 4600000 - 400000 - 200000);
  await assert.rejects(() => svc.setFine(id, '2026-12-31', false, 'x'), /yopilgan/);
});

test('telefon, takror raqam, arxiv', async () => {
  const { svc, add } = await setup();
  const id = await add();
  await assert.rejects(() => add(), /boshqa xodimga/);
  assert.deepEqual(await svc.linkPhone(9, '+998 99 999 99 99'), { manager: false, employee: undefined });
  await svc.linkPhone(7, '901234567');
  await svc.archive(id, '2026-12-01');
  assert.equal(await svc.byTg(7), undefined);
  assert.equal((await svc.report('2026-12')).rows.length, 1);
  assert.ok(await add());
});
