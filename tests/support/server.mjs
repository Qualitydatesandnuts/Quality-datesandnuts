// Starts the real API (server/index.js) against the test database, plus the
// fake Razorpay. Used by the Vitest global setup and the Playwright config.
// server/.env is deliberately NOT loaded, so live keys can never be used here.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startMockRazorpay } from './mock-razorpay.mjs';
import { ACCOUNTS, BASE, MOCK_RAZORPAY_PORT, TEST_DATABASE_URL, TEST_ENV } from './config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA_DIR = path.join(ROOT, 'tests', '.tmp-data');

const hashPassword = (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
};

async function ensureTestAccounts() {
  if (!/qdn_test/.test(TEST_DATABASE_URL)) throw new Error('Refusing to run tests against a non-test database');
  const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    // Tables may not exist yet on a brand-new test DB; the API creates them on start
    await db.query('SELECT 1 FROM users LIMIT 1');
    for (const a of Object.values(ACCOUNTS)) {
      await db.query(
        `INSERT INTO users (name, email, phone, password_hash, role) VALUES ($1, $2, '', $3, $4)
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role`,
        [a.name, a.email, hashPassword(a.password), a.role]
      );
    }
  } finally {
    await db.end();
  }
}

async function waitForHealth(timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('API did not become healthy in time');
}

export async function startTestStack({ quiet = true } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const mock = await startMockRazorpay(MOCK_RAZORPAY_PORT);
  const logs = [];
  const api = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, ...TEST_ENV, DATA_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = path.join(DATA_DIR, 'api.log');
  fs.writeFileSync(logFile, '');
  const keep = (d) => { logs.push(String(d)); fs.appendFileSync(logFile, d); if (!quiet) process.stdout.write(d); };
  api.stdout.on('data', keep);
  api.stderr.on('data', keep);
  try {
    await waitForHealth();
    await ensureTestAccounts();
  } catch (err) {
    api.kill();
    mock.close();
    throw new Error(`${err.message}\n--- API output ---\n${logs.join('')}`);
  }
  return {
    logs,
    async stop() {
      api.kill();
      await new Promise((r) => mock.close(r));
    },
  };
}
