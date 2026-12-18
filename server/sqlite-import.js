// Copies the old SQLite store (store.db) into PostgreSQL.
// Used automatically on startup when Postgres is still empty, and by
// `npm run migrate:sqlite` (server/migrate-sqlite-to-postgres.js).
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { pool, DATA_DIR } from './db.js';

// Parents before children (reviews reference products).
const TABLES = ['products', 'users', 'orders', 'coupons', 'reviews', 'newsletter', 'blog_posts', 'announcements', 'settings', 'abandoned_carts', 'leads', 'subscriptions'];
const TIMESTAMP_COLUMNS = new Set(['created_at', 'updated_at']);

export const DEFAULT_SQLITE_PATH = path.join(DATA_DIR, 'store.db');

// SQLite stored UTC as 'YYYY-MM-DD HH:MM:SS'; make it explicit for Postgres.
function toTimestamp(value) {
  if (value == null || value === '') return new Date().toISOString();
  const s = String(value);
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
}

async function tableCounts(client) {
  const { rows } = await client.query(`SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(', ')}`);
  return rows[0];
}

// Returns { status: 'copied' | 'not-empty', report?, counts? }. Throws on failure
// (the transaction is rolled back, so Postgres is left unchanged).
export async function importSqlite({ sqlitePath = DEFAULT_SQLITE_PATH, force = false } = {}) {
  if (!fs.existsSync(sqlitePath)) throw new Error(`SQLite file not found: ${sqlitePath}`);
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  const sqliteTables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Only one server instance may import at a time.
    await client.query('SELECT pg_advisory_xact_lock(724001)');

    const counts = await tableCounts(client);
    const nonEmpty = Object.entries(counts).filter(([, n]) => n > 0);
    if (nonEmpty.length && !force) {
      await client.query('ROLLBACK');
      return { status: 'not-empty', counts: Object.fromEntries(nonEmpty) };
    }
    if (force) await client.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);

    const report = [];
    for (const table of TABLES) {
      if (!sqliteTables.has(table)) { report.push(`${table}: not in SQLite, skipped`); continue; }
      const pgColumns = new Set((await client.query(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table],
      )).rows.map((r) => r.column_name));

      let rows = sqlite.prepare(`SELECT * FROM ${table}`).all();
      let skipped = 0;
      if (table === 'reviews') {
        // SQLite did not enforce the foreign key; Postgres does.
        const productIds = new Set(sqlite.prepare('SELECT id FROM products').all().map((r) => r.id));
        const kept = rows.filter((r) => productIds.has(r.product_id));
        skipped = rows.length - kept.length;
        rows = kept;
      }

      for (const row of rows) {
        const columns = Object.keys(row).filter((c) => pgColumns.has(c));
        const values = columns.map((c) => (TIMESTAMP_COLUMNS.has(c) ? toTimestamp(row[c]) : row[c]));
        await client.query(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
          values,
        );
      }

      // Continue numbering after the copied ids.
      if (pgColumns.has('id')) {
        await client.query(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), GREATEST((SELECT MAX(id) FROM ${table}), 1), (SELECT MAX(id) IS NOT NULL FROM ${table}))`);
      }
      report.push(`${table}: ${rows.length} rows${skipped ? ` (${skipped} reviews of deleted products skipped)` : ''}`);
    }

    await client.query(
      "INSERT INTO settings (key, value) VALUES ('sqlite_imported_at', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [new Date().toISOString()],
    );
    await client.query('COMMIT');
    return { status: 'copied', report };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    sqlite.close();
  }
}

// Startup hook: if Postgres is empty and the old store.db is still on the
// volume, copy it over before the server accepts requests.
export async function importSqliteOnFirstStart() {
  if (process.env.SKIP_SQLITE_IMPORT === '1' || !fs.existsSync(DEFAULT_SQLITE_PATH)) return;
  const result = await importSqlite();
  if (result.status === 'copied') {
    console.log(`Copied ${DEFAULT_SQLITE_PATH} into PostgreSQL:`);
    for (const line of result.report) console.log(`  ${line}`);
  }
}
