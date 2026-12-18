import crypto from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { api, closeDb, db, login } from '../support/client.mjs';

afterAll(async () => {
  await db().query("DELETE FROM users WHERE email LIKE 'reg-%@qdn.test'");
  await closeDb();
});

const forge = (secret, userId, expiry = Date.now() + 3600e3) => {
  const payload = `${userId}.${expiry}`;
  return `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('hex')}`;
};

describe('registration', () => {
  it('creates an account, lower-cases the email and returns a working token', async () => {
    const email = `reg-${Date.now()}@QDN.test`;
    const r = await api('/api/auth/register', { method: 'POST', body: { name: 'New User', email, password: 'secret123' } });
    expect(r.status).toBe(200);
    expect(r.data.user.email).toBe(email.toLowerCase());
    const me = await api('/api/auth/me', { token: r.data.token });
    expect(me.status).toBe(200);
    expect(me.data.user.role).toBe('customer');
    expect(me.data.user.referralCode).toMatch(/^QDNREF/);
  });

  it('never stores the plain password', async () => {
    const email = `reg-pw-${Date.now()}@qdn.test`;
    await api('/api/auth/register', { method: 'POST', body: { name: 'Pw', email, password: 'secret123' } });
    const row = (await db().query('SELECT password_hash FROM users WHERE email = $1', [email])).rows[0];
    expect(row.password_hash).not.toContain('secret123');
    expect(row.password_hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
  });

  it.each([
    [{ email: 'a@b.co', password: 'secret123' }, 'missing name'],
    [{ name: 'X', password: 'secret123' }, 'missing email'],
    [{ name: 'X', email: 'a@b.co' }, 'missing password'],
    [{ name: 'X', email: 'reg-short@qdn.test', password: '123' }, 'short password'],
    [{ name: 'X', email: 'not-an-email', password: 'secret123' }, 'invalid email'],
  ])('rejects %j (%s)', async (body) => {
    const r = await api('/api/auth/register', { method: 'POST', body });
    expect(r.status).toBe(400);
  });

  it('refuses a duplicate email (any case)', async () => {
    const email = `reg-dup-${Date.now()}@qdn.test`;
    await api('/api/auth/register', { method: 'POST', body: { name: 'A', email, password: 'secret123' } });
    const r = await api('/api/auth/register', { method: 'POST', body: { name: 'B', email: email.toUpperCase(), password: 'secret123' } });
    expect(r.status).toBe(409);
  });

  it('cannot self-register as admin', async () => {
    const email = `reg-role-${Date.now()}@qdn.test`;
    const r = await api('/api/auth/register', { method: 'POST', body: { name: 'Sneaky', email, password: 'secret123', role: 'admin' } });
    const me = await api('/api/auth/me', { token: r.data.token });
    expect(me.data.user.role).toBe('customer');
  });
});

describe('login & sessions', () => {
  it('logs in with correct credentials', async () => {
    expect(await login('customer')).toMatch(/^\d+\.\d+\.[0-9a-f]{64}$/);
  });

  it('wrong password and unknown email give the same 401', async () => {
    const a = await api('/api/auth/login', { method: 'POST', body: { email: 'test-customer@qdn.test', password: 'wrong' } });
    const b = await api('/api/auth/login', { method: 'POST', body: { email: 'nobody@qdn.test', password: 'wrong' } });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.data.error).toBe(b.data.error);
  });

  it('non-string password is a 401, not a server error', async () => {
    const r = await api('/api/auth/login', { method: 'POST', body: { email: 'test-customer@qdn.test', password: { $ne: '' } } });
    expect(r.status).toBe(401);
  });

  it('rejects missing, tampered, expired and default-secret tokens', async () => {
    const good = await login('customer');
    const [id, exp, sig] = good.split('.');
    const bad = [
      undefined,
      'garbage',
      `${id}.${exp}.${sig.replace(/.$/, sig.endsWith('0') ? '1' : '0')}`,
      forge('test-jwt-secret', id, Date.now() - 1000), // expired
      forge('qdn-dev-secret-change-in-production', id), // the old built-in default secret
    ];
    for (const token of bad) {
      expect((await api('/api/auth/me', { token })).status, String(token)).toBe(401);
    }
  });

  it('a token cannot be re-pointed at another user id', async () => {
    const good = await login('customer');
    const [, exp, sig] = good.split('.');
    const admin = (await db().query("SELECT id FROM users WHERE email = 'test-admin@qdn.test'")).rows[0];
    expect((await api('/api/auth/me', { token: `${admin.id}.${exp}.${sig}` })).status).toBe(401);
  });

  it('repeated failed logins are throttled', async () => {
    let last;
    for (let i = 0; i < 12; i++) {
      last = await api('/api/auth/login', { method: 'POST', body: { email: 'throttle-target@qdn.test', password: `wrong-${i}` } });
    }
    expect(last.status).toBe(429);
    // other accounts are unaffected
    expect((await api('/api/auth/login', { method: 'POST', body: { email: 'test-customer@qdn.test', password: 'TestCustomer#2026' } })).status).toBe(200);
  });
});

describe('authorization (role gates)', () => {
  const adminOnly = [
    ['GET', '/api/admin/stats'], ['GET', '/api/admin/coupons'], ['GET', '/api/admin/settings'],
    ['GET', '/api/admin/users'], ['GET', '/api/admin/customers'], ['GET', '/api/admin/blog'],
    ['GET', '/api/admin/announcements'], ['GET', '/api/admin/subscriptions'], ['GET', '/api/admin/broadcast/audiences'],
    ['POST', '/api/admin/products'], ['POST', '/api/admin/upload'], ['PUT', '/api/admin/settings'],
  ];
  const staffAllowed = [
    ['GET', '/api/admin/orders'], ['GET', '/api/admin/reviews'], ['GET', '/api/admin/leads'],
    ['GET', '/api/admin/abandoned-carts'], ['GET', '/api/admin/visitors'], ['GET', '/api/admin/export/orders.csv'],
  ];

  it.each([...adminOnly, ...staffAllowed])('%s %s refuses anonymous users and customers', async (method, path) => {
    expect((await api(path, { method, body: method === 'GET' ? undefined : {} })).status).toBe(403);
    expect((await api(path, { method, body: method === 'GET' ? undefined : {}, token: await login('customer') })).status).toBe(403);
  });

  it.each(adminOnly)('%s %s refuses staff', async (method, path) => {
    expect((await api(path, { method, body: method === 'GET' ? undefined : {}, token: await login('staff') })).status).toBe(403);
  });

  it.each(staffAllowed)('%s %s allows staff', async (method, path) => {
    expect((await api(path, { method, token: await login('staff') })).status).toBe(200);
  });

  it('customers cannot see other people\'s orders', async () => {
    const r = await api('/api/orders/mine', { token: await login('customer') });
    expect(r.status).toBe(200);
    const me = (await db().query("SELECT id FROM users WHERE email = 'test-customer@qdn.test'")).rows[0];
    expect(r.data.every((o) => o.user_id === me.id)).toBe(true);
    expect((await api('/api/orders/mine')).status).toBe(401);
  });
});
