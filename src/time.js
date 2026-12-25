// Toshkent vaqti: UTC+5, yozgi vaqt yo'q.
const OFFSET = 5 * 3600_000;
const iso = (ms) => new Date(ms + OFFSET).toISOString();

export const localDate = (ms) => iso(ms).slice(0, 10);
export const localHM = (ms) => iso(ms).slice(11, 16);
export const toMs = (date, hm) => Date.parse(`${date}T${hm}:00+05:00`);
export const addDays = (date, n) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
/** 1 = dushanba ... 7 = yakshanba */
export const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
export const monthOf = (date) => date.slice(0, 7);
export function monthDays(month) {
  const days = [];
  for (let d = `${month}-01`; monthOf(d) === month; d = addDays(d, 1)) days.push(d);
  return days;
}
export const addMonths = (month, n) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
export const isDate = (s) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && addDays(s, 0) === s;
export const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(s ?? '');
export const isHM = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s ?? '');

const MONTHS = ['yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun', 'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr'];
export const WEEKDAYS = ['Du', 'Se', 'Cho', 'Pa', 'Ju', 'Sha', 'Ya'];
export const fmtDate = (d) => `${d.slice(8)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
export const fmtMonth = (m) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
export const fmtSum = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
