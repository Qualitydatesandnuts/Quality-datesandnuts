import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR, rowToProduct, getSetting, setSetting } from './db.js';
import { notifyOrderStatus, notifyAdminNewOrder, lowStockAlert, sendOrderConfirmation } from './notifications.js';
import {
  razorpayEnabled, createRazorpayOrder, verifyRazorpaySignature, razorpayKeyId,
  fetchRazorpayPayment, razorpayWebhookEnabled, verifyRazorpayWebhook,
} from './razorpay.js';
import { importSqliteOnFirstStart } from './sqlite-import.js';

// Moving from SQLite: copy the old store.db into an empty Postgres before
// anything else (including the default-admin bootstrap) writes to it.
await importSqliteOnFirstStart();

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
// Uploads live next to the database in DATA_DIR (the persistent volume on Railway),
// so they survive redeploys. Files from before this change may still sit in
// public/product/..., so those folders are kept as a read-only fallback.
const PRODUCT_UPLOADS_DIR = path.join(DATA_DIR, 'uploads', 'products');
const REVIEW_UPLOADS_DIR = path.join(DATA_DIR, 'uploads', 'reviews');
const LEGACY_PRODUCT_UPLOADS_DIR = path.join(PUBLIC_DIR, 'product', 'uploads');
const LEGACY_REVIEW_UPLOADS_DIR = path.join(PUBLIC_DIR, 'product', 'reviews');

// Files written at runtime are not part of the static frontend build, so they are
// served by the API. Map legacy /product/... paths onto the API routes.
const LEGACY_UPLOAD_PREFIXES = [
  ['/product/uploads/', '/api/uploads/'],
  ['/product/reviews/', '/api/review-photos/'],
];
function toApiUploadPath(image) {
  if (typeof image !== 'string') return image;
  for (const [from, to] of LEGACY_UPLOAD_PREFIXES) {
    if (image.startsWith(from)) return to + image.slice(from.length);
  }
  return image;
}

// One-time data fix: rewrite legacy upload paths already stored in the database
// (products, order item snapshots, review photos, blog covers).
for (const [from, to] of LEGACY_UPLOAD_PREFIXES) {
  await db.run('UPDATE products SET image = REPLACE(image, ?, ?), images = REPLACE(images, ?, ?) WHERE image LIKE ? OR images LIKE ?', from, to, from, to, `%${from}%`, `%${from}%`);
  await db.run('UPDATE orders SET items = REPLACE(items, ?, ?) WHERE items LIKE ?', from, to, `%${from}%`);
  await db.run('UPDATE reviews SET image = REPLACE(image, ?, ?) WHERE image LIKE ?', from, to, `${from}%`);
  await db.run('UPDATE blog_posts SET image = REPLACE(image, ?, ?) WHERE image LIKE ?', from, to, `${from}%`);
}

const app = express();
const PORT = process.env.PORT || 4000;
// Signs login tokens. Never fall back to a value written in the code (anyone
// could forge an admin login with it): use JWT_SECRET, or a random secret
// generated once and kept in the database.
let SECRET = process.env.JWT_SECRET;
if (!SECRET) {
  SECRET = await getSetting('jwt_secret');
  if (!SECRET) {
    SECRET = crypto.randomBytes(32).toString('hex');
    await setSetting('jwt_secret', SECRET);
    console.warn('JWT_SECRET is not set — generated a random signing secret and saved it in the database. Existing logins must sign in again once.');
  }
}
const FREE_SHIPPING_ABOVE = 999;
const SHIPPING_FEE = 49;

app.use(cors());
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  });
  next();
});
app.use(express.json({
  limit: '15mb', // product images arrive as base64 data URLs
  // Razorpay webhook signatures are computed over the exact bytes received
  verify: (req, _res, buf) => { if (req.originalUrl === '/api/payments/webhook') req.rawBody = buf; },
}));
// Uploaded files are images only: forbid scripts in them (an uploaded SVG could
// otherwise run JavaScript on the store's own domain).
const uploadOpts = (extra = {}) => ({
  index: false,
  ...extra,
  setHeaders: (res) => res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"),
});
app.use('/api/uploads', express.static(PRODUCT_UPLOADS_DIR, uploadOpts()));
app.use('/api/uploads', express.static(LEGACY_PRODUCT_UPLOADS_DIR, uploadOpts({ fallthrough: false })));
app.use('/api/review-photos', express.static(REVIEW_UPLOADS_DIR, uploadOpts()));
app.use('/api/review-photos', express.static(LEGACY_REVIEW_UPLOADS_DIR, uploadOpts({ fallthrough: false })));

// ---------- input helpers ----------
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const digitsOf = (v) => String(v ?? '').replace(/\D/g, '');
// Phones are stored as typed ("+91 98765 43210"); compare on the last 10 digits
const PHONE_MATCH_SQL = "right(regexp_replace(customer_phone, '\\D', '', 'g'), 10) = right(?, 10)";
const validPhone = (v) => { const d = digitsOf(v); return d.length >= 10 && d.length <= 13; };

// ---------- auth helpers (scrypt + HMAC token, no extra deps) ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  return hash.length === check.length && crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex'));
}
function signToken(userId) {
  const payload = `${userId}.${Date.now() + 1000 * 60 * 60 * 24 * 30}`; // 30 days
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userId, expiry, sig] = parts;
  const expected = crypto.createHmac('sha256', SECRET).update(`${userId}.${expiry}`).digest('hex');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  if (Date.now() > Number(expiry)) return null;
  return Number(userId);
}
async function authUser(req) {
  const header = req.headers.authorization || '';
  const userId = verifyToken(header.replace('Bearer ', ''));
  if (!userId) return null;
  return await db.get('SELECT id, name, email, phone, role FROM users WHERE id = ?', userId) || null;
}

async function requireAdmin(req, res, next) {
  const user = await authUser(req);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  req.admin = user;
  next();
}

// Staff can handle day-to-day fulfilment (orders, reviews); everything else stays admin-only
async function requireStaff(req, res, next) {
  const user = await authUser(req);
  if (!user || !['admin', 'staff'].includes(user.role)) return res.status(403).json({ error: 'Staff access required' });
  req.admin = user;
  next();
}

async function ensureReferralCode(userId) {
  const user = await db.get('SELECT referral_code FROM users WHERE id = ?', userId);
  if (user?.referral_code) return user.referral_code;
  const code = `QDNREF${userId}${crypto.randomInt(100, 999)}`;
  await db.run('UPDATE users SET referral_code = ? WHERE id = ?', code, userId);
  return code;
}

// Bootstrap a default admin account on first run (change the password immediately)
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@qualitydatesandnuts.com';
if (!await db.get("SELECT id FROM users WHERE role = 'admin'")) {
  // No guessable default: use ADMIN_PASSWORD, or a random one printed once below
  const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  await db.run('INSERT INTO users (name, email, phone, password_hash, role) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING', 'Store Admin', ADMIN_EMAIL, '', hashPassword(pw), 'admin');
  console.log(`Bootstrapped admin account: ${ADMIN_EMAIL} / ${pw}`);
}

// ---------- products ----------
function productWithPublicImagePaths(row) {
  const product = rowToProduct(row);
  if (!product) return product;
  return {
    ...product,
    image: toApiUploadPath(product.image),
    images: (Array.isArray(product.images) ? product.images : [])
      .filter((image) => typeof image === 'string' && image)
      .map(toApiUploadPath),
  };
}

app.get('/api/products', async (req, res) => {
  const { category, search, sort, featured } = req.query;
  let sql = 'SELECT * FROM products WHERE 1=1';
  const params = [];
  if (category && category !== 'All') { sql += ' AND category = ?'; params.push(category); }
  if (featured === 'true') { sql += ' AND featured = 1'; }
  if (search) { sql += ' AND (name ILIKE ? OR category ILIKE ? OR description ILIKE ?)'; const q = `%${search}%`; params.push(q, q, q); }
  if (sort === 'price-asc') sql += ' ORDER BY price ASC, id';
  else if (sort === 'price-desc') sql += ' ORDER BY price DESC, id';
  else if (sort === 'rating') sql += ' ORDER BY rating DESC, id';
  else sql += ' ORDER BY featured DESC, review_count DESC, id';
  res.json((await db.all(sql, ...params)).map(productWithPublicImagePaths));
});

app.get('/api/categories', async (_req, res) => {
  const rows = await db.all('SELECT category, COUNT(*) as count FROM products GROUP BY category ORDER BY count DESC, category');
  res.json(rows);
});

// "Frequently bought together": products that co-occur with this one in real orders
async function frequentlyBoughtWith(productId, limit = 4) {
  const counts = {};
  for (const row of await db.all("SELECT items FROM orders WHERE status != 'cancelled'")) {
    const items = JSON.parse(row.items);
    if (!items.some((i) => i.id === productId)) continue;
    for (const i of items) {
      if (i.id !== productId) counts[i.id] = (counts[i.id] || 0) + 1;
    }
  }
  const ids = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => Number(id));
  if (!ids.length) return [];
  const rows = await db.all('SELECT * FROM products WHERE id = ANY(?::int[])', ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter(Boolean).map(productWithPublicImagePaths);
}

app.get('/api/products/:slug', async (req, res) => {
  const row = await db.get('SELECT * FROM products WHERE slug = ?', req.params.slug);
  if (!row) return res.status(404).json({ error: 'Product not found' });
  const product = productWithPublicImagePaths(row);
  const boughtTogether = await frequentlyBoughtWith(row.id);
  const related = (await db.all('SELECT * FROM products WHERE category = ? AND id != ? LIMIT 4', row.category, row.id)).map(productWithPublicImagePaths);
  const reviews = await db.all('SELECT id, name, rating, comment, image, verified, created_at FROM reviews WHERE product_id = ? ORDER BY verified DESC, id DESC LIMIT 20', row.id);
  res.json({ product, related, boughtTogether, reviews });
});

app.post('/api/reviews', async (req, res) => {
  const { productId, name, rating, comment, imageDataUrl, orderNumber } = req.body || {};
  if (!productId || !name || !rating) return res.status(400).json({ error: 'productId, name and rating are required' });
  const stars = Math.round(Number(rating));
  if (!Number.isFinite(stars) || stars < 1 || stars > 5) return res.status(400).json({ error: 'rating must be a number from 1 to 5' });
  if (!await db.get('SELECT id FROM products WHERE id = ?', productId)) return res.status(404).json({ error: 'Product not found' });

  // Optional photo, saved alongside product uploads
  let image = '';
  if (imageDataUrl) {
    const match = /^data:image\/(png|jpe?g|webp);base64,(.+)$/.exec(imageDataUrl);
    if (match) {
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length <= 4 * 1024 * 1024) {
        fs.mkdirSync(REVIEW_UPLOADS_DIR, { recursive: true });
        const file = `review-${Date.now()}.${match[1] === 'jpeg' ? 'jpg' : match[1]}`;
        fs.writeFileSync(path.join(REVIEW_UPLOADS_DIR, file), buffer);
        image = `/api/review-photos/${file}`;
      }
    }
  }

  // Verified purchase: the given order number contains this product
  let verified = 0;
  if (orderNumber) {
    const order = await db.get('SELECT items FROM orders WHERE order_number = ?', String(orderNumber).toUpperCase().trim());
    if (order && JSON.parse(order.items).some((i) => i.id === Number(productId))) verified = 1;
  }

  await db.run('INSERT INTO reviews (product_id, name, rating, comment, image, verified) VALUES (?, ?, ?, ?, ?, ?)', productId, String(name).slice(0, 60), stars, String(comment || '').slice(0, 1000), image, verified);
  const agg = await db.get('SELECT AVG(rating) as avg, COUNT(*) as count FROM reviews WHERE product_id = ?', productId);
  await db.run('UPDATE products SET rating = ?, review_count = ? WHERE id = ?', Math.round(agg.avg * 10) / 10, agg.count, productId);
  res.json({ ok: true });
});

// ---------- auth ----------
app.post('/api/auth/register', async (req, res) => {
  const { name, email, phone, password } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required' });
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (!EMAIL_RE.test(String(email).trim())) return res.status(400).json({ error: 'Please enter a valid email address' });
  const cleanName = String(name).trim().slice(0, 80);
  const cleanEmail = String(email).trim().toLowerCase();
  const existing = await db.get('SELECT id FROM users WHERE email = ?', cleanEmail);
  if (existing) return res.status(409).json({ error: 'An account with this email already exists' });
  const cleanPhone = String(phone || '').trim().slice(0, 20);
  const { id } = await db.get('INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?) RETURNING id', cleanName, cleanEmail, cleanPhone, hashPassword(password));
  res.json({ token: signToken(id), user: { id, name: cleanName, email: cleanEmail, phone: cleanPhone } });
});

// Brute-force protection: 10 wrong passwords for the same email from the same
// address locks that pair out for 15 minutes. Other accounts are unaffected.
const LOGIN_MAX_FAILS = 10;
const LOGIN_LOCK_MS = 15 * 60_000;
const loginFails = new Map(); // `${ip}|${email}` -> { count, first }
setInterval(() => {
  const cutoff = Date.now() - LOGIN_LOCK_MS;
  for (const [k, v] of loginFails) if (v.first < cutoff) loginFails.delete(k);
}, 60_000).unref();

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const key = `${req.ip}|${cleanEmail}`;
  const fails = loginFails.get(key);
  if (fails && fails.count >= LOGIN_MAX_FAILS && Date.now() - fails.first < LOGIN_LOCK_MS) {
    return res.status(429).json({ error: 'Too many failed attempts. Please wait 15 minutes and try again.' });
  }
  const user = await db.get('SELECT * FROM users WHERE email = ?', cleanEmail);
  if (!user || !verifyPassword(password, user.password_hash)) {
    if (!fails || Date.now() - fails.first >= LOGIN_LOCK_MS) loginFails.set(key, { count: 1, first: Date.now() });
    else fails.count += 1;
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  loginFails.delete(key);
  res.json({ token: signToken(user.id), user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role } });
});

app.get('/api/auth/me', async (req, res) => {
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  const extra = await db.get('SELECT points FROM users WHERE id = ?', user.id);
  res.json({ user: { ...user, points: extra?.points || 0, referralCode: await ensureReferralCode(user.id) } });
});

// ---------- coupons ----------
app.post('/api/coupons/validate', async (req, res) => {
  const { code, subtotal } = req.body || {};
  const coupon = await db.get('SELECT * FROM coupons WHERE code = ? AND active = 1', String(code || '').toUpperCase());
  if (!coupon) return res.status(404).json({ error: 'Invalid coupon code' });
  if ((subtotal || 0) < coupon.min_order) return res.status(400).json({ error: `This coupon needs a minimum order of ₹${coupon.min_order}` });
  res.json({ code: coupon.code, percent: coupon.percent });
});

// ---------- orders ----------
const POINTS_EARN_PER_RUPEES = 10; // 1 point per ₹10 spent
const MAX_POINTS_SHARE = 0.2; // points can cover at most 20% of the subtotal
const REFERRAL_DISCOUNT_PERCENT = 5;
const REFERRER_BONUS_POINTS = 50;

// Customers identify their order by order ID + the phone they ordered with,
// however they type it (+91, spaces, dashes).
async function findOrderForCustomer(orderNumber, phone) {
  const digits = digitsOf(phone);
  if (digits.length < 10) return null;
  return db.get(`SELECT * FROM orders WHERE order_number = ? AND ${PHONE_MATCH_SQL}`, String(orderNumber || '').trim().toUpperCase(), digits);
}

// ---------- order IDs & payment confirmation ----------
// Order IDs look like QDN251218K7P2XM: date + 6 random characters, skipping
// look-alikes (0/O, 1/I) so they are easy to read out over the phone.
const ORDER_ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newOrderNumber() {
  const date = new Date().toISOString().slice(2, 10).replaceAll('-', '');
  let rand = '';
  for (let i = 0; i < 6; i++) rand += ORDER_ID_CHARS[crypto.randomInt(ORDER_ID_CHARS.length)];
  return `QDN${date}${rand}`;
}

// What is wrong with a Razorpay payment for this order, if anything.
// Returns null when it is fully paid, 'pending' when approved but not yet captured.
function paymentProblem(payment, order, razorpayOrderId) {
  if (!payment) return 'no payment in response';
  if (razorpayOrderId && payment.order_id !== razorpayOrderId) return `payment belongs to ${payment.order_id}`;
  if (payment.currency && payment.currency !== 'INR') return `currency ${payment.currency}`;
  if (Number(payment.amount) !== Math.round(order.total * 100)) return `amount ${payment.amount} ≠ ${order.total * 100}`;
  if (payment.status === 'authorized') return 'pending';
  if (payment.status !== 'captured') return `status ${payment.status}`;
  return null;
}

// Marks an order paid and sends the customer's confirmation, exactly once:
// the browser callback, the webhook and staff approval can all race here, and
// only the call that flips the row to 'paid' sends anything.
// Loyalty points and the referrer's bonus are paid out here too, once the
// money is in, rather than when the (possibly never-paid) order was placed.
async function confirmOrderPayment(orderNumber, paymentRef, { alertAdmin = true } = {}) {
  const order = await db.transaction(async (tx) => {
    const { rows } = await tx.run(
      `UPDATE orders SET payment_status = 'paid', payment_id = COALESCE(?, payment_id)
       WHERE order_number = ? AND payment_status <> 'paid' AND status <> 'cancelled' RETURNING *`,
      paymentRef || null, orderNumber
    );
    const paid = rows[0];
    if (!paid) return null; // already confirmed (or cancelled) by someone else
    if (!paid.points_credited) {
      if (paid.user_id && paid.points_earned) {
        await tx.run('UPDATE users SET points = points + ? WHERE id = ?', paid.points_earned, paid.user_id);
      }
      if (paid.referral_code) {
        await tx.run('UPDATE users SET points = points + ? WHERE referral_code = ?', REFERRER_BONUS_POINTS, paid.referral_code);
      }
      await tx.run('UPDATE orders SET points_credited = 1 WHERE id = ?', paid.id);
    }
    return paid;
  });
  if (!order) return false;
  sendOrderConfirmation(order).catch((err) => console.error('[order confirmation]', err.message));
  if (alertAdmin) notifyAdminNewOrder(order).catch(() => {});
  return true;
}

// Cancelling an order gives back what it held, exactly once: its stock, the
// points the customer redeemed on it, and any points it already paid out.
async function releaseCancelledOrder(orderId) {
  await db.transaction(async (tx) => {
    const { rows } = await tx.run(
      'UPDATE orders SET stock_released = 1 WHERE id = ? AND stock_released = 0 RETURNING *', orderId
    );
    const o = rows[0];
    if (!o) return; // already released
    for (const i of JSON.parse(o.items)) {
      await tx.run('UPDATE products SET stock = stock + ? WHERE id = ?', i.quantity, i.id);
    }
    if (o.user_id) {
      const takeBack = o.points_credited ? o.points_earned : 0;
      await tx.run('UPDATE users SET points = GREATEST(0, points + ? - ?) WHERE id = ?', o.points_redeemed || 0, takeBack || 0, o.user_id);
    }
    if (o.referral_code && o.points_credited) {
      await tx.run('UPDATE users SET points = GREATEST(0, points - ?) WHERE referral_code = ?', REFERRER_BONUS_POINTS, o.referral_code);
    }
  });
}

app.post('/api/orders', async (req, res) => {
  const { customer, items, couponCode, paymentMethod, redeemPoints, referralCode } = req.body || {};
  if (!customer?.name || !customer?.phone || !customer?.address || !customer?.city || !customer?.pincode) {
    return res.status(400).json({ error: 'Missing delivery details' });
  }
  if (!validPhone(customer.phone)) return res.status(400).json({ error: 'Please enter a valid 10-digit phone number' });
  if (!/^\d{6}$/.test(String(customer.pincode).trim())) return res.status(400).json({ error: 'Please enter a valid 6-digit PIN code' });
  if (customer.email && !EMAIL_RE.test(String(customer.email).trim())) return res.status(400).json({ error: 'Please enter a valid email address' });
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Cart is empty' });
  if (items.length > 50) return res.status(400).json({ error: 'Too many items in one order' });
  const clip = (v, n) => String(v ?? '').trim().slice(0, n);
  const c = {
    name: clip(customer.name, 80), email: clip(customer.email, 120).toLowerCase(), phone: clip(customer.phone, 20),
    address: clip(customer.address, 300), landmark: clip(customer.landmark, 120), city: clip(customer.city, 60),
    state: clip(customer.state, 60), pincode: clip(customer.pincode, 6),
  };

  // Re-price everything server-side — never trust client totals
  const priced = [];
  for (const item of items) {
    const row = await db.get('SELECT * FROM products WHERE id = ?', item.id);
    if (!row) return res.status(400).json({ error: `Product ${item.id} no longer exists` });
    const qty = Math.max(1, Math.min(50, Number(item.quantity) || 1));
    if (row.stock < qty) return res.status(400).json({ error: `${row.name} has only ${row.stock} left in stock` });

    // Variant pricing: a variant label must match one defined on the product
    let price = row.price;
    let weight = row.weight;
    if (item.variant) {
      const variants = JSON.parse(row.variants || '[]');
      const v = variants.find((x) => x.label === item.variant);
      if (!v) return res.status(400).json({ error: `${row.name} has no "${item.variant}" option` });
      price = v.price;
      weight = v.label;
    }
    priced.push({ id: row.id, slug: row.slug, name: row.name, weight, variant: item.variant || '', image: toApiUploadPath(row.image), price, quantity: qty });
  }
  const subtotal = priced.reduce((s, i) => s + i.price * i.quantity, 0);

  let discount = 0; let appliedCoupon = '';
  if (couponCode) {
    const coupon = await db.get('SELECT * FROM coupons WHERE code = ? AND active = 1', String(couponCode).toUpperCase());
    if (coupon && subtotal >= coupon.min_order) {
      discount = Math.round(subtotal * coupon.percent / 100);
      appliedCoupon = coupon.code;
    }
  }

  // Referral: valid code from another user, only when no coupon is applied
  let usedReferral = '';
  if (!appliedCoupon && referralCode) {
    const referrer = await db.get('SELECT id FROM users WHERE referral_code = ?', String(referralCode).toUpperCase().trim());
    const user = await authUser(req);
    if (referrer && referrer.id !== user?.id) {
      discount += Math.round(subtotal * REFERRAL_DISCOUNT_PERCENT / 100);
      usedReferral = String(referralCode).toUpperCase().trim();
    }
  }

  // Loyalty: signed-in customers can redeem points (1 point = ₹1, capped)
  const user = await authUser(req);
  let pointsRedeemed = 0;
  if (user && redeemPoints) {
    const balance = (await db.get('SELECT points FROM users WHERE id = ?', user.id))?.points || 0;
    pointsRedeemed = Math.min(balance, Math.floor(subtotal * MAX_POINTS_SHARE), Math.max(0, Math.floor(Number(redeemPoints))));
    discount += pointsRedeemed;
  }

  const shipping = subtotal - discount >= FREE_SHIPPING_ABOVE ? 0 : SHIPPING_FEE;
  const total = Math.max(1, subtotal - discount + shipping);
  const pointsEarned = user ? Math.floor(total / POINTS_EARN_PER_RUPEES) : 0;

  // Two ways to pay, both before dispatch: Razorpay gateway, or direct UPI/bank
  // transfer to the store's own account (0% fees, verified manually by staff).
  const method = paymentMethod === 'upi-direct' ? 'upi-direct' : 'online';
  const paymentStatus = 'awaiting_payment';

  // Order, stock, points and cart recovery are written together: if any step
  // fails (e.g. someone else bought the last unit meanwhile) nothing is saved.
  const OUT_OF_STOCK = Symbol('out-of-stock');
  let orderNumber;
  for (let attempt = 1; ; attempt++) {
    orderNumber = newOrderNumber();
    try {
      await db.transaction(async (tx) => {
        await tx.run(`INSERT INTO orders
          (order_number, user_id, customer_name, customer_email, customer_phone, address, landmark, city, state, pincode, items, subtotal, discount, coupon_code, shipping, total, payment_method, payment_status, points_earned, points_redeemed, referral_code, points_credited)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`, orderNumber, user?.id ?? null, c.name, c.email, c.phone, c.address, c.landmark, c.city, c.state, c.pincode, JSON.stringify(priced), subtotal, discount, appliedCoupon, shipping, total, method, paymentStatus, pointsEarned, pointsRedeemed, usedReferral);

        for (const i of priced) {
          const { changes } = await tx.run('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?', i.quantity, i.id, i.quantity);
          if (changes === 0) throw Object.assign(new Error(`${i.name} just went out of stock`), { code: OUT_OF_STOCK });
        }

        // Redeemed points are held now (given back if the order is cancelled).
        // Earned points and the referrer's bonus are paid when the payment is verified.
        if (user && pointsRedeemed) {
          const { changes } = await tx.run('UPDATE users SET points = points - ? WHERE id = ? AND points >= ?', pointsRedeemed, user.id, pointsRedeemed);
          if (changes === 0) throw Object.assign(new Error('Your points balance changed — please try again'), { code: OUT_OF_STOCK });
        }

        // This cart made it through — clear any abandoned-cart record (stored by digits)
        await tx.run('UPDATE abandoned_carts SET recovered = 1 WHERE phone = ?', digitsOf(c.phone));
      });
      break;
    } catch (err) {
      if (err.code === OUT_OF_STOCK) return res.status(400).json({ error: err.message });
      // Order ID already taken (vanishingly rare) — roll back and try a fresh one
      if (err.code === '23505' && String(err.constraint || '').includes('order_number') && attempt < 5) continue;
      throw err;
    }
  }

  // For online payment, hand back a Razorpay order for the frontend widget
  let payment = null;
  if (method === 'online' && razorpayEnabled()) {
    try {
      const rzp = await createRazorpayOrder(total * 100, orderNumber);
      await db.run('UPDATE orders SET payment_id = ? WHERE order_number = ?', rzp.id, orderNumber);
      payment = { razorpayOrderId: rzp.id, amount: total * 100, keyId: razorpayKeyId() };
    } catch (err) {
      console.error('[razorpay]', err.message);
    }
  }

  const threshold = Number(await getSetting('low_stock_threshold', '10'));
  const low = (await db.all('SELECT name, weight, stock FROM products WHERE stock <= ?', threshold))
    .filter((p) => priced.some((i) => i.name === p.name));
  lowStockAlert(low).catch(() => {});

  res.json({ orderNumber, subtotal, discount, shipping, total, items: priced, pointsEarned, pointsRedeemed, payment, estimatedDelivery: new Date(Date.now() + 4 * 86400000).toDateString() });
});

// ---------- payments (Razorpay) ----------
app.get('/api/payments/config', async (_req, res) => {
  const manualNote = await getSetting('manual_payment_note');
  const upiId = await getSetting('upi_id');
  res.json({
    enabled: razorpayEnabled(),
    keyId: razorpayEnabled() ? razorpayKeyId() : '',
    directUpi: !!(manualNote || upiId),
    upiId,
    manualNote,
  });
});

// Customer submits their UPI/bank transaction reference for manual verification
app.post('/api/payments/upi-claim', async (req, res) => {
  const { orderNumber, phone, utr } = req.body || {};
  const ref = String(utr || '').trim().slice(0, 40);
  if (ref.length < 6) return res.status(400).json({ error: 'Please enter the transaction ID (UTR) from your UPI app' });
  const order = await findOrderForCustomer(orderNumber, phone);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.payment_status === 'paid') return res.json({ ok: true, status: 'paid' });
  await db.run("UPDATE orders SET payment_status = 'claimed', payment_id = ? WHERE order_number = ?", ref, order.order_number);
  res.json({ ok: true, status: 'claimed' });
});

// Browser callback after the Razorpay checkout succeeds. The order is only
// confirmed once the payment is proven genuine (signature) AND Razorpay itself
// reports the full amount as captured for this order.
app.post('/api/payments/verify', async (req, res) => {
  const { orderNumber, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};
  const order = await db.get('SELECT * FROM orders WHERE order_number = ?', String(orderNumber || '').toUpperCase());
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.payment_status === 'paid') return res.json({ ok: true, status: 'paid', orderNumber: order.order_number });
  if (order.payment_id !== razorpayOrderId) return res.status(400).json({ error: 'Order mismatch' });
  if (!verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature)) {
    return res.status(400).json({ error: 'Payment signature verification failed' });
  }

  let payment;
  try {
    payment = await fetchRazorpayPayment(razorpayPaymentId);
  } catch (err) {
    console.error('[razorpay verify]', err.message);
    return res.status(502).json({ error: 'Could not confirm the payment with Razorpay. If money was deducted, your order will be confirmed automatically.' });
  }
  const problem = paymentProblem(payment, order, razorpayOrderId);
  if (problem === 'pending') {
    // Bank approved but Razorpay hasn't captured yet — the webhook confirms it shortly
    return res.json({ ok: true, status: 'processing', orderNumber: order.order_number });
  }
  if (problem) {
    console.error(`[razorpay verify] ${order.order_number}: ${problem}`);
    return res.status(400).json({ error: 'Payment could not be verified' });
  }

  await confirmOrderPayment(order.order_number, razorpayPaymentId);
  res.json({ ok: true, status: 'paid', orderNumber: order.order_number });
});

// Server-to-server confirmation from Razorpay. Catches payments where the
// customer closed the browser before the verify call above could run.
// Set up in Razorpay Dashboard → Settings → Webhooks:
//   URL  https://<your-domain>/api/payments/webhook
//   events  payment.captured, order.paid
//   secret  same value as RAZORPAY_WEBHOOK_SECRET
app.post('/api/payments/webhook', async (req, res) => {
  if (!razorpayWebhookEnabled()) return res.status(503).json({ error: 'Webhook not configured' });
  if (!verifyRazorpayWebhook(req.rawBody, req.get('x-razorpay-signature'))) {
    return res.status(400).json({ error: 'Invalid signature' });
  }
  const { event, payload } = req.body || {};
  if (event !== 'payment.captured' && event !== 'order.paid') return res.json({ ok: true, ignored: event });

  const payment = payload?.payment?.entity;
  const rzpOrder = payload?.order?.entity;
  const rzpOrderId = payment?.order_id || rzpOrder?.id;
  // Unpaid orders store the Razorpay order id, paid ones the payment id; the
  // receipt on the Razorpay order is our own order number.
  const order = (rzpOrderId && await db.get('SELECT * FROM orders WHERE payment_id = ?', rzpOrderId))
    || (payment?.id && await db.get('SELECT * FROM orders WHERE payment_id = ?', payment.id))
    || (rzpOrder?.receipt && await db.get('SELECT * FROM orders WHERE order_number = ?', rzpOrder.receipt));
  if (!order) {
    console.error(`[razorpay webhook] no order for ${rzpOrderId || rzpOrder?.receipt}`);
    return res.json({ ok: true }); // 200 so Razorpay doesn't keep retrying an unknown order
  }
  if (order.payment_status === 'paid') return res.json({ ok: true });

  const problem = paymentProblem(payment, order, rzpOrderId);
  if (problem) {
    console.error(`[razorpay webhook] ${order.order_number}: ${problem}`);
    return res.json({ ok: true });
  }
  await confirmOrderPayment(order.order_number, payment.id);
  res.json({ ok: true });
});

// Re-open payment for an order whose checkout window was closed before paying
app.post('/api/payments/retry', async (req, res) => {
  const { orderNumber, phone } = req.body || {};
  const order = await findOrderForCustomer(orderNumber, phone);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.payment_status === 'paid') return res.json({ paid: true, payment: null });
  if (!razorpayEnabled()) return res.status(400).json({ error: 'Online payments are not available right now' });
  try {
    const rzp = await createRazorpayOrder(order.total * 100, order.order_number);
    await db.run('UPDATE orders SET payment_id = ? WHERE order_number = ?', rzp.id, order.order_number);
    res.json({ paid: false, payment: { razorpayOrderId: rzp.id, amount: order.total * 100, keyId: razorpayKeyId() } });
  } catch (err) {
    console.error('[razorpay retry]', err.message);
    res.status(502).json({ error: 'Could not start the payment — please try again' });
  }
});

// ---------- abandoned cart capture ----------
app.post('/api/cart/track', async (req, res) => {
  const { phone, name, items, subtotal } = req.body || {};
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10 || !Array.isArray(items) || items.length === 0) return res.json({ ok: false });
  await db.run(`INSERT INTO abandoned_carts (phone, name, items, subtotal, recovered, updated_at)
    VALUES (?, ?, ?, ?, 0, now())
    ON CONFLICT(phone) DO UPDATE SET name = excluded.name, items = excluded.items, subtotal = excluded.subtotal, recovered = 0, updated_at = now()`, digits, String(name || '').slice(0, 60), JSON.stringify(items).slice(0, 4000), Number(subtotal) || 0);
  res.json({ ok: true });
});

// ---------- subscriptions (Subscribe & Save) ----------
app.post('/api/subscriptions', async (req, res) => {
  const { name, phone, email, plan } = req.body || {};
  if (!name || !phone || !plan) return res.status(400).json({ error: 'name, phone and plan are required' });
  if (!['starter', 'family', 'royal'].includes(plan)) return res.status(400).json({ error: 'Unknown plan' });
  if (!validPhone(phone)) return res.status(400).json({ error: 'Please enter a valid 10-digit phone number' });
  if (email && !EMAIL_RE.test(String(email).trim())) return res.status(400).json({ error: 'Please enter a valid email address' });
  await db.run('INSERT INTO subscriptions (name, phone, email, plan) VALUES (?, ?, ?, ?)', String(name).trim().slice(0, 80), String(phone).trim().slice(0, 20), String(email || '').trim().slice(0, 120), plan);
  res.json({ ok: true });
});

function serializeOrder(o) {
  return { ...o, items: JSON.parse(o.items) };
}

app.get('/api/orders/track', async (req, res) => {
  const { orderNumber, phone } = req.query;
  const order = await findOrderForCustomer(orderNumber, phone);
  if (!order) return res.status(404).json({ error: 'No order found for that order number and phone' });
  res.json(serializeOrder(order));
});

app.get('/api/orders/mine', async (req, res) => {
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  res.json((await db.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC', user.id)).map(serializeOrder));
});

// ---------- newsletter ----------
app.post('/api/newsletter', async (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email' });
  await db.run('INSERT INTO newsletter (email) VALUES (?) ON CONFLICT (email) DO NOTHING', email);
  res.json({ ok: true });
});

// ---------- public: blog + announcements ----------
app.get('/api/blog', async (_req, res) => {
  res.json(await db.all('SELECT id, slug, title, excerpt, image, created_at FROM blog_posts WHERE published = 1 ORDER BY id DESC'));
});

app.get('/api/blog/:slug', async (req, res) => {
  const post = await db.get('SELECT * FROM blog_posts WHERE slug = ? AND published = 1', req.params.slug);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  res.json(post);
});

app.get('/api/announcements', async (_req, res) => {
  res.json(await db.all('SELECT id, text FROM announcements WHERE active = 1 ORDER BY id'));
});

// ================== ADMIN ==================
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

async function uniqueSlug(table, base, excludeId = null) {
  let slug = base || 'item';
  let n = 1;
  while (true) {
    const row = excludeId
      ? await db.get(`SELECT id FROM ${table} WHERE slug = ? AND id != ?`, slug, excludeId)
      : await db.get(`SELECT id FROM ${table} WHERE slug = ?`, slug);
    if (!row) return slug;
    slug = `${base}-${++n}`;
  }
}

// ---------- visitor counter ----------
// Each storefront tab pings every 30s with an anonymous random id kept in the
// browser. "Live" = pinged within the last 75s (kept in memory); "total" =
// distinct browsers ever seen (stored in the visitors table).
const LIVE_WINDOW_MS = 75_000;
const DB_TOUCH_MS = 10 * 60_000; // refresh last_seen in the DB at most every 10 min per visitor
const liveVisitors = new Map(); // visitorId -> { seen: ms, savedAt: ms }

app.post('/api/visits/ping', async (req, res) => {
  const id = String(req.body?.visitorId || '');
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(id)) return res.status(400).json({ error: 'Invalid visitor id' });
  const now = Date.now();
  const entry = liveVisitors.get(id);
  if (!entry || now - entry.savedAt > DB_TOUCH_MS) {
    await db.run(`INSERT INTO visitors (visitor_id) VALUES (?)
      ON CONFLICT (visitor_id) DO UPDATE SET last_seen = now()`, id);
    liveVisitors.set(id, { seen: now, savedAt: now });
  } else {
    entry.seen = now;
  }
  res.json({ ok: true });
});

// Forget visitors who left, so the map stays small
setInterval(() => {
  const cutoff = Date.now() - LIVE_WINDOW_MS;
  for (const [id, v] of liveVisitors) if (v.seen < cutoff) liveVisitors.delete(id);
}, 60_000).unref();

app.get('/api/admin/visitors', requireStaff, async (_req, res) => {
  const cutoff = Date.now() - LIVE_WINDOW_MS;
  let live = 0;
  for (const v of liveVisitors.values()) if (v.seen >= cutoff) live++;
  const { total, today } = await db.get(`SELECT COUNT(*) AS total,
    COUNT(*) FILTER (WHERE last_seen >= date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata') AS today
    FROM visitors`);
  res.json({ live, total, today });
});

// ---------- admin: dashboard stats ----------
app.get('/api/admin/stats', requireAdmin, async (_req, res) => {
  const totals = await db.get(`SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS revenue,
    COUNT(DISTINCT customer_phone) AS customers FROM orders WHERE status != 'cancelled'`);
  const products = (await db.get('SELECT COUNT(*) AS n FROM products')).n;
  const lowStock = (await db.get('SELECT COUNT(*) AS n FROM products WHERE stock <= 10')).n;
  const pending = (await db.get("SELECT COUNT(*) AS n FROM orders WHERE status IN ('confirmed','packed')")).n;

  const daily = await db.all(`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, COUNT(*) AS orders, SUM(total) AS revenue
    FROM orders WHERE created_at >= now() - interval '30 days' AND status != 'cancelled'
    GROUP BY day ORDER BY day`);

  // Top products by units sold (items are stored as JSON snapshots on each order)
  const sold = {};
  for (const row of await db.all("SELECT items FROM orders WHERE status != 'cancelled'")) {
    for (const item of JSON.parse(row.items)) {
      sold[item.name] = (sold[item.name] || 0) + item.quantity;
    }
  }
  const topProducts = Object.entries(sold).map(([name, units]) => ({ name, units }))
    .sort((a, b) => b.units - a.units).slice(0, 5);

  const recentOrders = (await db.all('SELECT * FROM orders ORDER BY id DESC LIMIT 5')).map(serializeOrder);

  res.json({ totals: { ...totals, products, lowStock, pending }, daily, topProducts, recentOrders });
});

// ---------- admin: products CRUD ----------
app.post('/api/admin/upload', requireAdmin, async (req, res) => {
  const { name, dataUrl } = req.body || {};
  const match = /^data:image\/(png|jpe?g|webp|svg\+xml|gif);base64,(.+)$/.exec(dataUrl || '');
  if (!match) return res.status(400).json({ error: 'Send an image as a base64 data URL' });
  const ext = match[1] === 'svg+xml' ? 'svg' : match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'Image too large (max 8MB)' });
  fs.mkdirSync(PRODUCT_UPLOADS_DIR, { recursive: true });
  const file = `${slugify(path.parse(name || 'image').name) || 'image'}-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(PRODUCT_UPLOADS_DIR, file), buffer);
  res.json({ path: `/api/uploads/${file}` });
});

function productBody(req, res) {
  const { name, category, price, mrp, weight, badge, stock, featured, description, benefits, image, images, variants } = req.body || {};
  if (!name || !category || !price || !image) {
    res.status(400).json({ error: 'name, category, price and image are required' });
    return null;
  }
  const cleanVariants = (Array.isArray(variants) ? variants : [])
    .filter((v) => v?.label && Number(v.price) > 0)
    .map((v) => ({ label: String(v.label).slice(0, 30), price: Math.round(Number(v.price)), mrp: Math.round(Number(v.mrp) || Number(v.price)) }));
  return {
    variants: JSON.stringify(cleanVariants),
    name, category,
    price: Math.max(1, Math.round(Number(price))),
    mrp: Math.max(1, Math.round(Number(mrp) || Number(price))),
    weight: weight || '', badge: badge || '',
    stock: Math.max(0, Math.round(Number(stock) || 0)),
    featured: featured ? 1 : 0,
    description: description || '',
    benefits: JSON.stringify(Array.isArray(benefits) ? benefits : String(benefits || '').split('\n').map((b) => b.trim()).filter(Boolean)),
    image: toApiUploadPath(String(image)),
    images: JSON.stringify((() => {
      const list = (Array.isArray(images) ? images : []).filter((i) => typeof i === 'string' && i).map(toApiUploadPath);
      return list.length ? list : [toApiUploadPath(String(image))];
    })()),
  };
}

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const p = productBody(req, res);
  if (!p) return;
  const slug = await uniqueSlug('products', slugify(`${p.name} ${p.weight}`));
  const { id } = await db.get(`INSERT INTO products (slug, name, category, price, mrp, weight, badge, stock, featured, description, benefits, image, images, variants)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, slug, p.name, p.category, p.price, p.mrp, p.weight, p.badge, p.stock, p.featured, p.description, p.benefits, p.image, p.images, p.variants);
  res.json(productWithPublicImagePaths(await db.get('SELECT * FROM products WHERE id = ?', id)));
});

app.put('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const existing = await db.get('SELECT * FROM products WHERE id = ?', req.params.id);
  if (!existing) return res.status(404).json({ error: 'Product not found' });
  const p = productBody(req, res);
  if (!p) return;
  await db.run(`UPDATE products SET name = ?, category = ?, price = ?, mrp = ?, weight = ?, badge = ?, stock = ?, featured = ?, description = ?, benefits = ?, image = ?, images = ?, variants = ? WHERE id = ?`, p.name, p.category, p.price, p.mrp, p.weight, p.badge, p.stock, p.featured, p.description, p.benefits, p.image, p.images, p.variants, req.params.id);
  res.json(productWithPublicImagePaths(await db.get('SELECT * FROM products WHERE id = ?', req.params.id)));
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM reviews WHERE product_id = ?', req.params.id);
  await db.run('DELETE FROM products WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---------- admin: reviews moderation ----------
app.get('/api/admin/reviews', requireStaff, async (_req, res) => {
  res.json(await db.all(`SELECT r.*, p.name AS product_name, p.slug AS product_slug
    FROM reviews r JOIN products p ON p.id = r.product_id ORDER BY r.id DESC`));
});

app.delete('/api/admin/reviews/:id', requireStaff, async (req, res) => {
  const review = await db.get('SELECT * FROM reviews WHERE id = ?', req.params.id);
  if (!review) return res.status(404).json({ error: 'Review not found' });
  await db.run('DELETE FROM reviews WHERE id = ?', req.params.id);
  const agg = await db.get('SELECT AVG(rating) AS avg, COUNT(*) AS count FROM reviews WHERE product_id = ?', review.product_id);
  await db.run('UPDATE products SET rating = ?, review_count = ? WHERE id = ?', agg.count ? Math.round(agg.avg * 10) / 10 : 4.5, agg.count, review.product_id);
  res.json({ ok: true });
});

// ---------- admin: coupons / offers ----------
app.get('/api/admin/coupons', requireAdmin, async (_req, res) => {
  res.json(await db.all('SELECT * FROM coupons ORDER BY code'));
});

app.post('/api/admin/coupons', requireAdmin, async (req, res) => {
  const { code, percent, minOrder } = req.body || {};
  if (!code || !percent) return res.status(400).json({ error: 'code and percent are required' });
  try {
    await db.run('INSERT INTO coupons (code, percent, min_order, active) VALUES (?, ?, ?, 1)', String(code).toUpperCase().trim(), Math.min(90, Math.max(1, Number(percent))), Math.max(0, Number(minOrder) || 0));
  } catch {
    return res.status(409).json({ error: 'Coupon code already exists' });
  }
  res.json({ ok: true });
});

app.patch('/api/admin/coupons/:code', requireAdmin, async (req, res) => {
  await db.run('UPDATE coupons SET active = ? WHERE code = ?', req.body?.active ? 1 : 0, req.params.code);
  res.json({ ok: true });
});

app.delete('/api/admin/coupons/:code', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM coupons WHERE code = ?', req.params.code);
  res.json({ ok: true });
});

// ---------- admin: announcements (site-wide marquee) ----------
app.get('/api/admin/announcements', requireAdmin, async (_req, res) => {
  res.json(await db.all('SELECT * FROM announcements ORDER BY id'));
});

app.post('/api/admin/announcements', requireAdmin, async (req, res) => {
  if (!req.body?.text) return res.status(400).json({ error: 'text is required' });
  await db.run('INSERT INTO announcements (text, active) VALUES (?, 1)', String(req.body.text).slice(0, 160));
  res.json({ ok: true });
});

app.patch('/api/admin/announcements/:id', requireAdmin, async (req, res) => {
  await db.run('UPDATE announcements SET active = ? WHERE id = ?', req.body?.active ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/admin/announcements/:id', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM announcements WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---------- admin: blog CRUD ----------
app.get('/api/admin/blog', requireAdmin, async (_req, res) => {
  res.json(await db.all('SELECT * FROM blog_posts ORDER BY id DESC'));
});

app.post('/api/admin/blog', requireAdmin, async (req, res) => {
  const { title, excerpt, content, image, published } = req.body || {};
  if (!title || !content) return res.status(400).json({ error: 'title and content are required' });
  const slug = await uniqueSlug('blog_posts', slugify(title));
  await db.run('INSERT INTO blog_posts (slug, title, excerpt, content, image, published) VALUES (?, ?, ?, ?, ?, ?)', slug, title, excerpt || '', content, image || '', published === false ? 0 : 1);
  res.json({ ok: true, slug });
});

app.put('/api/admin/blog/:id', requireAdmin, async (req, res) => {
  const post = await db.get('SELECT * FROM blog_posts WHERE id = ?', req.params.id);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  const { title, excerpt, content, image, published } = req.body || {};
  // Only change visibility when the editor actually sent it
  const visible = published === undefined ? post.published : (published === false ? 0 : 1);
  await db.run('UPDATE blog_posts SET title = ?, excerpt = ?, content = ?, image = ?, published = ? WHERE id = ?', title ?? post.title, excerpt ?? post.excerpt, content ?? post.content, image ?? post.image, visible, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/admin/blog/:id', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM blog_posts WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---------- admin: orders + customers ----------
app.get('/api/admin/orders', requireStaff, async (req, res) => {
  const { status } = req.query;
  const rows = status
    ? await db.all('SELECT * FROM orders WHERE status = ? ORDER BY id DESC', status)
    : await db.all('SELECT * FROM orders ORDER BY id DESC');
  res.json(rows.map(serializeOrder));
});

const ORDER_STATUSES = ['confirmed', 'packed', 'shipped', 'delivered', 'cancelled'];
app.patch('/api/admin/orders/:id', requireStaff, async (req, res) => {
  const { status, trackingNumber, courier } = req.body || {};
  const order = await db.get('SELECT * FROM orders WHERE id = ?', req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  // Validate everything before changing anything
  if (status && !ORDER_STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${ORDER_STATUSES.join(', ')}` });
  if (status && status !== 'cancelled' && order.status === 'cancelled') {
    return res.status(400).json({ error: 'A cancelled order cannot be reopened — please place a new order' });
  }
  if (req.body?.paymentStatus === 'paid' && order.status === 'cancelled') {
    return res.status(400).json({ error: 'This order is cancelled' });
  }

  if (trackingNumber !== undefined || courier !== undefined) {
    await db.run('UPDATE orders SET tracking_number = ?, courier = ? WHERE id = ?', String(trackingNumber ?? order.tracking_number).slice(0, 60), String(courier ?? order.courier).slice(0, 40), req.params.id);
  }
  if (req.body?.paymentStatus === 'paid' && order.payment_status !== 'paid') {
    // Staff verified a direct UPI / bank transfer against the bank statement
    await confirmOrderPayment(order.order_number, null, { alertAdmin: false });
  }
  if (status) {
    await db.run('UPDATE orders SET status = ? WHERE id = ?', status, req.params.id);
    if (status === 'cancelled') await releaseCancelledOrder(order.id);
    // Automatic WhatsApp/email to the customer on every status change (not on repeats)
    if (status !== order.status) {
      const fresh = await db.get('SELECT * FROM orders WHERE id = ?', req.params.id);
      notifyOrderStatus(fresh, status).catch(() => {});
    }
  }
  res.json({ ok: true });
});

app.get('/api/admin/customers', requireAdmin, async (_req, res) => {
  const rows = await db.all(`SELECT (array_agg(customer_name ORDER BY created_at DESC))[1] AS name, customer_phone AS phone, MAX(customer_email) AS email,
    COUNT(*) AS orders, SUM(total) AS spent, MAX(created_at) AS last_order
    FROM orders WHERE status != 'cancelled' GROUP BY customer_phone ORDER BY spent DESC, customer_phone`);
  res.json(rows);
});

// ---------- WhatsApp leads (visitors who opt in on the site) ----------
app.post('/api/leads', async (req, res) => {
  const digits = String(req.body?.phone || '').replace(/\D/g, '');
  if (digits.length < 10) return res.status(400).json({ error: 'Please enter a valid phone number' });
  await db.run(`INSERT INTO leads (phone, name, source) VALUES (?, ?, 'website')
    ON CONFLICT(phone) DO UPDATE SET name = CASE WHEN excluded.name != '' THEN excluded.name ELSE leads.name END`, digits, String(req.body?.name || '').slice(0, 60));
  res.json({ ok: true });
});

app.get('/api/admin/leads', requireStaff, async (_req, res) => {
  res.json(await db.all('SELECT * FROM leads ORDER BY id DESC'));
});

app.delete('/api/admin/leads/:id', requireStaff, async (req, res) => {
  await db.run('DELETE FROM leads WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---------- admin: WhatsApp broadcast ----------
async function broadcastAudience(audience) {
  const dedupe = new Map();
  const add = (name, phone) => {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length >= 10 && !dedupe.has(digits)) dedupe.set(digits, { name: name || 'there', phone });
  };
  if (audience === 'customers' || audience === 'all') {
    for (const c of await db.all(`SELECT (array_agg(customer_name ORDER BY created_at DESC))[1] AS name, customer_phone AS phone FROM orders WHERE status != 'cancelled' GROUP BY customer_phone`)) add(c.name, c.phone);
  }
  if (audience === 'leads' || audience === 'all') {
    for (const l of await db.all('SELECT name, phone FROM leads')) add(l.name, l.phone);
  }
  if (audience === 'abandoned' || audience === 'all') {
    for (const a of await db.all('SELECT name, phone FROM abandoned_carts WHERE recovered = 0')) add(a.name, a.phone);
  }
  return [...dedupe.values()];
}

app.get('/api/admin/broadcast/audiences', requireAdmin, async (_req, res) => {
  res.json({
    customers: (await broadcastAudience('customers')).length,
    leads: (await broadcastAudience('leads')).length,
    abandoned: (await broadcastAudience('abandoned')).length,
    all: (await broadcastAudience('all')).length,
  });
});
// Personalizes a message per customer. If WhatsApp Business Cloud API credentials
// are configured (WHATSAPP_TOKEN + WHATSAPP_PHONE_ID), messages are sent
// automatically; otherwise click-to-send wa.me links are returned.
app.post('/api/admin/broadcast', requireAdmin, async (req, res) => {
  const { message, audience } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message is required' });

  const customers = await broadcastAudience(['customers', 'leads', 'abandoned', 'all'].includes(audience) ? audience : 'customers');

  const recipients = customers.map((c) => {
    const personalized = message.replaceAll('{name}', c.name.split(' ')[0]);
    let digits = c.phone.replace(/\D/g, '');
    if (digits.length === 10) digits = `91${digits}`; // assume Indian numbers without country code
    return { name: c.name, phone: c.phone, message: personalized, waLink: `https://wa.me/${digits}?text=${encodeURIComponent(personalized)}` };
  });

  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_ID;
  if (token && phoneId) {
    const results = [];
    for (const r of recipients) {
      try {
        const resp = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', to: r.phone.replace(/[^0-9]/g, ''), type: 'text', text: { body: r.message } }),
        });
        results.push({ ...r, sent: resp.ok });
      } catch {
        results.push({ ...r, sent: false });
      }
    }
    return res.json({ mode: 'api', recipients: results });
  }

  res.json({ mode: 'links', recipients });
});

// ---------- public config: analytics + currencies ----------
app.get('/api/config', async (_req, res) => {
  res.json({
    ga4Id: await getSetting('ga4_id'),
    metaPixelId: await getSetting('meta_pixel_id'),
    razorpayEnabled: razorpayEnabled(),
  });
});

// ---------- Google Merchant Center feed (RSS 2.0 product feed) ----------
app.get('/api/feeds/google-merchant.xml', async (_req, res) => {
  const SITE_URL = process.env.SITE_URL || 'https://qualitydatesandnuts.com';
  const products = (await db.all('SELECT * FROM products')).map(productWithPublicImagePaths);
  const x = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const items = products.map((p) => `    <item>
      <g:id>${x(p.slug)}</g:id>
      <g:title>${x(`${p.name} ${p.weight}`)}</g:title>
      <g:description>${x(p.description)}</g:description>
      <g:link>${x(`${SITE_URL}/product/${p.slug}`)}</g:link>
      <g:image_link>${x(`${SITE_URL}${p.image}`)}</g:image_link>
      <g:availability>${p.stock > 0 ? 'in_stock' : 'out_of_stock'}</g:availability>
      <g:price>${p.price}.00 INR</g:price>
      <g:brand>Quality Dates and Nuts</g:brand>
      <g:condition>new</g:condition>
      <g:product_type>${x(p.category)}</g:product_type>
    </item>`).join('\n');
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Quality Dates and Nuts</title>
    <link>${SITE_URL}</link>
    <description>Premium dates, nuts and dry fruits</description>
${items}
  </channel>
</rss>`);
});

// ---------- admin: abandoned carts ----------
app.get('/api/admin/abandoned-carts', requireStaff, async (_req, res) => {
  const carts = await db.all(`SELECT * FROM abandoned_carts WHERE recovered = 0
    AND updated_at <= now() - interval '1 hour' ORDER BY updated_at DESC LIMIT 100`);
  res.json(carts.map((c) => {
    const items = JSON.parse(c.items);
    const first = (c.name || 'there').split(' ')[0];
    const msg = `Hi ${first}! You left ${items.length === 1 ? items[0].name : `${items.length} items`} in your cart at Quality Dates and Nuts 🌴 Complete your order today — use code WELCOME10 for 10% off!`;
    let digits = c.phone.replace(/\D/g, '');
    if (digits.length === 10) digits = `91${digits}`;
    return { ...c, items, waLink: `https://wa.me/${digits}?text=${encodeURIComponent(msg)}` };
  }));
});

app.delete('/api/admin/abandoned-carts/:id', requireStaff, async (req, res) => {
  await db.run('DELETE FROM abandoned_carts WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---------- admin: subscriptions ----------
app.get('/api/admin/subscriptions', requireAdmin, async (_req, res) => {
  res.json(await db.all('SELECT * FROM subscriptions ORDER BY id DESC'));
});

app.patch('/api/admin/subscriptions/:id', requireAdmin, async (req, res) => {
  await db.run('UPDATE subscriptions SET status = ? WHERE id = ?', req.body?.status === 'cancelled' ? 'cancelled' : 'active', req.params.id);
  res.json({ ok: true });
});

// ---------- admin: settings ----------
const SETTING_KEYS = ['ga4_id', 'meta_pixel_id', 'low_stock_threshold', 'alert_email', 'upi_id', 'manual_payment_note', 'admin_phone'];
app.get('/api/admin/settings', requireAdmin, async (_req, res) => {
  const values = Object.fromEntries(await Promise.all(SETTING_KEYS.map(async (k) => [k, await getSetting(k)])));
  res.json({
    values,
    integrations: {
      razorpay: razorpayEnabled(),
      whatsapp: !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID),
      smtp: !!process.env.SMTP_HOST,
      shiprocket: !!(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD),
    },
  });
});

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  for (const key of SETTING_KEYS) {
    if (key in (req.body || {})) await setSetting(key, req.body[key]);
  }
  res.json({ ok: true });
});

// ---------- admin: users & roles ----------
app.get('/api/admin/users', requireAdmin, async (_req, res) => {
  res.json(await db.all('SELECT id, name, email, phone, role, points, created_at FROM users ORDER BY id'));
});

app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const { role } = req.body || {};
  if (!['admin', 'staff', 'customer'].includes(role)) return res.status(400).json({ error: 'role must be admin, staff or customer' });
  if (Number(req.params.id) === req.admin.id) return res.status(400).json({ error: 'You cannot change your own role' });
  await db.run('UPDATE users SET role = ? WHERE id = ?', role, req.params.id);
  res.json({ ok: true });
});

// ---------- admin: CSV exports ----------
function toCsv(rows, columns) {
  // Prefix cells starting with = + - @ so Excel/Sheets never run them as formulas
  const esc = (v) => { let t = String(v ?? ''); if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
  return [columns.map(esc).join(','), ...rows.map((r) => columns.map((c) => esc(r[c])).join(','))].join('\r\n');
}

app.get('/api/admin/export/orders.csv', requireStaff, async (_req, res) => {
  const rows = (await db.all('SELECT * FROM orders ORDER BY id DESC'))
    .map((o) => ({ ...o, items: JSON.parse(o.items).map((i) => `${i.name} x${i.quantity}`).join('; ') }));
  res.type('text/csv').attachment('orders.csv').send(toCsv(rows,
    ['order_number', 'created_at', 'status', 'customer_name', 'customer_phone', 'customer_email', 'address', 'city', 'state', 'pincode', 'items', 'subtotal', 'discount', 'coupon_code', 'shipping', 'total', 'payment_method', 'payment_status', 'tracking_number', 'courier']));
});

app.get('/api/admin/export/customers.csv', requireStaff, async (_req, res) => {
  const rows = await db.all(`SELECT (array_agg(customer_name ORDER BY created_at DESC))[1] AS name, customer_phone AS phone, MAX(customer_email) AS email,
    COUNT(*) AS orders, SUM(total) AS spent, MAX(created_at) AS last_order
    FROM orders WHERE status != 'cancelled' GROUP BY customer_phone ORDER BY spent DESC, customer_phone`);
  res.type('text/csv').attachment('customers.csv').send(toCsv(rows, ['name', 'phone', 'email', 'orders', 'spent', 'last_order']));
});

app.get('/api/health', async (_req, res) => {
  await db.get('SELECT 1');
  res.json({ ok: true });
});

// Any /api path not handled above: JSON 404 (not the storefront's HTML page)
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Errors from async handlers land here. Postgres rejects malformed values
// (e.g. /api/admin/products/abc) where SQLite silently matched nothing.
const PG_BAD_INPUT = new Set(['22P02', '22003', '22007', '22008']);
app.use('/api', (err, _req, res, _next) => {
  if (PG_BAD_INPUT.has(err?.code)) return res.status(400).json({ error: 'Invalid value in request' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  // Client errors raised by Express itself (missing upload 404, blocked path 403, ...)
  const status = err?.status ?? err?.statusCode;
  if (status >= 400 && status < 500) return res.status(status).json({ error: status === 404 ? 'Not found' : 'Request not allowed' });
  console.error('[api]', err);
  res.status(500).json({ error: 'Something went wrong — please try again' });
});


const DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'dist'
);

// Serve React production build
app.use(express.static(DIST_DIR));

// React Router fallback
app.get(/.*/, (req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return next();
  }

  res.sendFile(path.join(DIST_DIR, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Quality Dates & Nuts running on port ${PORT}`);
});

