import { afterAll, describe, expect, it } from 'vitest';
import { api, closeDb, customer, db, firstProduct, login, placeOrder } from '../support/client.mjs';
import { TEST_PHONE } from '../support/config.mjs';

const stockOf = async (id) => (await db().query('SELECT stock FROM products WHERE id = $1', [id])).rows[0].stock;

afterAll(closeDb);

describe('placing orders: validation', () => {
  it.each([
    ['name'], ['phone'], ['address'], ['city'], ['pincode'],
  ])('requires %s', async (field) => {
    const p = await firstProduct();
    const r = await api('/api/orders', { method: 'POST', body: { customer: customer({ [field]: '' }), items: [{ id: p.id, quantity: 1 }] } });
    expect(r.status).toBe(400);
  });

  it.each([
    ['phone', '12345'], ['phone', 'call me maybe'], ['pincode', '12'], ['pincode', 'ABCDEF'],
  ])('rejects invalid %s "%s"', async (field, value) => {
    const p = await firstProduct();
    const r = await api('/api/orders', { method: 'POST', body: { customer: customer({ [field]: value }), items: [{ id: p.id, quantity: 1 }] } });
    expect(r.status).toBe(400);
  });

  it('rejects an empty cart', async () => {
    expect((await api('/api/orders', { method: 'POST', body: { customer: customer(), items: [] } })).status).toBe(400);
  });

  it('rejects a product that does not exist', async () => {
    expect((await placeOrder({ items: [{ id: 99999999, quantity: 1 }] })).status).toBe(400);
  });

  it('rejects a non-numeric product id cleanly', async () => {
    const r = await placeOrder({ items: [{ id: 'abc', quantity: 1 }] });
    expect(r.status).toBe(400);
  });

  it('rejects more than is in stock', async () => {
    const p = await firstProduct();
    await db().query('UPDATE products SET stock = 3 WHERE id = $1', [p.id]);
    try {
      const r = await placeOrder({ items: [{ id: p.id, quantity: 4 }] });
      expect(r.status).toBe(400);
      expect(r.data.error).toMatch(/stock/i);
    } finally {
      await db().query('UPDATE products SET stock = $2 WHERE id = $1', [p.id, p.stock]);
    }
  });

  it('rejects a pack size the product does not have', async () => {
    const p = await firstProduct("variants <> '[]'");
    const r = await placeOrder({ items: [{ id: p.id, quantity: 1, variant: '7kg' }] });
    expect(r.status).toBe(400);
  });
});

describe('placing orders: pricing (always computed on the server)', () => {
  it('ignores prices sent by the browser', async () => {
    const p = await firstProduct();
    const r = await placeOrder({ items: [{ id: p.id, quantity: 2, price: 1 }], total: 1 });
    expect(r.status).toBe(200);
    expect(r.data.subtotal).toBe(p.price * 2);
  });

  it('uses the selected pack size price', async () => {
    const p = await firstProduct("variants <> '[]'");
    const v = JSON.parse(p.variants)[0];
    const r = await placeOrder({ items: [{ id: p.id, quantity: 1, variant: v.label }] });
    expect(r.status).toBe(200);
    expect(r.data.items[0]).toMatchObject({ price: v.price, weight: v.label });
  });

  it('clamps quantity to 1..50', async () => {
    const p = await firstProduct('stock > 60 AND variants = \'[]\'') ?? await firstProduct();
    const r = await placeOrder({ items: [{ id: p.id, quantity: -5 }] });
    expect(r.data.items[0].quantity).toBe(1);
  });

  it('charges shipping below ₹999 and ships free at or above it', async () => {
    const cheap = await firstProduct('price < 999 AND stock > 20');
    const small = await placeOrder({ items: [{ id: cheap.id, quantity: 1 }] });
    expect(small.data.shipping).toBe(49);
    expect(small.data.total).toBe(cheap.price + 49);
    const qty = Math.ceil(999 / cheap.price);
    const big = await placeOrder({ items: [{ id: cheap.id, quantity: qty }] });
    expect(big.data.shipping).toBe(0);
  });

  it('applies a valid coupon and ignores an invalid one', async () => {
    const coupon = (await db().query('SELECT * FROM coupons WHERE active = 1 ORDER BY min_order LIMIT 1')).rows[0];
    const p = await firstProduct('stock > 20 AND variants = \'[]\'');
    const qty = Math.max(1, Math.ceil((coupon.min_order + 1) / p.price));
    const good = await placeOrder({ items: [{ id: p.id, quantity: qty }], couponCode: coupon.code.toLowerCase() });
    expect(good.data.discount).toBe(Math.round(good.data.subtotal * coupon.percent / 100));
    const bad = await placeOrder({ items: [{ id: p.id, quantity: 1 }], couponCode: 'NOPE-NOT-REAL' });
    expect(bad.data.discount).toBe(0);
  });

  it('coupon validate endpoint enforces the minimum order', async () => {
    const coupon = (await db().query('SELECT * FROM coupons WHERE active = 1 AND min_order > 0 LIMIT 1')).rows[0];
    if (!coupon) return;
    expect((await api('/api/coupons/validate', { method: 'POST', body: { code: coupon.code, subtotal: coupon.min_order - 1 } })).status).toBe(400);
    expect((await api('/api/coupons/validate', { method: 'POST', body: { code: coupon.code, subtotal: coupon.min_order } })).status).toBe(200);
    expect((await api('/api/coupons/validate', { method: 'POST', body: { code: 'NOPE', subtotal: 5000 } })).status).toBe(404);
  });
});

describe('placing orders: records', () => {
  it('creates a unique order ID in the QDN format and saves it unpaid', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await placeOrder()).data.orderNumber);
    expect(new Set(ids).size).toBe(5);
    for (const id of ids) expect(id).toMatch(/^QDN\d{6}[A-HJ-NP-Z2-9]{6}$/);
    const row = (await db().query('SELECT payment_status, total FROM orders WHERE order_number = $1', [ids[0]])).rows[0];
    expect(row.payment_status).toBe('awaiting_payment');
  });

  it('reserves stock for the order', async () => {
    const p = await firstProduct();
    const before = await stockOf(p.id);
    await placeOrder({ items: [{ id: p.id, quantity: 2 }] });
    expect(await stockOf(p.id)).toBe(before - 2);
  });

  it('two buyers racing for the last unit: only one wins', async () => {
    const p = await firstProduct();
    const original = p.stock;
    await db().query('UPDATE products SET stock = 1 WHERE id = $1', [p.id]);
    try {
      const results = await Promise.all([placeOrder({ items: [{ id: p.id, quantity: 1 }] }), placeOrder({ items: [{ id: p.id, quantity: 1 }] })]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(await stockOf(p.id)).toBe(0);
    } finally {
      await db().query('UPDATE products SET stock = $2 WHERE id = $1', [p.id, original]);
    }
  });

  it('track by order ID + phone, case-insensitive ID', async () => {
    const { orderNumber } = (await placeOrder()).data;
    const r = await api(`/api/orders/track?orderNumber=${orderNumber.toLowerCase()}&phone=${TEST_PHONE}`);
    expect(r.status).toBe(200);
    expect(r.data.order_number).toBe(orderNumber);
    expect(Array.isArray(r.data.items)).toBe(true);
  });

  it('track works however the phone was typed (+91, spaces)', async () => {
    const { orderNumber } = (await placeOrder({ customer: customer({ phone: '+91 90000 00001' }) })).data;
    expect((await api(`/api/orders/track?orderNumber=${orderNumber}&phone=9000000001`)).status).toBe(200);
  });

  it('tracking with the wrong phone reveals nothing', async () => {
    const { orderNumber } = (await placeOrder()).data;
    const r = await api(`/api/orders/track?orderNumber=${orderNumber}&phone=9999999999`);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.data)).not.toContain(orderNumber);
  });

  it('signed-in orders show up in order history', async () => {
    const token = await login('customer');
    const { orderNumber } = (await placeOrder({ token })).data;
    const mine = await api('/api/orders/mine', { token });
    expect(mine.data.map((o) => o.order_number)).toContain(orderNumber);
  });

  it('guest orders are not attached to any account', async () => {
    const { orderNumber } = (await placeOrder()).data;
    const row = (await db().query('SELECT user_id FROM orders WHERE order_number = $1', [orderNumber])).rows[0];
    expect(row.user_id).toBeNull();
  });
});
