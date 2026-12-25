import test from 'node:test';
import assert from 'node:assert/strict';
import { lateMinutes, fineFor, payroll } from '../src/rules.js';
import { makeToken, checkToken } from '../src/token.js';
import { toMs, localDate, localHM, monthDays, weekday, isDate, fmtSum } from '../src/time.js';

test('kechikish faqat to\'liq daqiqada', () => {
  const s = toMs('2026-12-01', '09:00');
  assert.equal(lateMinutes(s, s - 60_000), 0);
  assert.equal(lateMinutes(s, s + 59_999), 0);
  assert.equal(lateMinutes(s, s + 60_000), 1);
});
test('jarima bosqichlari chegaralari', () => {
  const t = [1, 2, 3, 4];
  assert.deepEqual([0, 1, 5, 6, 15, 16, 30, 31, 300].map((m) => fineFor(m, t)), [0, 1, 1, 2, 2, 3, 3, 4, 4]);
});
test('hujjatdagi misol: 4 160 000', () => {
  const r = payroll({ salary: 4_400_000, planned: 22, notEmployed: 0, absent: 1, fines: 40_000, capPct: 30 });
  assert.deepEqual([r.daily, r.absentCut, r.withheld, r.net], [200_000, 200_000, 40_000, 4_160_000]);
});
test('chegara faqat jarimaga, natija manfiy bo\'lmaydi', () => {
  assert.equal(payroll({ salary: 1000, planned: 10, notEmployed: 0, absent: 2, fines: 900, capPct: 20 }).net, 600);
  assert.equal(payroll({ salary: 1000, planned: 10, notEmployed: 0, absent: 10, fines: 900, capPct: 20 }).net, 0);
  assert.equal(payroll({ salary: 1000, planned: 0, notEmployed: 0, absent: 0, fines: 0, capPct: null }).net, 1000);
});
test('QR kodi 60 soniya ishlaydi va soxtalashtirilmaydi', () => {
  const t0 = 1_800_000_000_000;
  const tok = makeToken('s', t0);
  assert.ok(checkToken('s', tok, t0) && checkToken('s', tok, t0 + 60_000));
  assert.ok(!checkToken('s', tok, t0 + 61_000));
  assert.ok(!checkToken('boshqa', tok, t0));
  assert.ok(!checkToken('s', 'xato', t0));
  assert.ok(tok.length <= 64);
});
test('vaqt yordamchilari', () => {
  const ms = Date.parse('2026-12-31T20:30:00Z');
  assert.equal(localDate(ms), '2027-01-01');
  assert.equal(localHM(ms), '01:30');
  assert.equal(monthDays('2028-02').length, 29);
  assert.equal(weekday('2026-12-23'), 3);
  assert.ok(!isDate('2026-02-30'));
  assert.equal(fmtSum(4160000), '4 160 000');
});
