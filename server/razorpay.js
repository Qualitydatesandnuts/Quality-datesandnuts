import crypto from 'node:crypto';

// Razorpay via plain REST — no SDK needed.
// Configure RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET to enable online payments.

// Overridable so automated tests can point at a local fake instead of Razorpay
const API_BASE = () => process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com';

const keyId = () => process.env.RAZORPAY_KEY_ID || '';
const keySecret = () => process.env.RAZORPAY_KEY_SECRET || '';

export const razorpayEnabled = () => !!(keyId() && keySecret());

export async function createRazorpayOrder(amountPaise, receipt) {
  const auth = Buffer.from(`${keyId()}:${keySecret()}`).toString('base64');
  const res = await fetch(`${API_BASE()}/v1/orders`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt }),
  });
  if (!res.ok) throw new Error(`Razorpay order failed: ${await res.text()}`);
  return res.json(); // { id, amount, currency, ... }
}

export function verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, signature) {
  const expected = crypto
    .createHmac('sha256', keySecret())
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
  return expected.length === signature?.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

// Ask Razorpay directly what happened to a payment (status, amount, order).
export async function fetchRazorpayPayment(paymentId) {
  const auth = Buffer.from(`${keyId()}:${keySecret()}`).toString('base64');
  const res = await fetch(`${API_BASE()}/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Basic ${auth}` },
  });
  if (!res.ok) throw new Error(`Razorpay payment lookup failed: ${await res.text()}`);
  return res.json(); // { id, order_id, amount, status: created|authorized|captured|refunded|failed, ... }
}

// Webhooks are signed with the webhook secret set in the Razorpay dashboard
// (Settings → Webhooks), which is different from the API key secret.
export const razorpayWebhookEnabled = () => !!process.env.RAZORPAY_WEBHOOK_SECRET;

export function verifyRazorpayWebhook(rawBody, signature) {
  if (!rawBody || !signature) return false;
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET || '').update(rawBody).digest('hex');
  return expected.length === signature.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export const razorpayKeyId = keyId;
