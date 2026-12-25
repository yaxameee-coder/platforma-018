import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import { UserError } from './service.js';
import { checkToken } from './token.js';
import { addDays, addMonths, fmtDate, fmtMonth, fmtSum, isDate, localDate, localHM, monthOf } from './time.js';

const SCAN_LIFE = 2 * 60_000;
const BTN_MONTH = '📊 Bu oyim';
const BTN_ABSENT = '🗓 Kelolmayman';

export const toKeyboard = (rows) =>
  rows && { inline_keyboard: rows.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) };

/** "25.12", "25.12.2026" yoki "25.12-27.12" -> [boshlanish, tugash] */
export function parseRange(text, today) {
  const parts = text.trim().split(/\s*[-–—]\s*/);
  if (parts.length > 2) return null;
  const read = (s, min) => {
    const m = /^(\d{1,2})[./](\d{1,2})(?:[./](\d{4}))?$/.exec(s);
    if (!m) return null;
    const make = (y) => `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    let d = make(m[3] ?? min.slice(0, 4));
    if (!m[3] && d < min) { // yanvar dekabrda yozilsa, keyingi yil; yaqinda o'tgan sana esa o'tgan sanaligicha qoladi
      const next = make(Number(min.slice(0, 4)) + 1);
      if (isDate(next) && next <= addDays(min, 180)) d = next;
    }
    return isDate(d) ? d : null;
  };
  const from = read(parts[0], today);
  const to = parts[1] ? from && read(parts[1], from) : from;
  return from && to ? [from, to] : null;
}

export async function monthText(svc, e, month) {
  const m = await svc.monthOf(e, month);
  const { capPct } = await svc.settings();
  const lines = m.days.filter((d) => d.lateMin || ['unexcused', 'excused', 'check'].includes(d.kind)).map((d) => {
    const fine = d.check ? 'tekshirilmoqda' : d.row?.cancelled ? 'jarima bekor qilingan' : `${fmtSum(d.fine)} so'm`;
    if (d.lateMin) return `• ${fmtDate(d.date)} – ${d.lateMin} daqiqa kech: ${fine}`;
    if (d.kind === 'excused') return `• ${fmtDate(d.date)} – ruxsat bilan kelmagan`;
    return `• ${fmtDate(d.date)} – kelmagan: ${fine}`;
  });
  return [
    `📊 ${fmtMonth(month)}`, '',
    `Kechikish: ${m.late} marta (${m.lateMin} daqiqa)`,
    `Kelmagan: ${m.unexcused} kun, ruxsat bilan: ${m.excused} kun`,
    `Jarimalar jami: ${fmtSum(m.fines)} so'm`,
    ...(m.fines && capPct != null ? [`Oylikning ${capPct}% idan ko'pi ushlanmaydi.`] : []),
    ...(lines.length ? ['', ...lines] : ['', 'Kechikish va jarima yo\'q 👍']),
  ].join('\n');
}

export function createBot(token, svc, config) {
  const bot = new Bot(token, config);
  const scans = new Map(); // tgId -> skanerlangan payt (Telegram vaqti)
  const drafts = new Map(); // tgId -> { from, to } yoki {} (sana kutilmoqda)
  const menu = new Keyboard().text(BTN_MONTH).text(BTN_ABSENT).resized().persistent();
  const askPhone = (ctx) => ctx.reply('Assalomu alaykum! Sizni tanishim uchun pastdagi tugma orqali telefon raqamingizni yuboring.',
    { reply_markup: new Keyboard().requestContact('📱 Raqamimni yuborish').resized().oneTime() });
  const freshScan = (id) => scans.has(id) && svc.now() - scans.get(id) <= SCAN_LIFE;

  bot.catch(async ({ error, ctx }) => {
    if (error instanceof UserError) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
      await ctx.reply(`⚠️ ${error.message}`).catch(() => {});
    } else {
      console.error('Bot xatosi:', error?.message ?? error);
      await ctx.reply('Xatolik yuz berdi. Birozdan keyin qayta urinib ko\'ring.').catch(() => {});
    }
  });

  const pm = bot.chatType('private');

  async function offerPunch(ctx, e) {
    const at = scans.get(ctx.from.id);
    const action = await svc.nextAction(e, at);
    if (action === 'done') { scans.delete(ctx.from.id); return ctx.reply('Bugungi kelish va ketishingiz yozib bo\'lingan. Xato bo\'lsa, rahbarga ayting.'); }
    return action === 'in'
      ? ctx.reply(`Salom, ${e.name}! Soat ${localHM(at)}. Kelganingizni tasdiqlang:`, { reply_markup: new InlineKeyboard().text('✅ Keldim', 'punch:in') })
      : ctx.reply(`${e.name}, soat ${localHM(at)}. Ish vaqtingiz ${e.term.work_end} da tugaydi. Ketyapsizmi?`, { reply_markup: new InlineKeyboard().text('🚪 Ketdim', 'punch:out') });
  }

  pm.command('start', async (ctx) => {
    drafts.delete(ctx.from.id);
    const e = await svc.byTg(ctx.from.id);
    const at = ctx.msg.date * 1000;
    if (ctx.match) {
      if (!checkToken(await svc.qrSecret(), ctx.match, at) || svc.now() - at > SCAN_LIFE) {
        scans.delete(ctx.from.id);
        return ctx.reply('⌛ Bu QR kod eskirgan. Monitordagi yangi kodni qayta skanerlang.');
      }
      scans.set(ctx.from.id, at);
    }
    if (!e) {
      if (!ctx.match && (await svc.isManager(ctx.from.id))) return ctx.reply('Siz rahbar sifatida ulangansiz. So\'rovlar shu yerga keladi.');
      return askPhone(ctx);
    }
    if (ctx.match) return offerPunch(ctx, e);
    return ctx.reply(`Salom, ${e.name}! Kelganda va ketganda monitordagi QR kodni telefon kamerasi bilan skanerlang.`, { reply_markup: menu });
  });

  pm.on('message:contact', async (ctx) => {
    const c = ctx.msg.contact;
    if (c.user_id !== ctx.from.id) return ctx.reply('Faqat o\'zingizning raqamingiz qabul qilinadi. "📱 Raqamimni yuborish" tugmasini bosing.');
    const { manager, employee: e } = await svc.linkPhone(ctx.from.id, c.phone_number);
    if (manager) await ctx.reply('✅ Siz rahbar sifatida ulandingiz. So\'rovlar va ogohlantirishlar shu yerga keladi.', { reply_markup: e ? menu : { remove_keyboard: true } });
    if (e) {
      await ctx.reply(`✅ ${e.name}, siz ulandingiz! Kelganda va ketganda monitordagi QR kodni skanerlang.`, { reply_markup: menu });
      if (freshScan(ctx.from.id)) return offerPunch(ctx, e);
    } else if (!manager) await ctx.reply('Bu raqam ro\'yxatda yo\'q. Rahbarga murojaat qiling.');
  });

  pm.callbackQuery(/^req:([ar]):(\d+)$/, async (ctx) => {
    if (!(await svc.isManager(ctx.from.id))) return ctx.answerCallbackQuery('Bu tugma faqat rahbar uchun');
    const r = await svc.decide(ctx.match[2], ctx.match[1] === 'a' ? 'approved' : 'rejected');
    await ctx.answerCallbackQuery('Saqlandi');
    await ctx.editMessageText(`🗓 ${r.name}\nKun: ${svc.rangeText(r)}\nSabab: ${r.reason}\n\n${r.status === 'approved' ? '✅ Tasdiqlandi' : '❌ Rad etildi'}`);
  });

  // Quyidagilar faqat ulangan xodimlar uchun
  const staff = pm.filter(async (ctx) => !!(await svc.byTg(ctx.from.id)));

  staff.callbackQuery(/^punch:(in|out)$/, async (ctx) => {
    const id = ctx.from.id;
    await ctx.answerCallbackQuery();
    if (!freshScan(id)) return ctx.editMessageText('⌛ Vaqt o\'tib ketdi. QR kodni qayta skanerlang.');
    const at = scans.get(id);
    scans.delete(id);
    const e = await svc.byTg(id);
    const r = ctx.match[1] === 'in' ? await svc.checkIn(e, at) : await svc.checkOut(e, at);
    if (ctx.match[1] === 'out') return ctx.editMessageText(`🚪 ${localHM(at)} da ketdingiz.${r.earlyMin ? ` Ish tugashiga ${r.earlyMin} daqiqa bor edi.` : ' Yaxshi dam oling!'}`);
    let text = `✅ ${localHM(at)} da keldingiz.`;
    if (r.lateMin) {
      text += `\n${r.lateMin} daqiqa kechikdingiz.`;
      text += r.check ? '\nPlatforma shu paytda o\'chiq bo\'lgan, jarimani rahbar tekshiradi.' : r.approved ? '\nRuxsatingiz bor, jarima yo\'q.' : `\nJarima: ${fmtSum(r.fine)} so'm`;
      text += `\nBu oy ${r.count}-marta.`;
    } else if (r.work) text += ' Vaqtida keldingiz, rahmat!';
    return ctx.editMessageText(text);
  });

  staff.hears(BTN_MONTH, async (ctx) => {
    drafts.delete(ctx.from.id);
    return ctx.reply(await monthText(svc, await svc.byTg(ctx.from.id), monthOf(svc.today())), { reply_markup: new InlineKeyboard().text('◀️ O\'tgan oy', 'month:prev') });
  });
  staff.callbackQuery('month:prev', async (ctx) => {
    await ctx.answerCallbackQuery();
    return ctx.reply(await monthText(svc, await svc.byTg(ctx.from.id), addMonths(monthOf(svc.today()), -1)));
  });

  staff.hears(BTN_ABSENT, (ctx) => {
    drafts.delete(ctx.from.id);
    return ctx.reply('Qaysi kuni kelolmaysiz?', { reply_markup: new InlineKeyboard().text('Bugun', 'abs:0').text('Ertaga', 'abs:1').row().text('Boshqa kun(lar)', 'abs:other') });
  });
  const askReason = async (ctx, from, to) => {
    await svc.checkRange(await svc.byTg(ctx.from.id), from, to);
    drafts.set(ctx.from.id, { from, to });
    return ctx.reply(`Kun: ${svc.rangeText({ from_date: from, to_date: to })}\nSababini yozib yuboring:`);
  };
  staff.callbackQuery(/^abs:([01]|other)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.match[1] === 'other') {
      drafts.set(ctx.from.id, {});
      return ctx.reply('Sanani yozing. Masalan: 25.12 yoki 25.12-27.12');
    }
    const d = addDays(svc.today(), Number(ctx.match[1]));
    return askReason(ctx, d, d);
  });

  staff.on('message:text', async (ctx) => {
    const draft = drafts.get(ctx.from.id);
    if (!draft) return ctx.reply('Pastdagi tugmalardan foydalaning.', { reply_markup: menu });
    if (!draft.from) {
      const range = parseRange(ctx.msg.text, localDate(svc.now()));
      if (!range) return ctx.reply('Sanani tushunmadim. Masalan: 25.12 yoki 25.12-27.12');
      return askReason(ctx, ...range);
    }
    await svc.createRequest(await svc.byTg(ctx.from.id), draft.from, draft.to, ctx.msg.text);
    drafts.delete(ctx.from.id);
    return ctx.reply('📨 So\'rovingiz rahbarga yuborildi. Javobini shu yerda olasiz.', { reply_markup: menu });
  });

  pm.on('callback_query', (ctx) => ctx.answerCallbackQuery('Avval raqamingizni yuboring: /start'));
  pm.on('message', async (ctx) => ((await svc.byTg(ctx.from.id)) ? ctx.reply('Pastdagi tugmalardan foydalaning.', { reply_markup: menu })
    : (await svc.isManager(ctx.from.id)) ? ctx.reply('Siz rahbar sifatida ulangansiz. So\'rovlar shu yerga keladi.') : askPhone(ctx)));
  return bot;
}
