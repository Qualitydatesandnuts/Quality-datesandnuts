import { expect, test } from './fixtures.mjs';

const ROUTES = ['/', '/shop', '/shop?category=Nuts', '/checkout', '/track-order', '/account', '/wishlist', '/faq', '/about', '/blog', '/subscribe'];

test.describe('every page loads cleanly', () => {
  for (const route of ROUTES) {
    test(`${route} renders with a heading, a title and no errors`, async ({ page, problems }) => {
      const res = await page.goto(route);
      expect(res.status()).toBe(200);
      await expect(page.locator('h1').first()).toBeVisible();
      expect(await page.title()).not.toBe('');
      await expect(page.getByText('This aisle is empty')).toHaveCount(0);
      await page.waitForLoadState('networkidle');
      expect(problems).toEqual([]);
    });
  }

  test('a product page renders', async ({ page, problems, request }) => {
    const [p] = await (await request.get('/api/products')).json();
    await page.goto(`/product/${p.slug}`);
    await expect(page.locator('h1')).toContainText(p.name);
    await page.waitForLoadState('networkidle');
    expect(problems).toEqual([]);
  });

  test('unknown URL shows the friendly 404 page', async ({ page }) => {
    await page.goto('/this/does/not/exist');
    await expect(page.getByText('This aisle is empty')).toBeVisible();
    await page.getByRole('link', { name: 'Back home' }).click();
    await expect(page).toHaveURL('/');
  });

  test('unknown product shows a not-found message, not a crash', async ({ page, problems }) => {
    await page.goto('/product/no-such-product');
    await expect(page.getByText(/product not found/i)).toBeVisible();
    expect(problems.filter((p) => !p.includes('404'))).toEqual([]);
  });
});

test('every internal link on the site leads to a real page', async ({ page }) => {
  test.setTimeout(180_000);
  const seen = new Set();
  const toVisit = ['/', '/shop', '/about', '/faq'];
  const broken = [];
  const collect = async () => (await page.locator('a[href^="/"]').evaluateAll((as) => as.map((a) => a.getAttribute('href'))))
    .map((h) => h.split('#')[0]).filter((h) => h && !h.startsWith('/api/') && !h.startsWith('/admin'));
  for (const start of toVisit) {
    await page.goto(start);
    await page.waitForLoadState('networkidle');
    for (const h of await collect()) seen.add(h);
  }
  for (const href of seen) {
    await page.goto(href);
    await page.waitForLoadState('domcontentloaded');
    if (await page.getByText('This aisle is empty').count()) broken.push(href);
  }
  expect(seen.size).toBeGreaterThan(10);
  expect(broken).toEqual([]);
});

test('main navigation works @compat', async ({ page, isMobile }) => {
  await page.goto('/');
  if (isMobile) await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('link', { name: 'Shop', exact: true }).first().click();
  await expect(page).toHaveURL(/\/shop/);
  await expect(page.locator('a[href^="/product/"]').first()).toBeVisible();
});
