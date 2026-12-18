// Read-only integrity checks on the data and schema.
import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, db } from '../support/client.mjs';

const q = async (sql, params) => (await db().query(sql, params)).rows;

afterAll(closeDb);

describe('database integrity', () => {
  it('all expected tables exist', async () => {
    const tables = (await q("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()")).map((r) => r.table_name);
    for (const t of ['products', 'users', 'orders', 'coupons', 'reviews', 'newsletter', 'blog_posts', 'announcements', 'settings', 'abandoned_carts', 'leads', 'subscriptions', 'visitors']) {
      expect(tables, t).toContain(t);
    }
  });

  it('unique keys are enforced (slug, email, order number, coupon code)', async () => {
    const uniques = (await q(`SELECT tc.table_name, kcu.column_name FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
      WHERE tc.constraint_type IN ('UNIQUE','PRIMARY KEY') AND tc.table_schema = current_schema()`)).map((r) => `${r.table_name}.${r.column_name}`);
    for (const k of ['products.slug', 'users.email', 'orders.order_number', 'coupons.code']) expect(uniques, k).toContain(k);
  });

  it('lookups used on every request are indexed', async () => {
    const idx = (await q("SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = current_schema()")).map((r) => r.indexdef);
    const has = (table, col) => idx.some((d) => new RegExp(`ON (\\w+\\.)?${table} USING \\w+ \\(${col}\\b`).test(d));
    for (const [t, c] of [['orders', 'payment_id'], ['orders', 'user_id'], ['orders', 'customer_phone'], ['reviews', 'product_id'], ['products', 'category']]) {
      expect(has(t, c), `${t}.${c}`).toBe(true);
    }
  });

  it('every order has valid JSON items, a positive total and consistent maths', async () => {
    for (const o of await q('SELECT order_number, items, subtotal, discount, shipping, total FROM orders')) {
      const items = JSON.parse(o.items);
      expect(Array.isArray(items) && items.length > 0, o.order_number).toBe(true);
      expect(o.total, o.order_number).toBeGreaterThan(0);
      expect(o.subtotal, o.order_number).toBe(items.reduce((s, i) => s + i.price * i.quantity, 0));
      expect(o.total, o.order_number).toBe(Math.max(1, o.subtotal - o.discount + o.shipping));
    }
  });

  it('order statuses and payment statuses use known values', async () => {
    const statuses = (await q('SELECT DISTINCT status FROM orders')).map((r) => r.status);
    for (const s of statuses) expect(['confirmed', 'packed', 'shipped', 'delivered', 'cancelled']).toContain(s);
    const pay = (await q('SELECT DISTINCT payment_status FROM orders')).map((r) => r.payment_status);
    for (const s of pay) expect(['awaiting_payment', 'pending', 'claimed', 'paid']).toContain(s);
  });

  it('no orphaned reviews', async () => {
    expect(await q('SELECT r.id FROM reviews r LEFT JOIN products p ON p.id = r.product_id WHERE p.id IS NULL')).toEqual([]);
  });

  it('product data is sane (prices, stock, JSON fields, ratings)', async () => {
    for (const p of await q('SELECT * FROM products')) {
      expect(p.price, p.slug).toBeGreaterThan(0);
      expect(p.mrp, p.slug).toBeGreaterThanOrEqual(p.price);
      expect(p.stock, p.slug).toBeGreaterThanOrEqual(0);
      expect(p.rating, p.slug).toBeGreaterThanOrEqual(0);
      expect(p.rating, p.slug).toBeLessThanOrEqual(5);
      for (const f of ['images', 'variants', 'benefits']) expect(() => JSON.parse(p[f] || '[]'), `${p.slug}.${f}`).not.toThrow();
      for (const v of JSON.parse(p.variants || '[]')) {
        expect(v.price, `${p.slug} ${v.label}`).toBeGreaterThan(0);
        expect(v.mrp ?? v.price, `${p.slug} ${v.label}`).toBeGreaterThanOrEqual(v.price);
      }
    }
  });

  it('review counts on products match the reviews table', async () => {
    const rows = await q(`SELECT p.slug, p.review_count, COUNT(r.id)::int AS actual FROM products p
      LEFT JOIN reviews r ON r.product_id = p.id GROUP BY p.id HAVING COUNT(r.id) > 0`);
    for (const r of rows) expect(r.review_count, r.slug).toBe(r.actual);
  });

  it('users all have a valid role and a hashed password', async () => {
    for (const u of await q('SELECT email, role, password_hash FROM users')) {
      expect(['admin', 'staff', 'customer'], u.email).toContain(u.role);
      expect(u.password_hash, u.email).toMatch(/^[0-9a-f]+:[0-9a-f]+$/);
    }
  });

  it('there is at least one admin', async () => {
    expect((await q("SELECT id FROM users WHERE role = 'admin'")).length).toBeGreaterThan(0);
  });

  it('a failed order leaves no partial rows behind (transaction rollback)', async () => {
    const before = (await q('SELECT COUNT(*)::int AS n FROM orders'))[0].n;
    const p = (await q("SELECT id, stock FROM products WHERE variants = '[]' ORDER BY id LIMIT 1"))[0];
    await q('UPDATE products SET stock = 5 WHERE id = $1', [p.id]);
    try {
      // each line fits on its own (3 ≤ 5), together they don't (6 > 5): the second
      // stock update fails inside the transaction, so the first must be undone too
      const res = await fetch('http://localhost:4100/api/orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer: { name: 'X', phone: '9000000001', address: 'a', city: 'b', pincode: '682001' }, items: [{ id: p.id, quantity: 3 }, { id: p.id, quantity: 3 }] }),
      });
      expect(res.status).toBe(400);
      expect((await q('SELECT COUNT(*)::int AS n FROM orders'))[0].n).toBe(before);
      expect((await q('SELECT stock FROM products WHERE id = $1', [p.id]))[0].stock).toBe(5);
    } finally {
      await q('UPDATE products SET stock = $2 WHERE id = $1', [p.id, p.stock]);
    }
  });
});
