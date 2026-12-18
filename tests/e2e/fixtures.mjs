// Shared Playwright setup: skip the WhatsApp pop-up, record console errors and
// failed API calls, and stand in for Razorpay's checkout widget.
import { test as base, expect } from '@playwright/test';
import { mockPayment } from '../support/client.mjs';

export const test = base.extend({
  // 'pay' (default) completes the payment, 'dismiss' closes the widget unpaid
  razorpay: [{ mode: 'pay' }, { option: true }],
  problems: async ({ page }, use) => {
    const problems = [];
    page.on('console', (m) => {
      if (m.type() === 'error' && !/favicon|googletagmanager|facebook|connect\.facebook|ERR_BLOCKED/i.test(m.text())) problems.push(`console: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
    page.on('response', (r) => {
      if (r.url().includes('/api/') && r.status() >= 500) problems.push(`API ${r.status()} ${r.url()}`);
    });
    await use(problems);
  },
  page: async ({ page, razorpay }, use) => {
    await page.addInitScript(() => localStorage.setItem('qdn_whatsapp_optin', 'joined'));
    const control = { mode: razorpay.mode };
    await page.exposeFunction('__e2ePay', async (orderId, amount) => {
      if (control.mode !== 'pay') return null;
      const p = await mockPayment({ orderId, amount });
      return { razorpay_order_id: orderId, razorpay_payment_id: p.paymentId, razorpay_signature: p.signature };
    });
    await page.route('https://checkout.razorpay.com/**', (route) => route.fulfill({
      contentType: 'application/javascript',
      body: `window.Razorpay = function (o) {
        this.open = async function () {
          const r = await window.__e2ePay(o.order_id, o.amount);
          if (r) o.handler(r); else o.modal && o.modal.ondismiss && o.modal.ondismiss();
        };
      };`,
    }));
    page.razorpayControl = control;
    await use(page);
  },
});
export { expect };

export const BUYER = { name: 'E2E Shopper', phone: '9000000001', email: 'e2e@qdn.test', address: '7 Test Street', city: 'Kochi', pincode: '682001' };

export async function fillCheckout(page, d = BUYER) {
  await page.getByLabel('Full name').fill(d.name);
  await page.getByLabel('Phone number').fill(d.phone);
  await page.locator('main form').getByLabel('Email', { exact: true }).fill(d.email);
  await page.getByLabel('Address', { exact: true }).fill(d.address);
  await page.getByLabel('City').fill(d.city);
  const state = page.getByLabel('State');
  if (await state.count()) await state.selectOption({ index: 1 }).catch(() => {});
  await page.getByLabel('PIN code').fill(d.pincode);
}

// Adds the first in-stock product without pack sizes from the API
export async function addSimpleProductToCart(page, request) {
  const products = await (await request.get('/api/products')).json();
  const p = products.find((x) => x.stock > 5 && x.variants.length === 0) || products.find((x) => x.stock > 5);
  await page.goto(`/product/${p.slug}`);
  await page.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  return p;
}
