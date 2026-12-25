// Supabase (Postgres) bilan ishlash. Qolgan kod faqat query() va tx() ni biladi.
import pg from 'pg';

// Vaqt (millisekund) va summalar BIGINT: matn emas, son bo'lib kelsin.
pg.types.setTypeParser(20, Number);

export const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)',
  `CREATE TABLE IF NOT EXISTS employees (
    id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL,
    start_date TEXT NOT NULL, end_date TEXT, tracked_from TEXT NOT NULL,
    tg_id BIGINT, active INTEGER NOT NULL DEFAULT 1)`,
  'CREATE UNIQUE INDEX IF NOT EXISTS emp_phone ON employees(phone) WHERE active = 1',
  'CREATE UNIQUE INDEX IF NOT EXISTS emp_tg ON employees(tg_id) WHERE active = 1 AND tg_id IS NOT NULL',
  // Oylik va ish vaqti qaysi sanadan amal qilishi bilan saqlanadi
  `CREATE TABLE IF NOT EXISTS terms (
    employee_id INTEGER NOT NULL REFERENCES employees(id), from_date TEXT NOT NULL,
    salary BIGINT NOT NULL, work_start TEXT NOT NULL, work_end TEXT NOT NULL, work_days TEXT NOT NULL,
    PRIMARY KEY (employee_id, from_date))`,
  `CREATE TABLE IF NOT EXISTS days (
    employee_id INTEGER NOT NULL REFERENCES employees(id), date TEXT NOT NULL,
    in_at BIGINT, out_at BIGINT, late_min INTEGER NOT NULL DEFAULT 0, fine BIGINT NOT NULL DEFAULT 0,
    absent INTEGER NOT NULL DEFAULT 0, needs_check INTEGER NOT NULL DEFAULT 0,
    cancelled INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', reminded INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (employee_id, date))`,
  `CREATE TABLE IF NOT EXISTS requests (
    id SERIAL PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id),
    from_date TEXT NOT NULL, to_date TEXT NOT NULL, reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_at BIGINT NOT NULL, decided_at BIGINT)`,
  'CREATE TABLE IF NOT EXISTS holidays (date TEXT PRIMARY KEY, name TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS outages (from_ms BIGINT NOT NULL, to_ms BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS closures (month TEXT PRIMARY KEY, data TEXT NOT NULL, closed_at BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS outbox (id SERIAL PRIMARY KEY, chat_id BIGINT NOT NULL, text TEXT NOT NULL, buttons TEXT)',
  // MUHIM: Supabase jadvallarni internetga API orqali ochadi. RLS yoqilsa va ruxsat qoidasi
  // yozilmasa, tashqaridan hech kim o'qiy olmaydi. Dasturning o'zi jadval egasi, unga ta'sir qilmaydi.
  ...['settings', 'employees', 'terms', 'days', 'requests', 'holidays', 'outages', 'closures', 'sessions', 'outbox']
    .map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`),
];

export async function createSchema(db) {
  for (const sql of SCHEMA) await db.query(sql);
}

export function openDb(url) {
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    // Ulanish shifrlanadi; Supabase o'z sertifikatidan foydalangani uchun zanjir tekshirilmaydi.
    ssl: local ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 30_000,
  });
  pool.on('error', (e) => console.error('Baza ulanishi uzildi:', e.message));
  const on = (client) => async (sql, params = []) => (await client.query(sql, params)).rows;
  return {
    query: on(pool),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(on(client));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    end: () => pool.end(),
  };
}
