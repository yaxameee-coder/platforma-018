import { GrammyError } from 'grammy';
import { toKeyboard } from './bot.js';

/** Navbatdagi xabarlarni yuboradi. Internet bo'lmasa, xabar navbatda qoladi. */
export function createSender(svc, send) {
  let busy = false;
  return async function flush() {
    if (busy) return;
    busy = true;
    try {
      for (let list = await svc.outbox(); list.length; list = await svc.outbox()) {
        for (const m of list) {
          try { await send(m.chat_id, m.text, m.buttons ? { reply_markup: toKeyboard(JSON.parse(m.buttons)) } : {}); } catch (e) {
            // 400/403: xodim botni bloklagan yoki chat yo'q; qayta urinish foydasiz
            if (!(e instanceof GrammyError && [400, 403].includes(e.error_code))) return;
            console.error('Xabar yetkazilmadi:', e.description);
          }
          await svc.outboxDone(m.id);
        }
      }
    } finally { busy = false; }
  };
}
