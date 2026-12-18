import { addSimpleProductToCart, BUYER, expect, fillCheckout, test } from './fixtures.mjs';

const cartCount = (page) => page.getByRole('button', { name: /^Cart, \d+ items?$/ }).first();

test.describe('catalogue', () => {
  test('category filter shows only that category', async ({ page, request }) => {
    await page.goto('/shop?category=Nuts');
    await page.waitForLoadState('networkidle');
    const nuts = (await (await request.get('/api/products?category=Nuts')).json()).map((p) => p.slug);
    const shown = await page.locator('a[href^="/product/"]').evaluateAll((as) => [...new Set(as.map((a) => a.getAttribute('href').replace('/product/', '')))]);
    expect(shown.length).toBeGreaterThan(0);
    for (const s of shown) expect(nuts).toContain(s);
  });

  test('search finds products', async ({ page }) => {
    await page.goto('/shop?search=almond');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('a[href^="/product/"]').first()).toBeVisible();
  });

  test('pack size changes price and the weight next to the name @compat', async ({ page, request }) => {
    const p = (await (await request.get('/api/products')).json()).find((x) => x.variants.length > 1);
    await page.goto(`/product/${p.slug}`);
    for (const v of p.variants) {
      await page.getByRole('radio', { name: new RegExp(`^${v.label}`) }).click();
      await expect(page.locator('h1')).toContainText(`· ${v.label}`);
      await expect(page.getByRole('button', { name: /^Buy Now ·/ })).toContainText(v.price.toLocaleString('en-IN'));
    }
  });
});

test.describe('cart', () => {
  test('add, change quantity, remove; survives a reload', async ({ page, request }) => {
    const p = await addSimpleProductToCart(page, request);
    await expect(cartCount(page)).toHaveAccessibleName('Cart, 1 item');
    const drawer = page.getByRole('dialog', { name: 'Shopping cart' });
    if (!(await drawer.isVisible())) await cartCount(page).click();
    await drawer.getByRole('button', { name: 'Increase quantity' }).click();
    await expect(cartCount(page)).toHaveAccessibleName('Cart, 2 items');
    await page.reload();
    await expect(cartCount(page)).toHaveAccessibleName('Cart, 2 items');
    await cartCount(page).click();
    await page.getByRole('dialog', { name: 'Shopping cart' }).getByRole('button', { name: 'Decrease quantity' }).click();
    await expect(cartCount(page)).toHaveAccessibleName('Cart, 1 item');
    await page.getByRole('button', { name: `Remove ${p.name}` }).click();
    await expect(cartCount(page)).toHaveAccessibleName('Cart, 0 items');
  });

  test('cart drawer closes with Escape', async ({ page, request }) => {
    await addSimpleProductToCart(page, request);
    const drawer = page.getByRole('dialog', { name: 'Shopping cart' });
    if (!(await drawer.isVisible())) await cartCount(page).click();
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  });

  test('empty cart checkout points back to the shop', async ({ page }) => {
    await page.goto('/checkout');
    await expect(page.getByRole('heading', { name: 'Your cart is empty' })).toBeVisible();
  });
});

test.describe('checkout', () => {
  test('full purchase: pay → confirmed page with order ID → trackable @compat', async ({ page, request, problems }) => {
    await addSimpleProductToCart(page, request);
    await page.goto('/checkout');
    await fillCheckout(page);
    await page.getByRole('button', { name: /place order/i }).click();
    await expect(page).toHaveURL(/\/order-success\/QDN\d{6}[A-Z0-9]{6}$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Order confirmed!' })).toBeVisible();
    const orderId = page.url().split('/').pop();
    await expect(page.getByText(orderId)).toBeVisible();
    await expect(page.getByText('✓ Paid online')).toBeVisible();
    // cart is emptied after the order
    await expect(cartCount(page)).toHaveAccessibleName('Cart, 0 items');

    await page.goto('/track-order');
    await page.getByLabel('Order number').fill(orderId);
    await page.getByLabel('Phone number').fill(`+91 ${BUYER.phone}`);
    await page.getByRole('button', { name: /track/i }).click();
    await expect(page.getByLabel('Order progress')).toBeVisible();
    expect(problems).toEqual([]);
  });

  test.describe('when the customer closes the payment window', () => {
    test.use({ razorpay: { mode: 'dismiss' } });
    test('order is saved but shown as payment pending, with a way to pay', async ({ page, request }) => {
      await addSimpleProductToCart(page, request);
      await page.goto('/checkout');
      await fillCheckout(page);
      await page.getByRole('button', { name: /place order/i }).click();
      await expect(page.getByRole('heading', { name: /payment pending/i })).toBeVisible({ timeout: 15_000 });
      // completing payment from the success page works
      page.razorpayControl.mode = 'pay';
      await page.getByRole('button', { name: /complete payment|pay now/i }).click();
      await expect(page.getByText(/payment received/i)).toBeVisible();
    });
  });

  test('browser blocks an invalid PIN code before submitting', async ({ page, request }) => {
    await addSimpleProductToCart(page, request);
    await page.goto('/checkout');
    await fillCheckout(page, { ...BUYER, pincode: '12' });
    await page.getByRole('button', { name: /place order/i }).click();
    await expect(page).toHaveURL(/\/checkout$/);
    expect(await page.getByLabel('PIN code').evaluate((el) => el.validity.valid)).toBe(false);
  });

  test('coupon code applies a discount in the summary', async ({ page, request }) => {
    await addSimpleProductToCart(page, request);
    await page.goto('/checkout');
    const before = await page.getByRole('button', { name: /place order/i }).textContent();
    await page.getByLabel('Coupon code').fill('WELCOME10');
    await page.getByRole('button', { name: /apply/i }).click();
    await expect(page.getByRole('button', { name: /place order/i })).not.toHaveText(before);
  });
});
