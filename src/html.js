class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(s);
const esc = (v) => v == null || v === false ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(esc).join('')
  : String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Ichiga qo'yilgan hamma qiymat avtomatik xavfsizlantiriladi. */
export const html = (parts, ...vals) => new Raw(parts.reduce((s, p, i) => s + p + (i < vals.length ? esc(vals[i]) : ''), ''));
