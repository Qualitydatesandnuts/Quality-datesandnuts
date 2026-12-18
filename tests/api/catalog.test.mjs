import { afterAll, describe, expect, it } from 'vitest';
import { api, closeDb, db } from '../support/client.mjs';

afterAll(closeDb);

describe('catalog & public content', () => {
  it('health check reaches the database', async () => {
    const r = await api('/api/health');
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ ok: true });
  });

  it('lists all products with the fields the storefront needs', async () => {
    const r = await api('/api/products');
    expect(r.status).toBe(200);
    const count = Number((await db().query('SELECT COUNT(*) FROM products')).rows[0].count);
    expect(r.data).toHaveLength(count);
    for (const p of r.data) {
      expect(p).toMatchObject({ id: expect.any(Number), slug: expect.any(String), name: expect.any(String), price: expect.any(Number), image: expect.any(String) });
      expect(Array.isArray(p.images)).toBe(true);
      expect(Array.isArray(p.variants)).toBe(true);
      expect(p.price).toBeGreaterThan(0);
      expect(p.mrp).toBeGreaterThanOrEqual(p.price);
    }
  });

  it('filters by category', async () => {
    const r = await api('/api/products?category=Nuts');
    expect(r.status).toBe(200);
    expect(r.data.length).toBeGreaterThan(0);
    expect(r.data.every((p) => p.category === 'Nuts')).toBe(true);
  });

  it('"All" category returns everything', async () => {
    const all = await api('/api/products');
    const r = await api('/api/products?category=All');
    expect(r.data).toHaveLength(all.data.length);
  });

  it('featured=true returns only featured products', async () => {
    const r = await api('/api/products?featured=true');
    expect(r.data.length).toBeGreaterThan(0);
    expect(r.data.every((p) => p.featured === true || p.featured === 1)).toBe(true);
  });

  it('searches name, category and description case-insensitively', async () => {
    const r = await api('/api/products?search=ALMOND');
    expect(r.data.length).toBeGreaterThan(0);
    expect(r.data.every((p) => /almond/i.test(`${p.name} ${p.category} ${p.description}`))).toBe(true);
  });

  it('search treats SQL wildcards and quotes as plain text', async () => {
    const r = await api(`/api/products?search=${encodeURIComponent("' OR 1=1 --")}`);
    expect(r.status).toBe(200);
    expect(r.data).toEqual([]);
  });

  it.each([
    ['price-asc', (a, b) => a.price <= b.price],
    ['price-desc', (a, b) => a.price >= b.price],
    ['rating', (a, b) => a.rating >= b.rating],
  ])('sorts by %s', async (sort, ordered) => {
    const r = await api(`/api/products?sort=${sort}`);
    for (let i = 1; i < r.data.length; i++) expect(ordered(r.data[i - 1], r.data[i])).toBe(true);
  });

  it('category counts add up to the product total', async () => {
    const cats = await api('/api/categories');
    const all = await api('/api/products');
    expect(cats.data.reduce((s, c) => s + c.count, 0)).toBe(all.data.length);
  });

  it('product detail returns product, related, reviews', async () => {
    const { slug, category } = (await api('/api/products')).data[0];
    const r = await api(`/api/products/${slug}`);
    expect(r.status).toBe(200);
    expect(r.data.product.slug).toBe(slug);
    expect(r.data.related.every((p) => p.category === category && p.slug !== slug)).toBe(true);
    expect(Array.isArray(r.data.reviews)).toBe(true);
    expect(Array.isArray(r.data.boughtTogether)).toBe(true);
  });

  it('unknown product slug is a clean 404', async () => {
    const r = await api('/api/products/does-not-exist');
    expect(r.status).toBe(404);
    expect(r.data.error).toBeTruthy();
  });

  it('every product image path is served', async () => {
    const products = (await api('/api/products')).data;
    const paths = [...new Set(products.flatMap((p) => [p.image, ...p.images]))];
    // public/ files are served by the static frontend in production; check they exist on disk or via the API
    const fs = await import('node:fs');
    for (const p of paths) {
      if (p.startsWith('/api/')) {
        expect((await api(p)).status, p).toBe(200);
      } else {
        expect(fs.existsSync(`public${decodeURIComponent(p)}`), p).toBe(true);
      }
    }
  });

  it('public config, payments config, announcements and blog respond', async () => {
    for (const path of ['/api/config', '/api/payments/config', '/api/announcements', '/api/blog']) {
      const r = await api(path);
      expect(r.status, path).toBe(200);
    }
    expect((await api('/api/payments/config')).data.enabled).toBe(true);
  });

  it('unknown blog post is a 404', async () => {
    expect((await api('/api/blog/no-such-post')).status).toBe(404);
  });

  it('Google Merchant feed is well-formed XML with one item per product', async () => {
    const r = await api('/api/feeds/google-merchant.xml');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/xml/);
    const items = r.data.match(/<item>/g) || [];
    expect(items.length).toBe((await api('/api/products')).data.length);
    // Raw & or < inside text nodes break the feed
    const textNodes = [...r.data.matchAll(/>([^<]*)</g)].map((m) => m[1]);
    expect(textNodes.filter((t) => /&(?!amp;|lt;|gt;|quot;|apos;)/.test(t))).toEqual([]);
  });

  it('unknown /api route returns JSON 404, not the HTML app', async () => {
    const r = await api('/api/nope');
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).not.toMatch(/html/);
  });

  it('malformed JSON body is a 400, not a crash', async () => {
    const r = await api('/api/newsletter', { method: 'POST', raw: '{bad json', headers: { 'Content-Type': 'application/json' } });
    expect(r.status).toBe(400);
  });
});
