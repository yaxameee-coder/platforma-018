// Sinovlar uchun xotiradagi haqiqiy Postgres (Supabase o'rnida).
import { PGlite } from '@electric-sql/pglite';
import { createSchema } from '../src/db.js';

export async function testDb() {
  const pg = new PGlite();
  const on = (c) => async (sql, params = []) => (await c.query(sql, params)).rows;
  const db = { query: on(pg), tx: (fn) => pg.transaction((t) => fn(on(t))), end: () => pg.close() };
  await createSchema(db);
  return db;
}
