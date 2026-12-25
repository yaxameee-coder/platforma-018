// Sof hisob-kitob qoidalari: ma'lumotlar bazasi va soatga bog'liq emas.

/** Faqat to'liq daqiqalar: 09:00:59 -> 0, 09:01:00 -> 1 */
export const lateMinutes = (startMs, inMs) => Math.max(0, Math.floor((inMs - startMs) / 60_000));

/** tiers: [1-5, 6-15, 16-30, 31+] daqiqa uchun summalar */
export function fineFor(minutes, tiers) {
  if (minutes <= 0) return 0;
  if (minutes <= 5) return tiers[0];
  if (minutes <= 15) return tiers[1];
  if (minutes <= 30) return tiers[2];
  return tiers[3];
}

/** capPct null bo'lsa, chegara qo'yilmagan. */
export function payroll({ salary, planned, notEmployed, absent, fines, capPct }) {
  const part = (days) => (planned ? Math.round((salary * days) / planned) : 0);
  const notEmployedCut = part(notEmployed);
  const absentCut = part(notEmployed + absent) - notEmployedCut;
  const earned = salary - notEmployedCut - absentCut;
  const cap = capPct == null ? Infinity : Math.floor((salary * capPct) / 100);
  const withheld = Math.min(fines, cap, earned);
  return { daily: part(1), notEmployedCut, absentCut, fines, withheld, net: earned - withheld };
}
