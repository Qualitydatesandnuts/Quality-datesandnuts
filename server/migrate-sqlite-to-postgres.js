// Manual copy of the old SQLite store (store.db) into PostgreSQL.
//
//   DATABASE_URL=postgres://... node server/migrate-sqlite-to-postgres.js [path/to/store.db] [--force]
//
// The server already does this by itself on first start when Postgres is
// empty; use this to copy from another file, or with --force to empty
// Postgres and copy again. Runs in one transaction: on failure nothing changes.
import path from 'node:path';
import { pool } from './db.js';
import { importSqlite, DEFAULT_SQLITE_PATH } from './sqlite-import.js';

const args = process.argv.slice(2);
const force = args.includes('--force');
const sqlitePath = path.resolve(args.find((a) => !a.startsWith('--')) || DEFAULT_SQLITE_PATH);

try {
  const result = await importSqlite({ sqlitePath, force });
  if (result.status === 'not-empty') {
    console.error(`PostgreSQL already has data (${Object.entries(result.counts).map(([t, n]) => `${t}: ${n}`).join(', ')}).`);
    console.error('Nothing was changed. Re-run with --force to empty these tables and copy again.');
    process.exitCode = 1;
  } else {
    console.log(`Copied ${sqlitePath} into PostgreSQL:`);
    for (const line of result.report) console.log(`  ${line}`);
  }
} catch (err) {
  console.error('Migration failed, PostgreSQL was not changed:', err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
