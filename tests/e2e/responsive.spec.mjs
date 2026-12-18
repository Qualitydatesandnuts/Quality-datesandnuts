import { addSimpleProductToCart, expect, test } from './fixtures.mjs';

// Runs on desktop Chrome plus the mobile (Pixel 7) and tablet (Galaxy Tab S4) projects
const PAGES = ['/', '/shop', '/checkout', '/track-order', '/account', '/faq', '/about', '/subscribe', '/blog'];

test.describe('layout fits the screen @responsive', () => {
  for (const route of PAGES) {
    test(`${route} has no sideways scrolling`, async ({ page }) => {
      await page.goto(route);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(() => {
        const w = document.documentElement.clientWidth;
        const wide = [...document.querySelectorAll('body *')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > w + 1 && getComputedStyle(el).position !== 'fixed'; })
          .filter((el) => !el.closest('[aria-label="Store announcements"]') && !el.closest('marquee'))
          .slice(0, 5).map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}`);
        return { scroll: document.documentElement.scrollWidth - w, wide };
      });
      expect(overflow.scroll, overflow.wide.join(' | ')).toBeLessThanOrEqual(1);
    });
  }

  test('product page fits and the buy buttons are reachable', async ({ page, request }) => {
    await addSimpleProductToCart(page, request);
    await expect(page.getByRole('button', { name: /^Buy Now ·/ })).toBeInViewport({ ratio: 0 }).catch(async () => {
      await page.getByRole('button', { name: /^Buy Now ·/ }).scrollIntoViewIfNeeded();
      await expect(page.getByRole('button', { name: /^Buy Now ·/ })).toBeVisible();
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });

  test('tap targets in the header are big enough', async ({ page, isMobile }) => {
    // Size rule is for touch screens; desktop text links are spaced out instead
    test.skip(!isMobile && (page.viewportSize()?.width ?? 0) >= 1024, 'touch screens only');
    await page.goto('/');
    const small = await page.locator('header button, header a, nav button').evaluateAll((els) => els
      .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.width < 24 || r.height < 24); })
      .map((e) => e.getAttribute('aria-label') || e.textContent.trim()));
    expect(small).toEqual([]);
  });
});
