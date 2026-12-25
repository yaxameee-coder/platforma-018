import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSchema, openDb } from './db.js';
import { createService } from './service.js';
import { createBot } from './bot.js';
import { createWeb } from './web.js';
import { createSender } from './jobs.js';

// Kompyuterda sinash uchun .env; Render'da kalitlar "Environment" bo'limidan keladi.
const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const env = (k) => (process.env[k] || '').trim();
const PORT = Number(env('PORT') || 3000);
const TOKEN = env('BOT_TOKEN');
const DATABASE_URL = env('DATABASE_URL');
const ADMIN_PASSWORD = env('ADMIN_PASSWORD');

function stop(message) { console.error(message); process.exit(1); }
if (!DATABASE_URL) stop('DATABASE_URL kiritilmagan (Supabase ulanish manzili).');
if (!TOKEN) stop('BOT_TOKEN kiritilmagan (BotFather bergan kalit).');

// Server soati noto'g'ri bo'lsa, Telegram serveri vaqti bilan tuzatiladi.
let offset = 0;
const now = () => Date.now() + offset;
const db = openDb(DATABASE_URL);
const svc = createService(db, now);
try {
  await createSchema(db);
  if (ADMIN_PASSWORD) { if (await svc.applyAdminPassword(ADMIN_PASSWORD)) console.log('Rahbar paroli o\'rnatildi.'); }
  else if (!(await svc.hasPassword())) stop('ADMIN_PASSWORD kiritilmagan (kamida 8 belgi).');
} catch (e) {
  stop(`Ishga tushmadi: ${e.message}\nDATABASE_URL va ADMIN_PASSWORD ni tekshiring.`);
}

const state = { username: null, online: false, problem: 'Bot ulanmoqda…' };
const server = createWeb(svc, state).listen(PORT, '0.0.0.0', (err) => {
  if (err) stop(err.message);
  console.log(`Platforma tayyor (port ${PORT}).`);
});
server.requestTimeout = 30_000;

const bot = createBot(TOKEN, svc);
const flush = createSender(svc, (id, text, o) => bot.api.sendMessage(id, text, o));
let running = false;
let stopping = false;
async function runBot() {
  while (!stopping) {
    try {
      await bot.start({
        allowed_updates: ['message', 'callback_query'],
        onStart: (me) => { state.username = me.username; state.problem = null; state.online = running = true; console.log(`Bot ulandi: @${me.username}`); void tick(); },
      });
    } catch (e) {
      state.problem = e.error_code === 401 || e.error_code === 404 ? 'Bot kaliti noto\'g\'ri. BOT_TOKEN ni tekshiring.'
        : e.error_code === 409 ? 'Bot boshqa joyda ham ishlab turibdi (masalan, kompyuteringizda). O\'sha nusxani yoping.' : 'Telegram bilan aloqa yo\'q. Qayta urinilmoqda…';
      console.error(state.problem);
    }
    state.online = running = false;
    if (!stopping) await new Promise((r) => setTimeout(r, 15_000));
  }
}

async function probe() {
  try {
    const r = await fetch('https://api.telegram.org/', { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const date = Date.parse(r.headers.get('date') ?? '');
    if (date) { const diff = date + 500 - Date.now(); offset = Math.abs(diff) > 3000 ? diff : 0; }
    return true;
  } catch { return false; }
}
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    state.online = (await probe()) && running;
    if (state.online) await svc.heartbeat();
    await svc.finalize();
    if (state.online) await flush();
  } catch (e) { console.error('Ichki ish xatosi:', e.message); } finally { ticking = false; }
}
svc.onQueue = () => setImmediate(() => { if (state.online) flush().catch((e) => console.error(e.message)); });

// Render yangi versiyani qo'yganda eski nusxaga SIGTERM yuboradi: botni to'xtatib chiqamiz.
process.once('SIGTERM', async () => {
  stopping = true;
  setTimeout(() => process.exit(0), 8000).unref();
  await bot.stop().catch(() => {});
  server.close();
  await db.end().catch(() => {});
  process.exit(0);
});

await tick();
setInterval(tick, 60_000);
void runBot();
