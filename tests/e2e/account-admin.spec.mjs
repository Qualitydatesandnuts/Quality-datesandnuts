import { ACCOUNTS } from '../support/config.mjs';
import { addSimpleProductToCart, expect, fillCheckout, test } from './fixtures.mjs';

test.describe('customer accounts', () => {
  test('register, see points + referral code, order history, sign out, sign in again', async ({ page, request }) => {
    const email = `e2e-${Date.now()}@qdn.test`;
    await page.goto('/account');
    const form = page.locator('main form');
    await page.getByRole('tab', { name: 'Register' }).click();
    await form.getByLabel('Full name').fill('E2E Member');
    await form.getByLabel('Email').fill(email);
    await form.getByLabel('Password').fill('member123');
    await form.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByText(/QDNREF/)).toBeVisible();

    // an order placed while signed in appears in order history
    await addSimpleProductToCart(page, request);
    await page.goto('/checkout');
    await fillCheckout(page);
    await page.getByRole('button', { name: /place order/i }).click();
    await expect(page).toHaveURL(/order-success/, { timeout: 15_000 });
    const orderId = page.url().split('/').pop();
    await page.goto('/account');
    await expect(page.getByText(orderId)).toBeVisible();

    await page.getByRole('button', { name: 'Sign out' }).click();
    await form.getByLabel('Email').fill(email);
    await form.getByLabel('Password').fill('member123');
    await form.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(orderId)).toBeVisible();
  });

  test('wrong password shows an error', async ({ page }) => {
    await page.goto('/account');
    const form = page.locator('main form');
    await form.getByLabel('Email').fill(ACCOUNTS.customer.email);
    await form.getByLabel('Password').fill('not-the-password');
    await form.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(/invalid email or password/i)).toBeVisible();
  });
});

test.describe('admin portal', () => {
  test('admin signs in and sees dashboard, visitor counter and orders', async ({ page, problems }) => {
    await page.goto('/admin');
    await page.getByLabel('Admin email').fill(ACCOUNTS.admin.email);
    await page.getByLabel('Password').fill(ACCOUNTS.admin.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    await expect(page.getByText('on site now')).toBeVisible();
    await expect(page.getByText(/total visitors/)).toBeVisible();
    await page.getByRole('link', { name: 'Orders & Customers' }).click();
    await expect(page.getByText(/QDN/).first()).toBeVisible();
    for (const link of ['Products', 'Reviews', 'Offers & Announcements', 'Blog', 'Team & Users', 'Settings']) {
      await page.getByRole('link', { name: link }).click();
      await expect(page.locator('h1').first()).toBeVisible();
    }
    expect(problems).toEqual([]);
  });

  test('staff sees only the staff sections', async ({ page }) => {
    await page.goto('/admin');
    await page.getByLabel('Admin email').fill(ACCOUNTS.staff.email);
    await page.getByLabel('Password').fill(ACCOUNTS.staff.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('link', { name: 'Orders & Customers' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Settings' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Products' })).toHaveCount(0);
  });

  test('a customer account is refused', async ({ page }) => {
    await page.goto('/admin');
    await page.getByLabel('Admin email').fill(ACCOUNTS.customer.email);
    await page.getByLabel('Password').fill(ACCOUNTS.customer.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(/not an admin account/i)).toBeVisible();
  });
});
