import { createHmac, timingSafeEqual } from 'node:crypto';

const STEP = 30_000;
const LIFE = 60_000;
const sign = (secret, slot) => createHmac('sha256', secret).update(`qr:${slot}`).digest('base64url').slice(0, 20);

export function makeToken(secret, now) {
  const slot = Math.floor(now / STEP).toString(36);
  return `${slot}_${sign(secret, slot)}`;
}

/** Telegram vaqti soniyagacha yaxlitlanadi, shuning uchun 2 soniya zaxira bor. */
export function checkToken(secret, token, at) {
  const m = /^([0-9a-z]{1,10})_([\w-]{20})$/.exec(token ?? '');
  if (!m) return false;
  if (!timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(secret, m[1])))) return false;
  const issued = parseInt(m[1], 36) * STEP;
  return at >= issued - 2000 && at <= issued + LIFE;
}
