// One-off copy of the old SQLite store (store.db) into PostgreSQL.
//
//   DATABASE_URL=postgres://... node server/migrate-sqlite-to-postgres.js [path/to/store.db] [--force]
//
// Defaults to DATA_DIR/store.db. Refuses to run if the Postgres tables already
// hold data, unless --force is given (which empties them first). Everything is
// copied in one transaction: if anything fails, Postgres is left unchanged.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { pool, DATA_DIR } from './db.js';

const args = process.argv.slice(2);
const force = args.includes('--force');
const sqlitePath = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(DATA_DIR, 'store.db'));

// Parents before children (reviews reference products).
const TABLES = ['products', 'users', 'orders', 'coupons', 'reviews', 'newsletter', 'blog_posts', 'announcements', 'settings', 'abandoned_carts', 'leads', 'subscriptions'];
const TIMESTAMP_COLUMNS = new Set(['created_at', 'updated_at']);

// SQLite stored UTC as 'YYYY-MM-DD HH:MM:SS'; make it explicit for Postgres.
function toTimestamp(value) {
  if (value == null || value === '') return new Date().toISOString();
  const s = String(value);
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
}

async function main() {
  if (!fs.existsSync(sqlitePath)) throw new Error(`SQLite file not found: ${sqlitePath}`);
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  const sqliteTables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));

  const client = await pool.connect();
  try {
    const counts = await client.query(`SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(', ')}`);
    const nonEmpty = Object.entries(counts.rows[0]).filter(([, n]) => n > 0);
    if (nonEmpty.length && !force) {
      console.error(`PostgreSQL already has data (${nonEmpty.map(([t, n]) => `${t}: ${n}`).join(', ')}).`);
      console.error('Nothing was changed. Re-run with --force to empty these tables and copy again.');
      process.exitCode = 1;
      return;
    }

    await client.query('BEGIN');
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

    await client.query('COMMIT');
    console.log(`Copied ${sqlitePath} into PostgreSQL:`);
    for (const line of report) console.log(`  ${line}`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    sqlite.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed, PostgreSQL was not changed:', err.message);
  process.exit(1);
});
