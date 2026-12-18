import { afterAll, describe, expect, it } from 'vitest';
import { api, closeDb, db, login, placeOrder } from '../support/client.mjs';

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

afterAll(async () => {
  await db().query("DELETE FROM products WHERE slug LIKE 'zz-test-%'");
  await db().query("DELETE FROM coupons WHERE code LIKE 'ZZTEST%'");
  await db().query("DELETE FROM announcements WHERE text LIKE 'ZZTEST%'");
  await db().query("DELETE FROM blog_posts WHERE title LIKE 'ZZTEST%'");
  await closeDb();
});

describe('admin: products', () => {
  it('full create → read → update → delete cycle', async () => {
    const token = await login('admin');
    const up = await api('/api/admin/upload', { method: 'POST', token, body: { name: 'test.png', dataUrl: PNG_1PX } });
    expect(up.status).toBe(200);
    expect((await api(up.data.path)).status).toBe(200);

    const body = { name: 'ZZ Test Figs', category: 'Dry Fruits', price: 299, mrp: 349, weight: '250g', stock: 10, image: up.data.path,
      variants: [{ label: '250g', price: 299, mrp: 349 }, { label: '500g', price: 549, mrp: 649 }, { label: '', price: 1 }], benefits: 'Fibre\nIron' };
    const created = await api('/api/admin/products', { method: 'POST', token, body: { ...body, name: 'ZZ Test Figs' } });
    expect(created.status).toBe(200);
    expect(created.data.slug).toMatch(/^zz-test-figs-250g/);
    expect(created.data.variants).toHaveLength(2); // blank-label variant dropped

    const pub = await api(`/api/products/${created.data.slug}`);
    expect(pub.data.product.price).toBe(299);

    const updated = await api(`/api/admin/products/${created.data.id}`, { method: 'PUT', token, body: { ...body, price: 279, stock: 0 } });
    expect(updated.data).toMatchObject({ price: 279, stock: 0 });

    expect((await api(`/api/admin/products/${created.data.id}`, { method: 'DELETE', token })).status).toBe(200);
    expect((await api(`/api/products/${created.data.slug}`)).status).toBe(404);
  });

  it('validates required fields and bad numbers', async () => {
    const token = await login('admin');
    expect((await api('/api/admin/products', { method: 'POST', token, body: { name: 'x' } })).status).toBe(400);
    const r = await api('/api/admin/products', { method: 'POST', token, body: { name: 'ZZ Test Bad', category: 'Nuts', price: 'abc', image: '/x.png' } });
    expect(r.status).toBe(400);
  });

  it('editing or deleting a missing product id is handled', async () => {
    const token = await login('admin');
    expect((await api('/api/admin/products/99999999', { method: 'PUT', token, body: { name: 'a', category: 'b', price: 1, image: '/x' } })).status).toBe(404);
    expect((await api('/api/admin/products/abc', { method: 'PUT', token, body: {} })).status).toBe(400);
  });

  it('upload refuses non-images and SVG files (script risk)', async () => {
    const token = await login('admin');
    expect((await api('/api/admin/upload', { method: 'POST', token, body: { name: 'a.txt', dataUrl: 'data:text/plain;base64,aGk=' } })).status).toBe(400);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    const r = await api('/api/admin/upload', { method: 'POST', token, body: { name: 'x.svg', dataUrl: `data:image/svg+xml;base64,${svg}` } });
    if (r.status === 200) {
      // if SVGs are allowed, they must at least be served so scripts cannot run
      const served = await api(r.data.path);
      expect(served.headers.get('content-security-policy') || '').toMatch(/script-src 'none'|sandbox/);
    } else {
      expect(r.status).toBe(400);
    }
  });

  it('uploaded files cannot escape the uploads folder', async () => {
    // fetch() normalises ../ and %2e%2e before sending, so use a raw HTTP request
    const http = await import('node:http');
    const raw = (path) => new Promise((resolve, reject) => {
      http.get({ host: 'localhost', port: 4100, path }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c)).on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });
    for (const p of ['/api/uploads/../../server/.env', '/api/uploads/%2e%2e/%2e%2e/server/.env', '/api/uploads/..%2F..%2Fpackage.json', '/api/review-photos/..%5C..%5Cserver%5C.env']) {
      const r = await raw(p);
      expect([400, 403, 404], p).toContain(r.status);
      expect(r.body).not.toMatch(/RAZORPAY|DATABASE_URL|"dependencies"/);
    }
  });
});

describe('admin: coupons, announcements, blog, reviews', () => {
  it('coupons: create, duplicate refused, deactivate, delete', async () => {
    const token = await login('admin');
    const code = `ZZTEST${Date.now() % 100000}`;
    expect((await api('/api/admin/coupons', { method: 'POST', token, body: { code: code.toLowerCase(), percent: 15, minOrder: 100 } })).status).toBe(200);
    expect((await api('/api/admin/coupons', { method: 'POST', token, body: { code, percent: 15 } })).status).toBe(409);
    expect((await api('/api/coupons/validate', { method: 'POST', body: { code, subtotal: 500 } })).data.percent).toBe(15);
    await api(`/api/admin/coupons/${code}`, { method: 'PATCH', token, body: { active: false } });
    expect((await api('/api/coupons/validate', { method: 'POST', body: { code, subtotal: 500 } })).status).toBe(404);
    expect((await api(`/api/admin/coupons/${code}`, { method: 'DELETE', token })).status).toBe(200);
  });

  it('coupon percent is clamped to 1..90', async () => {
    const token = await login('admin');
    const code = `ZZTEST9${Date.now() % 10000}`;
    await api('/api/admin/coupons', { method: 'POST', token, body: { code, percent: 500 } });
    expect((await db().query('SELECT percent FROM coupons WHERE code = $1', [code])).rows[0].percent).toBe(90);
  });

  it('announcements: create shows on site, hide removes it', async () => {
    const token = await login('admin');
    const text = `ZZTEST announcement ${Date.now()}`;
    await api('/api/admin/announcements', { method: 'POST', token, body: { text } });
    const row = (await api('/api/admin/announcements', { token })).data.find((a) => a.text === text);
    expect((await api('/api/announcements')).data.map((a) => a.text)).toContain(text);
    await api(`/api/admin/announcements/${row.id}`, { method: 'PATCH', token, body: { active: false } });
    expect((await api('/api/announcements')).data.map((a) => a.text)).not.toContain(text);
    await api(`/api/admin/announcements/${row.id}`, { method: 'DELETE', token });
  });

  it('blog: draft hidden, published visible, unique slugs', async () => {
    const token = await login('admin');
    const title = `ZZTEST Post ${Date.now()}`;
    const a = await api('/api/admin/blog', { method: 'POST', token, body: { title, content: 'Hello', published: false } });
    const b = await api('/api/admin/blog', { method: 'POST', token, body: { title, content: 'Hello again' } });
    expect(a.data.slug).not.toBe(b.data.slug);
    expect((await api(`/api/blog/${a.data.slug}`)).status).toBe(404);
    expect((await api(`/api/blog/${b.data.slug}`)).status).toBe(200);
  });

  it('editing a blog post without "published" keeps it as it was', async () => {
    const token = await login('admin');
    const title = `ZZTEST Draft ${Date.now()}`;
    const { slug } = (await api('/api/admin/blog', { method: 'POST', token, body: { title, content: 'x', published: false } })).data;
    const post = (await api('/api/admin/blog', { token })).data.find((p) => p.slug === slug);
    await api(`/api/admin/blog/${post.id}`, { method: 'PUT', token, body: { excerpt: 'fixed a typo' } });
    expect((await api(`/api/blog/${slug}`)).status).toBe(404); // still a draft
  });

  it('reviews: posting updates the product rating; deleting recalculates it', async () => {
    const p = (await db().query('SELECT id, slug FROM products ORDER BY id LIMIT 1')).rows[0];
    expect((await api('/api/reviews', { method: 'POST', body: { productId: p.id, name: 'ZZ', rating: 9 } })).status).toBe(400);
    expect((await api('/api/reviews', { method: 'POST', body: { productId: 99999999, name: 'ZZ', rating: 5 } })).status).toBe(404);
    expect((await api('/api/reviews', { method: 'POST', body: { productId: p.id, name: 'ZZ Reviewer', rating: 1, comment: 'test' } })).status).toBe(200);
    const agg = (await db().query('SELECT ROUND(AVG(rating)::numeric,1)::float AS avg, COUNT(*)::int AS n FROM reviews WHERE product_id = $1', [p.id])).rows[0];
    const prod = (await db().query('SELECT rating, review_count FROM products WHERE id = $1', [p.id])).rows[0];
    expect(prod).toMatchObject({ rating: agg.avg, review_count: agg.n });
    const token = await login('staff');
    const review = (await api('/api/admin/reviews', { token })).data.find((r) => r.name === 'ZZ Reviewer');
    expect((await api(`/api/admin/reviews/${review.id}`, { method: 'DELETE', token })).status).toBe(200);
  });

  it('verified-purchase badge only with a real order containing the product', async () => {
    const order = (await placeOrder()).data;
    const productId = order.items[0].id;
    await api('/api/reviews', { method: 'POST', body: { productId, name: 'ZZ Verified', rating: 5, orderNumber: order.orderNumber } });
    await api('/api/reviews', { method: 'POST', body: { productId, name: 'ZZ Unverified', rating: 5, orderNumber: 'QDN000000FAKE00' } });
    const rows = (await db().query("SELECT name, verified FROM reviews WHERE name IN ('ZZ Verified','ZZ Unverified')")).rows;
    expect(Object.fromEntries(rows.map((r) => [r.name, r.verified]))).toEqual({ 'ZZ Verified': 1, 'ZZ Unverified': 0 });
    await db().query("DELETE FROM reviews WHERE name LIKE 'ZZ %'");
  });
});

describe('admin: dashboard, users, settings, exports', () => {
  it('dashboard stats add up', async () => {
    const r = await api('/api/admin/stats', { token: await login('admin') });
    expect(r.status).toBe(200);
    const t = (await db().query("SELECT COUNT(*)::int AS orders, COALESCE(SUM(total),0)::int AS revenue FROM orders WHERE status != 'cancelled'")).rows[0];
    expect(r.data.totals.orders).toBe(t.orders);
    expect(r.data.totals.revenue).toBe(t.revenue);
    expect(r.data.recentOrders.length).toBeLessThanOrEqual(5);
  });

  it('admin cannot change their own role; role must be valid', async () => {
    const token = await login('admin');
    const me = (await api('/api/auth/me', { token })).data.user;
    expect((await api(`/api/admin/users/${me.id}`, { method: 'PATCH', token, body: { role: 'customer' } })).status).toBe(400);
    expect((await api('/api/admin/users/1', { method: 'PATCH', token, body: { role: 'superuser' } })).status).toBe(400);
  });

  it('users list never exposes password hashes', async () => {
    const r = await api('/api/admin/users', { token: await login('admin') });
    expect(JSON.stringify(r.data)).not.toMatch(/password/);
  });

  it('settings: only known keys are saved', async () => {
    const token = await login('admin');
    await api('/api/admin/settings', { method: 'PUT', token, body: { low_stock_threshold: '7', evil_key: 'x' } });
    const s = await api('/api/admin/settings', { token });
    expect(s.data.values.low_stock_threshold).toBe('7');
    expect(s.data.values.evil_key).toBeUndefined();
  });

  it('CSV exports download, with formulas neutralised', async () => {
    const token = await login('staff');
    await placeOrder({ customer: { name: '=HYPERLINK("http://evil")', phone: '9000000001', address: '1 St', city: 'Kochi', pincode: '682001' } });
    const r = await api('/api/admin/export/orders.csv', { token });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toMatch(/orders\.csv/);
    expect(r.data).not.toMatch(/(^|,)"=HYPERLINK/m);
    expect((await api('/api/admin/export/customers.csv', { token })).status).toBe(200);
  });

  it('broadcast builds personalised WhatsApp links', async () => {
    const r = await api('/api/admin/broadcast', { method: 'POST', token: await login('admin'), body: { message: 'Hi {name}!', audience: 'customers' } });
    expect(r.data.mode).toBe('links');
    for (const x of r.data.recipients) {
      expect(x.message).not.toContain('{name}');
      expect(x.waLink).toMatch(/^https:\/\/wa\.me\/\d{10,}\?text=/);
    }
  });
});

describe('public forms', () => {
  it('newsletter validates email and ignores duplicates', async () => {
    expect((await api('/api/newsletter', { method: 'POST', body: { email: 'nope' } })).status).toBe(400);
    expect((await api('/api/newsletter', { method: 'POST', body: { email: 'zz-news@qdn.test' } })).status).toBe(200);
    expect((await api('/api/newsletter', { method: 'POST', body: { email: 'ZZ-news@qdn.test' } })).status).toBe(200);
    expect(Number((await db().query("SELECT COUNT(*) FROM newsletter WHERE email = 'zz-news@qdn.test'")).rows[0].count)).toBe(1);
    await db().query("DELETE FROM newsletter WHERE email = 'zz-news@qdn.test'");
  });

  it('WhatsApp leads need a real number and de-duplicate', async () => {
    expect((await api('/api/leads', { method: 'POST', body: { phone: '123' } })).status).toBe(400);
    await api('/api/leads', { method: 'POST', body: { phone: '+91 90000 77777', name: 'ZZ Lead' } });
    await api('/api/leads', { method: 'POST', body: { phone: '9000077777' } });
    const rows = (await db().query("SELECT name FROM leads WHERE phone = '919000077777' OR phone = '9000077777'")).rows;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    await db().query("DELETE FROM leads WHERE phone IN ('919000077777','9000077777')");
  });

  it('subscriptions validate plan and phone', async () => {
    expect((await api('/api/subscriptions', { method: 'POST', body: { name: 'ZZ', phone: '9000000001' } })).status).toBe(400);
    expect((await api('/api/subscriptions', { method: 'POST', body: { name: 'ZZ', phone: 'abc', plan: 'monthly' } })).status).toBe(400);
  });

  it('abandoned cart tracking needs a phone and items', async () => {
    expect((await api('/api/cart/track', { method: 'POST', body: { phone: '1', items: [] } })).data.ok).toBe(false);
    expect((await api('/api/cart/track', { method: 'POST', body: { phone: '9000066666', name: 'ZZ', items: [{ name: 'x' }], subtotal: 10 } })).data.ok).toBe(true);
    await db().query("DELETE FROM abandoned_carts WHERE phone = '9000066666'");
  });

  it('visitor ping validates the id', async () => {
    expect((await api('/api/visits/ping', { method: 'POST', body: { visitorId: '<script>' } })).status).toBe(400);
    expect((await api('/api/visits/ping', { method: 'POST', body: { visitorId: 'zz-test-visitor-000000001' } })).status).toBe(200);
    await db().query("DELETE FROM visitors WHERE visitor_id LIKE 'zz-test-%'");
  });
});
