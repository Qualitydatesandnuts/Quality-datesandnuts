import fs from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { api, closeDb, db, firstProduct, login, mockFail, mockPayment, placeOrder, signWebhook } from '../support/client.mjs';
import { TEST_PHONE } from '../support/config.mjs';

const LOG = 'tests/.tmp-data/api.log';
const orderRow = async (n) => (await db().query('SELECT * FROM orders WHERE order_number = $1', [n])).rows[0];
// Messages are logged (not sent) because WhatsApp/SMTP are not configured in tests
const customerConfirmations = (_phone, before) => fs.readFileSync(LOG).subarray(before).toString('utf8').split('Payment received — your order is confirmed').length - 1;
const logSize = () => fs.statSync(LOG).size;

const verify = (order, pay, over = {}) => api('/api/payments/verify', {
  method: 'POST',
  body: { orderNumber: order.orderNumber, razorpayOrderId: order.payment.razorpayOrderId, razorpayPaymentId: pay.paymentId, razorpaySignature: pay.signature, ...over },
});
const webhook = (body, sig) => {
  const s = signWebhook(body);
  return api('/api/payments/webhook', { method: 'POST', raw: s.raw, headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig ?? s.signature } });
};

afterAll(closeDb);

describe('online payment (Razorpay)', () => {
  it('order comes back with a Razorpay order to pay for the exact total', async () => {
    const r = await placeOrder();
    expect(r.status).toBe(200);
    expect(r.data.payment).toMatchObject({ razorpayOrderId: expect.stringMatching(/^order_mock_/), amount: r.data.total * 100, keyId: 'rzp_test_mockkey' });
  });

  it('a genuine captured payment marks the order paid and sends ONE confirmation', async () => {
    const before = logSize();
    const order = (await placeOrder()).data;
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100 });
    const r = await verify(order, pay);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ ok: true, status: 'paid', orderNumber: order.orderNumber });
    expect((await orderRow(order.orderNumber)).payment_status).toBe('paid');
    // repeat the callback + a webhook for the same payment: still one confirmation
    await verify(order, pay);
    await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: pay.paymentId, order_id: order.payment.razorpayOrderId, amount: order.total * 100, currency: 'INR', status: 'captured' } } } });
    await new Promise((r) => setTimeout(r, 300));
    expect(customerConfirmations(TEST_PHONE, before)).toBe(1);
  });

  it('forged signature is rejected and the order stays unpaid', async () => {
    const order = (await placeOrder()).data;
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100 });
    const r = await verify(order, { ...pay, signature: 'f'.repeat(64) });
    expect(r.status).toBe(400);
    expect((await orderRow(order.orderNumber)).payment_status).toBe('awaiting_payment');
  });

  it('a valid payment for a DIFFERENT order cannot be reused', async () => {
    const a = (await placeOrder()).data;
    const b = (await placeOrder()).data;
    const payA = await mockPayment({ orderId: a.payment.razorpayOrderId, amount: a.total * 100 });
    const r = await verify(b, payA, { razorpayOrderId: a.payment.razorpayOrderId });
    expect(r.status).toBe(400);
    expect((await orderRow(b.orderNumber)).payment_status).not.toBe('paid');
  });

  it('underpayment is rejected', async () => {
    const order = (await placeOrder()).data;
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: 100 });
    expect((await verify(order, pay)).status).toBe(400);
    expect((await orderRow(order.orderNumber)).payment_status).not.toBe('paid');
  });

  it('authorized-but-not-captured is reported as processing, not paid', async () => {
    const order = (await placeOrder()).data;
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100, status: 'authorized' });
    const r = await verify(order, pay);
    expect(r.data.status).toBe('processing');
    expect((await orderRow(order.orderNumber)).payment_status).not.toBe('paid');
  });

  it('failed payment is rejected', async () => {
    const order = (await placeOrder()).data;
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100, status: 'failed' });
    expect((await verify(order, pay)).status).toBe(400);
  });

  it('Razorpay outage during verify gives a clear 502 and leaves the order unpaid', async () => {
    const order = (await placeOrder()).data;
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100 });
    await mockFail({ payments: true });
    try {
      const r = await verify(order, pay);
      expect(r.status).toBe(502);
      expect((await orderRow(order.orderNumber)).payment_status).not.toBe('paid');
    } finally {
      await mockFail({ payments: false });
    }
  });

  it('Razorpay outage when placing an order still saves it, unpaid, with no payment widget', async () => {
    await mockFail({ orders: true });
    try {
      const r = await placeOrder();
      expect(r.status).toBe(200);
      expect(r.data.payment).toBeNull();
      expect((await orderRow(r.data.orderNumber)).payment_status).toBe('awaiting_payment');
    } finally {
      await mockFail({ orders: false });
    }
  });

  it('verify for an unknown order is a 404', async () => {
    const r = await api('/api/payments/verify', { method: 'POST', body: { orderNumber: 'QDN000000XXXXXX', razorpayOrderId: 'x', razorpayPaymentId: 'y', razorpaySignature: 'z' } });
    expect(r.status).toBe(404);
  });

  it('retry gives a fresh Razorpay order; once paid, retry says paid', async () => {
    const order = (await placeOrder()).data;
    const retry = await api('/api/payments/retry', { method: 'POST', body: { orderNumber: order.orderNumber, phone: TEST_PHONE } });
    expect(retry.status).toBe(200);
    expect(retry.data.payment.razorpayOrderId).not.toBe(order.payment.razorpayOrderId);
    const pay = await mockPayment({ orderId: retry.data.payment.razorpayOrderId, amount: order.total * 100 });
    expect((await verify({ ...order, payment: retry.data.payment }, pay)).data.status).toBe('paid');
    const again = await api('/api/payments/retry', { method: 'POST', body: { orderNumber: order.orderNumber, phone: TEST_PHONE } });
    expect(again.data.paid).toBe(true);
  });

  it('retry needs the right phone', async () => {
    const order = (await placeOrder()).data;
    expect((await api('/api/payments/retry', { method: 'POST', body: { orderNumber: order.orderNumber, phone: '9999999999' } })).status).toBe(404);
  });
});

describe('Razorpay webhook', () => {
  it('confirms a payment when the customer never came back', async () => {
    const order = (await placeOrder()).data;
    const r = await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh_1' + Date.now(), order_id: order.payment.razorpayOrderId, amount: order.total * 100, currency: 'INR', status: 'captured' } } } });
    expect(r.status).toBe(200);
    expect((await orderRow(order.orderNumber)).payment_status).toBe('paid');
  });

  it('order.paid event finds the order by receipt', async () => {
    const order = (await placeOrder()).data;
    const r = await webhook({ event: 'order.paid', payload: {
      order: { entity: { id: order.payment.razorpayOrderId, receipt: order.orderNumber } },
      payment: { entity: { id: 'pay_wh_2' + Date.now(), order_id: order.payment.razorpayOrderId, amount: order.total * 100, currency: 'INR', status: 'captured' } },
    } });
    expect(r.status).toBe(200);
    expect((await orderRow(order.orderNumber)).payment_status).toBe('paid');
  });

  it('bad signature is refused', async () => {
    const order = (await placeOrder()).data;
    const r = await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'p', order_id: order.payment.razorpayOrderId, amount: order.total * 100, status: 'captured' } } } }, 'nope');
    expect(r.status).toBe(400);
    expect((await orderRow(order.orderNumber)).payment_status).not.toBe('paid');
  });

  it('other events are acknowledged and ignored', async () => {
    const r = await webhook({ event: 'refund.created', payload: {} });
    expect(r.status).toBe(200);
    expect(r.data.ignored).toBe('refund.created');
  });
});

describe('direct UPI payment', () => {
  it('customer submits a UTR, staff confirms, customer gets the confirmation', async () => {
    const before = logSize();
    const order = (await placeOrder({ paymentMethod: 'upi-direct' })).data;
    expect(order.payment).toBeNull();
    expect((await api('/api/payments/upi-claim', { method: 'POST', body: { orderNumber: order.orderNumber, phone: TEST_PHONE, utr: '123' } })).status).toBe(400);
    const claim = await api('/api/payments/upi-claim', { method: 'POST', body: { orderNumber: order.orderNumber, phone: TEST_PHONE, utr: '412345678901' } });
    expect(claim.data.status).toBe('claimed');
    const row = await orderRow(order.orderNumber);
    const r = await api(`/api/admin/orders/${row.id}`, { method: 'PATCH', token: await login('staff'), body: { paymentStatus: 'paid' } });
    expect(r.status).toBe(200);
    expect((await orderRow(order.orderNumber)).payment_status).toBe('paid');
    await new Promise((r) => setTimeout(r, 300));
    expect(customerConfirmations(TEST_PHONE, before)).toBe(1);
  });

  it('UTR claim needs the right phone', async () => {
    const order = (await placeOrder({ paymentMethod: 'upi-direct' })).data;
    expect((await api('/api/payments/upi-claim', { method: 'POST', body: { orderNumber: order.orderNumber, phone: '9999999999', utr: '412345678901' } })).status).toBe(404);
  });
});

describe('loyalty points, referrals and cancellations', () => {
  const points = async () => (await db().query("SELECT points FROM users WHERE email = 'test-customer@qdn.test'")).rows[0].points;

  it('points are earned only once the order is paid', async () => {
    const token = await login('customer');
    const before = await points();
    const order = (await placeOrder({ token })).data;
    expect(order.pointsEarned).toBeGreaterThan(0);
    expect(await points()).toBe(before); // nothing for an unpaid order
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100 });
    await verify(order, pay);
    expect(await points()).toBe(before + order.pointsEarned);
  });

  it('cancelling an unpaid order returns its stock and redeemed points', async () => {
    const token = await login('customer');
    await db().query("UPDATE users SET points = 500 WHERE email = 'test-customer@qdn.test'");
    const p = await firstProduct();
    const stockBefore = p.stock;
    const order = (await placeOrder({ token, items: [{ id: p.id, quantity: 3 }], redeemPoints: 50 })).data;
    expect(order.pointsRedeemed).toBe(50);
    expect(await points()).toBe(450);
    const row = await orderRow(order.orderNumber);
    await api(`/api/admin/orders/${row.id}`, { method: 'PATCH', token: await login('staff'), body: { status: 'cancelled' } });
    expect((await db().query('SELECT stock FROM products WHERE id = $1', [p.id])).rows[0].stock).toBe(stockBefore);
    expect(await points()).toBe(500);
    // cancelling twice must not hand stock/points back twice
    await api(`/api/admin/orders/${row.id}`, { method: 'PATCH', token: await login('staff'), body: { status: 'cancelled' } });
    expect((await db().query('SELECT stock FROM products WHERE id = $1', [p.id])).rows[0].stock).toBe(stockBefore);
    expect(await points()).toBe(500);
  });

  it('cancelling a paid order takes back the points it earned', async () => {
    const token = await login('customer');
    const before = await points();
    const order = (await placeOrder({ token })).data;
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100 });
    await verify(order, pay);
    const row = await orderRow(order.orderNumber);
    await api(`/api/admin/orders/${row.id}`, { method: 'PATCH', token: await login('staff'), body: { status: 'cancelled' } });
    expect(await points()).toBe(before);
  });

  it('referrer bonus is paid only when the referred order is paid', async () => {
    const referrer = (await db().query("SELECT id, points FROM users WHERE email = 'test-staff@qdn.test'")).rows[0];
    await db().query("UPDATE users SET referral_code = 'QDNREFTEST1' WHERE id = $1", [referrer.id]);
    const order = (await placeOrder({ referralCode: 'qdnreftest1' })).data;
    expect(order.discount).toBeGreaterThan(0);
    const mid = (await db().query('SELECT points FROM users WHERE id = $1', [referrer.id])).rows[0].points;
    expect(mid).toBe(referrer.points);
    const pay = await mockPayment({ orderId: order.payment.razorpayOrderId, amount: order.total * 100 });
    await verify(order, pay);
    const after = (await db().query('SELECT points FROM users WHERE id = $1', [referrer.id])).rows[0].points;
    expect(after).toBe(referrer.points + 50);
  });

  it('invalid status change is refused without touching anything else', async () => {
    const order = (await placeOrder()).data;
    const row = await orderRow(order.orderNumber);
    const r = await api(`/api/admin/orders/${row.id}`, { method: 'PATCH', token: await login('staff'), body: { status: 'teleported', trackingNumber: 'SHOULD-NOT-SAVE' } });
    expect(r.status).toBe(400);
    expect((await orderRow(order.orderNumber)).tracking_number || '').not.toBe('SHOULD-NOT-SAVE');
  });

  it('status updates and tracking number are saved', async () => {
    const order = (await placeOrder()).data;
    const row = await orderRow(order.orderNumber);
    const token = await login('staff');
    expect((await api(`/api/admin/orders/${row.id}`, { method: 'PATCH', token, body: { status: 'shipped', trackingNumber: 'AWB123', courier: 'Delhivery' } })).status).toBe(200);
    const fresh = await orderRow(order.orderNumber);
    expect(fresh).toMatchObject({ status: 'shipped', tracking_number: 'AWB123', courier: 'Delhivery' });
    const tracked = await api(`/api/orders/track?orderNumber=${order.orderNumber}&phone=${TEST_PHONE}`);
    expect(tracked.data.status).toBe('shipped');
  });
});
