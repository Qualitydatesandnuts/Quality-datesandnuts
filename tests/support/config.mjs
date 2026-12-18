// Shared settings for the automated test suite. Everything here is local-only:
// a throwaway copy of the database (qdn_test), test secrets and test accounts.
import fs from 'node:fs';

export const API_PORT = 4100;
export const MOCK_RAZORPAY_PORT = 4199;
export const BASE = `http://localhost:${API_PORT}`;
export const MOCK_RAZORPAY = `http://localhost:${MOCK_RAZORPAY_PORT}`;

// The test database is `qdn_test` on the same server as your local DATABASE_URL
// (read from server/.env), unless TEST_DATABASE_URL is set.
function testDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  let base = process.env.DATABASE_URL;
  try {
    const env = fs.readFileSync(new URL('../../server/.env', import.meta.url), 'utf8');
    base = /^DATABASE_URL=(.+)$/m.exec(env)?.[1]?.trim().replace(/^["']|["']$/g, '') || base;
  } catch { /* no server/.env */ }
  const url = new URL(base || 'postgres://postgres@localhost:5432/qdn');
  url.pathname = '/qdn_test';
  return url.toString();
}
export const TEST_DATABASE_URL = testDatabaseUrl();

export const TEST_ENV = {
  PORT: String(API_PORT),
  DATABASE_URL: TEST_DATABASE_URL,
  JWT_SECRET: 'test-jwt-secret',
  RAZORPAY_KEY_ID: 'rzp_test_mockkey',
  RAZORPAY_KEY_SECRET: 'test-razorpay-secret',
  RAZORPAY_WEBHOOK_SECRET: 'test-webhook-secret',
  RAZORPAY_API_BASE: MOCK_RAZORPAY,
  SKIP_SQLITE_IMPORT: '1',
  SMTP_HOST: '',
  WHATSAPP_TOKEN: '',
  CALLMEBOT_APIKEY: '',
};

// Test accounts created in qdn_test by the global setup
export const ACCOUNTS = {
  admin: { name: 'Test Admin', email: 'test-admin@qdn.test', password: 'TestAdmin#2026', role: 'admin' },
  staff: { name: 'Test Staff', email: 'test-staff@qdn.test', password: 'TestStaff#2026', role: 'staff' },
  customer: { name: 'Test Customer', email: 'test-customer@qdn.test', password: 'TestCustomer#2026', role: 'customer' },
};

export const TEST_PHONE = '9000000001';
