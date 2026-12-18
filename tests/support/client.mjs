// Small HTTP helpers shared by the API tests.
import crypto from 'node:crypto';
import pg from 'pg';
import { ACCOUNTS, BASE, MOCK_RAZORPAY, TEST_DATABASE_URL, TEST_ENV, TEST_PHONE } from './config.mjs';

export async function api(path, { method = 'GET', body, token, headers = {}, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, data, headers: res.headers };
}

const tokens = {};
export async function login(who) {
  if (tokens[who]) return tokens[who];
  const { email, password } = ACCOUNTS[who];
  const r = await api('/api/auth/login', { method: 'POST', body: { email, password } });
  if (r.status !== 200) throw new Error(`login ${who} failed: ${r.status} ${JSON.stringify(r.data)}`);
  tokens[who] = r.data.token;
  return tokens[who];
}

let pool;
export function db() {
  pool ??= new pg.Pool({ connectionString: TEST_DATABASE_URL });
  return pool;
}
export async function closeDb() {
  if (pool) await pool.end();
  pool = undefined;
}

export async function firstProduct(where = 'stock > 20 AND variants = \'[]\'') {
  return (await db().query(`SELECT * FROM products WHERE ${where} ORDER BY id LIMIT 1`)).rows[0];
}

export const customer = (over = {}) => ({
  name: 'E2E Tester', phone: TEST_PHONE, email: 'buyer@qdn.test',
  address: '12 Test Lane', city: 'Kochi', state: 'Kerala', pincode: '682001', ...over,
});

export async function placeOrder({ items, token, ...rest } = {}) {
  const p = items ? null : await firstProduct();
  return api('/api/orders', {
    method: 'POST', token,
    body: { customer: customer(), items: items ?? [{ id: p.id, quantity: 1 }], paymentMethod: 'online', ...rest },
  });
}

// Register a payment on the fake Razorpay and produce the signature the
// checkout widget would hand back to the browser.
export async function mockPayment({ orderId, amount, status = 'captured', id = `pay_mock_${crypto.randomUUID().slice(0, 8)}` }) {
  await fetch(`${MOCK_RAZORPAY}/__mock/payments`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, order_id: orderId, amount, status }),
  });
  const signature = crypto.createHmac('sha256', TEST_ENV.RAZORPAY_KEY_SECRET).update(`${orderId}|${id}`).digest('hex');
  return { paymentId: id, signature };
}

export async function mockFail(flags) {
  await fetch(`${MOCK_RAZORPAY}/__mock/fail`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(flags) });
}

export function signWebhook(body) {
  const raw = JSON.stringify(body);
  return { raw, signature: crypto.createHmac('sha256', TEST_ENV.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex') };
}
