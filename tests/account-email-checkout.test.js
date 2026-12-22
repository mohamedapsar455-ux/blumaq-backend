// Accounts (PAN sign-up, password reset/change email), saved addresses, enquiry status, and the pre-payment
// order + Razorpay status lifecycle. Mail goes to an in-memory transport and Razorpay is a stub: no network.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import request from 'supertest';
import bcrypt from 'bcrypt';
import crypto from 'node:crypto';
import db from './helpers/db.js';

const SITE = 'https://shop.example.test';
const RZP_SECRET = 'rzp_test_secret_synthetic';
const WEBHOOK_SECRET = 'webhook_secret_synthetic';
const sent = [];
const mail = { fail: false };
const rzp = { orders: 0, payments: {}, orderPayments: {} };
let app;
let productId;
let adminCookie;

const key = () => `test-${crypto.randomUUID()}`;
const cookieOf = (response) => response.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
const post = (path, body, cookie) => { const r = request(app).post(path).set('Origin', SITE); if (cookie) r.set('Cookie', cookie); return r.send(body); };
const json = (body, ok = true) => ({ ok, json: async () => body });

async function signUp(email, phone, pan) {
  const registered = await post('/api/customer/register', { name: 'Synthetic Person', email, phone, pan, password: 'SecurePass123!' });
  expect(registered.status).toBe(201);
  return cookieOf(await post('/api/customer/login', { email, password: 'SecurePass123!' }));
}

beforeAll(async () => {
  await db.setupDB();
  await import('../src/models/index.js');
  const env = {
    NODE_ENV: 'test', JWT_STAFF_SECRET: 'a'.repeat(32), JWT_CUSTOMER_SECRET: 'b'.repeat(32), REFRESH_TOKEN_SECRET: 'c'.repeat(32),
    CSRF_SECRET: 'd'.repeat(32), CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(32), USER_SITE_URL: SITE, ADMIN_PANEL_URL: 'http://localhost:5174',
    AUTH_LOGIN_LIMIT: 500, AUTH_ACCOUNT_LOGIN_LIMIT: 500, CUSTOMER_REGISTER_LIMIT: 500, ORDER_ENQUIRY_LIMIT: 500, FORGOT_PASSWORD_LIMIT: 500, PASSWORD_RESET_LIMIT: 500,
    RAZORPAY_KEY: 'rzp_test_key', RAZORPAY_SECRET: RZP_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    mailTransport: { send: async (message) => { if (mail.fail) { const error = new Error('SMTP AUTH failed (535)'); error.smtpCode = '535'; throw error; } sent.push(message); } },
    razorpayFetch: async (url, options = {}) => {
      const path = url.replace('https://api.razorpay.com/v1', '');
      if (path === '/orders' && options.method === 'POST') { rzp.orders += 1; return json({ id: `order_${rzp.orders}` }); }
      const payment = path.match(/^\/payments\/(.+)$/);
      if (payment) { const found = rzp.payments[decodeURIComponent(payment[1])]; return json(found || {}, Boolean(found)); }
      const attempts = path.match(/^\/orders\/(.+)\/payments$/);
      if (attempts) return json({ items: rzp.orderPayments[decodeURIComponent(attempts[1])] || [] });
      return json({}, false);
    },
  };
  app = express();
  app.use(express.json({ verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/customer/payment/razorpay/webhook')) req.rawBody = Buffer.from(buf); } }));
  app.use(cookieParser());
  const { createRouter: customerRouter } = await import('../src/routes/customer.js');
  const { createRouter: authRouter } = await import('../src/routes/auth.js');
  const { createRouter: commerceRouter } = await import('../src/routes/phase5-commerce.js');
  app.use('/api/customer', customerRouter(env));
  app.use('/api/admin/auth', authRouter(env));
  app.use('/api/admin/commerce', commerceRouter(env));
  app.use('/api/settings', require('../src/routes/settings').createRouter(env));

  const inserted = await mongoose.connection.collection('products').insertOne({
    sku: 'SYN-PEND-1', name: 'Synthetic Pendant', slug: 'syn-pend-1', status: 'published', isActive: true, archivedAt: null,
    verification: 'verified', priceVerification: 'verified', pricePaise: 2_500_000, goldKarat: 18,
  });
  productId = String(inserted.insertedId);

  await mongoose.model('Staff').create({ name: 'Orders admin', email: 'orders-admin@test.local', passwordHash: await bcrypt.hash('SyntheticPass123!', 4), isSuperAdmin: true, status: 'active' });
  const csrf = await request(app).get('/api/admin/auth/csrf');
  const login = await request(app).post('/api/admin/auth/login').set('Cookie', cookieOf(csrf)).set('X-CSRF-Token', csrf.body.data.csrfToken)
    .send({ email: 'orders-admin@test.local', password: 'SyntheticPass123!' });
  adminCookie = cookieOf(login);
  // Unique indexes (email, phone, PAN) must exist before duplicate sign-ups are tested.
  await mongoose.model('User').syncIndexes();
}, 120000);

afterAll(async () => { await db.teardownDB(); });
beforeEach(() => { sent.length = 0; mail.fail = false; });

describe('mailer', () => {
  it('builds a multipart message with encoded headers and normalises Gmail app passwords', async () => {
    const { buildMessage, smtpSettings } = await import('../src/services/mailer.service.js');
    const message = buildMessage({ fromName: 'Blumaq Diamonds', fromAddress: 'store@gmail.com', to: 'buyer@example.test', subject: 'Total ₹1,000', text: 'Plain body', html: '<p>Html body</p>' });
    expect(message).toContain('Subject: =?UTF-8?B?');
    expect(message).toContain('multipart/alternative');
    expect(message).toContain(Buffer.from('Plain body').toString('base64'));
    expect(message).not.toMatch(/^\./m);
    const gmail = smtpSettings({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 465, SMTP_USER: 'store@gmail.com', SMTP_PASS: 'abcd efgh ijkl mnop' });
    expect(gmail).toMatchObject({ secure: true, pass: 'abcdefghijklmnop', fromAddress: 'store@gmail.com' });
    expect(smtpSettings({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 587, SMTP_SECURE: 'false' }).secure).toBe(false);
  });

  it('escapes customer-supplied values in templates', async () => {
    const { orderConfirmed } = await import('../src/services/email-templates.js');
    const { html } = orderConfirmed({ siteUrl: SITE, order: { orderNo: 'BD1', user: 'u', customerSnapshot: { name: '<script>x</script>' }, items: [{ name: '<b>Ring</b>', sku: 'S', qty: 1, lineTotalPaise: 100 }], totals: { grandTotal: 100 }, shippingAddress: { line1: '"><img>' } } });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Ring</b>');
    expect(html).toContain('&lt;b&gt;Ring&lt;/b&gt;');
  });
});

describe('sign-up with PAN', () => {
  it('requires a valid PAN on the server, normalises it, and never returns it', async () => {
    const base = { name: 'Pan Tester', email: 'pan@example.test', phone: '9000000101', password: 'SecurePass123!' };
    const missing = await post('/api/customer/register', base);
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toBe('PAN is required');
    const invalid = await post('/api/customer/register', { ...base, pan: 'ABCD12345' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.message).toMatch(/valid 10-character PAN/);
    const ok = await post('/api/customer/register', { ...base, pan: ' abcde 1234 f ' });
    expect(ok.status).toBe(201);
    expect(JSON.stringify(ok.body)).not.toMatch(/ABCDE1234F|panHash/i);
    const duplicatePan = await post('/api/customer/register', { ...base, email: 'pan2@example.test', phone: '9000000102', pan: 'ABCDE1234F' });
    expect(duplicatePan.status).toBe(409);

    const login = await post('/api/customer/login', { email: 'pan@example.test', password: 'SecurePass123!' });
    expect(login.status).toBe(200);
    const me = await request(app).get('/api/customer/me').set('Cookie', cookieOf(login));
    expect(me.body.data).toMatchObject({ email: 'pan@example.test', panOnFile: true });
    expect(JSON.stringify(me.body)).not.toMatch(/panHash|ABCDE1234F|tokenVersion/);
  });

  it('still signs in an existing account created before PAN was collected', async () => {
    await mongoose.model('User').create({ name: 'Legacy', email: 'legacy@example.test', passwordHash: await bcrypt.hash('LegacyPass123!', 4), status: 'active' });
    const login = await post('/api/customer/login', { email: 'legacy@example.test', password: 'LegacyPass123!' });
    expect(login.status).toBe(200);
    expect((await request(app).get('/api/customer/me').set('Cookie', cookieOf(login))).body.data.panOnFile).toBe(false);
    expect((await post('/api/customer/login', { email: 'legacy@example.test', password: 'wrong-password' })).status).toBe(401);
  });

  it('signs out and rejects the old session cookie', async () => {
    const cookie = cookieOf(await post('/api/customer/login', { email: 'legacy@example.test', password: 'LegacyPass123!' }));
    expect((await post('/api/customer/logout', {}, cookie)).status).toBe(200);
    expect((await request(app).get('/api/customer/me').set('Cookie', cookie)).status).toBe(401);
  });
});

describe('password reset and change emails', () => {
  beforeAll(async () => { await signUp('reset@example.test', '9000000201', 'BCDEF2345G'); });

  it('answers identically for unknown emails and sends a code and single-use link for real ones', async () => {
    const unknown = await post('/api/customer/forgot-password', { email: 'nobody@example.test' });
    const known = await post('/api/customer/forgot-password', { email: 'RESET@example.test' });
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].to).toBe('reset@example.test');
    const token = sent[0].text.match(/resetToken=([A-Za-z0-9_-]+)/)[1];
    expect(sent[0].text).toMatch(/\b\d{6}\b/);
    expect(sent[0].text).not.toContain('SecurePass123!');
    const stored = await mongoose.model('User').findOne({ email: 'reset@example.test' }).select('+passwordResetTokenHash').lean();
    expect(stored.passwordResetTokenHash).not.toBe(token);

    const reset = await post('/api/customer/reset-password', { token, newPassword: 'NewSecurePass456!' });
    expect(reset.status).toBe(200);
    expect((await post('/api/customer/reset-password', { token, newPassword: 'AnotherPass789!' })).status).toBe(400);
    expect((await post('/api/customer/login', { email: 'reset@example.test', password: 'NewSecurePass456!' })).status).toBe(200);
    await vi.waitFor(() => expect(sent.some((message) => /password was changed/i.test(message.subject))).toBe(true));
  });

  it('locks the code after repeated wrong guesses', async () => {
    await post('/api/customer/forgot-password', { email: 'reset@example.test' });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const code = sent[0].text.match(/one-time code on the website: (\d{6})/)[1];
    const wrong = code === '000000' ? '111111' : '000000';
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await post('/api/customer/verify-reset-code', { email: 'reset@example.test', code: wrong })).status).toBe(400);
    expect((await post('/api/customer/verify-reset-code', { email: 'reset@example.test', code })).status).toBe(400);
  });

  it('keeps the response generic and clears the reset when SMTP fails', async () => {
    mail.fail = true;
    const response = await post('/api/customer/forgot-password', { email: 'reset@example.test' });
    expect(response.status).toBe(200);
    await vi.waitFor(async () => {
      const user = await mongoose.model('User').findOne({ email: 'reset@example.test' }).select('+passwordResetCodeHash +passwordResetTokenHash').lean();
      expect(user.passwordResetCodeHash).toBeUndefined();
      expect(user.passwordResetTokenHash).toBeUndefined();
    });
  });

  it('keeps the current session after a password change and emails a confirmation', async () => {
    const cookie = cookieOf(await post('/api/customer/login', { email: 'reset@example.test', password: 'NewSecurePass456!' }));
    const changed = await post('/api/customer/change-password', { currentPassword: 'NewSecurePass456!', newPassword: 'ChangedPass789!' }, cookie);
    expect(changed.status).toBe(200);
    expect((await request(app).get('/api/customer/me').set('Cookie', cookieOf(changed))).status).toBe(200);
    await vi.waitFor(() => expect(sent.some((message) => /password was changed/i.test(message.subject))).toBe(true));
  });
});

describe('saved addresses', () => {
  let alice; let bob;
  const address = { label: 'Home', name: 'Alice', phone: '9000000301', line1: '5 Lake Road', city: 'Madurai', state: 'Tamil Nadu', pincode: '625001', country: 'India' };
  beforeAll(async () => {
    alice = await signUp('alice@example.test', '9000000301', 'CDEFG3456H');
    bob = await signUp('bob@example.test', '9000000302', 'DEFGH4567J');
  });

  it('validates fields and keeps exactly one default', async () => {
    expect((await post('/api/customer/addresses', { ...address, pincode: '6250' }, alice)).body.error.message).toBe('Enter a 6-digit PIN code');
    const first = await post('/api/customer/addresses', address, alice);
    const second = await post('/api/customer/addresses', { ...address, label: 'Work', line1: '9 Market St' }, alice);
    expect(first.body.data.isDefault).toBe(true);
    expect(second.body.data.isDefault).toBe(false);
    await request(app).put(`/api/customer/addresses/${second.body.data._id}/default`).set('Origin', SITE).set('Cookie', alice);
    await request(app).delete(`/api/customer/addresses/${second.body.data._id}`).set('Origin', SITE).set('Cookie', alice);
    const list = await request(app).get('/api/customer/addresses').set('Cookie', alice);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].isDefault).toBe(true);
  });

  it("prevents reading or changing another customer's address", async () => {
    const [own] = (await request(app).get('/api/customer/addresses').set('Cookie', alice)).body.data;
    expect((await request(app).put(`/api/customer/addresses/${own._id}`).set('Origin', SITE).set('Cookie', bob).send(address)).status).toBe(404);
    expect((await request(app).delete(`/api/customer/addresses/${own._id}`).set('Origin', SITE).set('Cookie', bob)).status).toBe(404);
    expect((await request(app).get('/api/customer/addresses').set('Cookie', bob)).body.data).toHaveLength(0);
    expect((await request(app).get('/api/customer/addresses')).status).toBe(401);
  });

  it("uses the selected saved address for the order and rejects someone else's", async () => {
    const [own] = (await request(app).get('/api/customer/addresses').set('Cookie', alice)).body.data;
    const body = { items: [{ product: productId, purity: '18 KT', qty: 1 }], contact: { name: 'Alice', phone: '9000000301', email: 'alice@example.test' }, addressId: own._id, idempotencyKey: key() };
    expect((await post('/api/customer/order-enquiry', { ...body, idempotencyKey: key() }, bob)).status).toBe(400);
    expect((await post('/api/customer/order-enquiry', { ...body, idempotencyKey: key() })).status).toBe(401);
    const placed = await post('/api/customer/order-enquiry', body, alice);
    expect(placed.status).toBe(201);
    const order = await mongoose.model('Order').findOne({ orderNo: placed.body.data.orderNo }).lean();
    expect(order.shippingAddress).toMatchObject({ line1: '5 Lake Road', state: 'Tamil Nadu', pincode: '625001', name: 'Alice' });
    expect(String(order.shippingAddress.savedAddressId)).toBe(own._id);
    expect((await request(app).get(`/api/customer/orders/${order._id}`).set('Cookie', alice)).status).toBe(200);
    expect((await request(app).get(`/api/customer/orders/${order._id}`).set('Cookie', bob)).status).toBe(404);
  });
});

describe('enquiry and customization status', () => {
  it("links enquiries sent while signed in and lists only the owner's", async () => {
    const carol = await signUp('carol@example.test', '9000000401', 'EFGHJ5678K');
    const dave = await signUp('dave@example.test', '9000000402', 'FGHJK6789L');
    const enquiry = { name: 'Carol', phone: '9000000401', email: 'carol@example.test', location: 'Madurai', message: 'Custom ring idea', source: 'custom_jewellery' };
    expect((await post('/api/customer/enquiries/submit/general', enquiry, carol)).status).toBe(201);
    expect((await post('/api/customer/enquiries/submit/general', { ...enquiry, message: 'Guest note' })).status).toBe(201);
    const own = await request(app).get('/api/customer/enquiries').set('Cookie', carol);
    expect(own.body.data).toHaveLength(1);
    expect(own.body.data[0]).toMatchObject({ source: 'custom_jewellery', status: 'new', message: 'Custom ring idea' });
    expect((await request(app).get('/api/customer/enquiries').set('Cookie', dave)).body.data).toHaveLength(0);
    expect((await request(app).get('/api/customer/enquiries')).status).toBe(401);
  });
});

describe('order saved before payment and payment status', () => {
  const contact = { name: 'Guest Buyer', phone: '9000000501', email: 'guest@example.test' };
  const checkout = (extra = {}) => ({ items: [{ product: productId, purity: '18 KT', qty: 2 }], contact, address: { line1: '1 Temple St', line2: 'Near tank', city: 'Madurai', state: 'Tamil Nadu', pincode: '625001' }, ...extra });
  const sign = (orderId, paymentId) => crypto.createHmac('sha256', RZP_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
  const webhook = (body, eventId, secret = WEBHOOK_SECRET) => {
    const raw = JSON.stringify(body);
    return request(app).post('/api/customer/payment/razorpay/webhook').set('Content-Type', 'application/json')
      .set('x-razorpay-signature', crypto.createHmac('sha256', secret).update(raw).digest('hex')).set('x-razorpay-event-id', eventId).send(raw);
  };

  it('saves a guest checkout as a payment-pending order visible to admins, without duplicates', async () => {
    const idempotencyKey = key();
    const tampered = await post('/api/customer/order-enquiry', { ...checkout(), idempotencyKey, totalPaise: 1 });
    expect(tampered.status).toBe(400); // client totals are not accepted
    const placed = await post('/api/customer/order-enquiry', { ...checkout(), idempotencyKey });
    expect(placed.status).toBe(201);
    expect(placed.body.data.totalPaise).toBe(5_000_000);
    // Changing only the address before paying updates the same order.
    const again = await post('/api/customer/order-enquiry', { ...checkout({ address: { line1: '2 New St', city: 'Madurai', state: 'Tamil Nadu', pincode: '625002' } }), idempotencyKey });
    expect(again.body.data.orderNo).toBe(placed.body.data.orderNo);
    expect(await mongoose.model('Order').countDocuments({ idempotencyKey })).toBe(1);
    const changedCart = await post('/api/customer/order-enquiry', { ...checkout(), items: [{ product: productId, purity: '18 KT', qty: 1 }], idempotencyKey });
    expect(changedCart.status).toBe(409);

    const list = await request(app).get('/api/admin/commerce/orders?paymentStatus=pending').set('Cookie', adminCookie);
    const row = list.body.data.find((entry) => entry.orderNo === placed.body.data.orderNo);
    expect(row).toMatchObject({ status: 'pending', paymentStatus: 'pending', customerSnapshot: { name: 'Guest Buyer' } });
    const detail = await request(app).get(`/api/admin/commerce/orders/${row._id}`).set('Cookie', adminCookie);
    expect(detail.body.data.shippingAddress).toMatchObject({ line1: '2 New St', pincode: '625002' });
    expect(detail.body.data.items[0]).toMatchObject({ qty: 2, unitPricePaise: 2_500_000, lineTotalPaise: 5_000_000 });
    expect(detail.body.data.totals.grandTotal).toBe(5_000_000);
    expect((await request(app).get(`/api/admin/commerce/orders/${row._id}`)).status).toBe(401);
  });

  it('records a cancelled checkout, then a verified payment, once', async () => {
    const idempotencyKey = key();
    const placed = await post('/api/customer/order-enquiry', { ...checkout(), idempotencyKey });
    const payOrder = await post('/api/customer/payment/razorpay/order', { idempotencyKey });
    expect(payOrder.status).toBe(200);
    const { razorpayOrderId, amountPaise } = payOrder.body.data;
    expect(amountPaise).toBe(5_000_000);

    const cancelled = await post('/api/customer/payment/razorpay/failure', { idempotencyKey, razorpay_order_id: razorpayOrderId, reason: 'cancelled' });
    expect(cancelled.body.data.paymentStatus).toBe('cancelled');
    let order = await mongoose.model('Order').findOne({ idempotencyKey }).lean();
    expect(order).toMatchObject({ status: 'pending', paymentStatus: 'cancelled' });

    // Retrying reuses the same Razorpay order.
    const retry = await post('/api/customer/payment/razorpay/order', { idempotencyKey });
    expect(retry.body.data.razorpayOrderId).toBe(razorpayOrderId);
    expect((await mongoose.model('Order').findOne({ idempotencyKey }).lean()).paymentStatus).toBe('pending');

    rzp.payments.pay_1 = { order_id: razorpayOrderId, amount: amountPaise, status: 'captured' };
    const forged = await post('/api/customer/payment/razorpay/verify', { idempotencyKey, razorpay_order_id: razorpayOrderId, razorpay_payment_id: 'pay_1', razorpay_signature: 'a'.repeat(64) });
    expect(forged.status).toBe(400);
    const verify = { idempotencyKey, razorpay_order_id: razorpayOrderId, razorpay_payment_id: 'pay_1', razorpay_signature: sign(razorpayOrderId, 'pay_1') };
    expect((await post('/api/customer/payment/razorpay/verify', verify)).body.data.paymentStatus).toBe('paid');
    expect((await post('/api/customer/payment/razorpay/verify', verify)).status).toBe(200);
    await vi.waitFor(() => expect(sent.filter((message) => message.subject.includes(placed.body.data.orderNo))).toHaveLength(1));
    expect(sent[0].to).toBe('guest@example.test');

    // A late failure event or cancel report never downgrades a paid order.
    await webhook({ event: 'payment.failed', payload: { payment: { entity: { id: 'pay_2', order_id: razorpayOrderId, error_description: 'Card declined' } } } }, 'evt_late_fail');
    await post('/api/customer/payment/razorpay/failure', { idempotencyKey, reason: 'cancelled' });
    order = await mongoose.model('Order').findOne({ idempotencyKey }).lean();
    expect(order.paymentStatus).toBe('paid');
    expect(await mongoose.model('Order').countDocuments({ idempotencyKey })).toBe(1);
    expect((await post('/api/customer/payment/razorpay/order', { idempotencyKey })).status).toBe(409);
    const payments = (await request(app).get(`/api/admin/commerce/orders/${order._id}`).set('Cookie', adminCookie)).body.data.payments;
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ status: 'paid', providerPaymentId: 'pay_1' });
  });

  it('reports payment status after a return from checkout and empties the paid cart', async () => {
    const loaded = await request(app).get('/api/customer/cart').set('Origin', SITE);
    const guest = loaded.headers['set-cookie'].find((cookie) => cookie.startsWith('cart_guest=')).split(';')[0];
    expect((await request(app).put('/api/customer/cart').set('Origin', SITE).set('Cookie', guest).send({ items: [{ product: productId, purity: '18 KT', qty: 2 }] })).status).toBe(200);
    const idempotencyKey = key();
    await post('/api/customer/order-enquiry', { ...checkout(), idempotencyKey }, guest);
    const { razorpayOrderId, amountPaise } = (await post('/api/customer/payment/razorpay/order', { idempotencyKey }, guest)).body.data;

    // No attempt yet: the order stays pending and the check never marks it cancelled.
    const waiting = await post('/api/customer/payment/razorpay/status', { idempotencyKey }, guest);
    expect(waiting.body.data.paymentStatus).toBe('pending');
    expect((await mongoose.model('Order').findOne({ idempotencyKey }).lean()).paymentStatus).toBe('pending');

    rzp.orderPayments[razorpayOrderId] = [{ id: 'pay_s', status: 'captured', amount: amountPaise }];
    const paid = await post('/api/customer/payment/razorpay/status', { idempotencyKey }, guest);
    expect(paid.body.data.paymentStatus).toBe('paid');
    expect((await mongoose.model('Order').findOne({ idempotencyKey }).lean()).paymentStatus).toBe('paid');
    const cart = await request(app).get('/api/customer/cart').set('Origin', SITE).set('Cookie', guest);
    expect(cart.body.data.items).toEqual([]);
    expect((await post('/api/customer/payment/razorpay/status', { idempotencyKey: key() })).status).toBe(404);
  });

  it('marks a provider-confirmed failed attempt as failed', async () => {
    const idempotencyKey = key();
    await post('/api/customer/order-enquiry', { ...checkout(), idempotencyKey });
    const { razorpayOrderId } = (await post('/api/customer/payment/razorpay/order', { idempotencyKey })).body.data;
    rzp.orderPayments[razorpayOrderId] = [{ id: 'pay_f', status: 'failed', error_description: 'Payment declined by bank' }];
    const failed = await post('/api/customer/payment/razorpay/failure', { idempotencyKey, razorpay_order_id: razorpayOrderId, reason: 'failed' });
    expect(failed.body.data.paymentStatus).toBe('failed');
    const order = await mongoose.model('Order').findOne({ idempotencyKey }).lean();
    expect(order.statusHistory.at(-1).note).toContain('Payment declined by bank');
    expect((await mongoose.model('Payment').findOne({ providerOrderId: razorpayOrderId }).lean()).failureReason).toBe('Payment declined by bank');
  });

  it('accepts only signed webhooks and processes each event once', async () => {
    const idempotencyKey = key();
    const placed = await post('/api/customer/order-enquiry', { ...checkout(), idempotencyKey });
    const { razorpayOrderId, amountPaise } = (await post('/api/customer/payment/razorpay/order', { idempotencyKey })).body.data;
    const captured = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_w', order_id: razorpayOrderId, amount: amountPaise } } } };
    expect((await webhook(captured, 'evt_bad', 'wrong-secret')).status).toBe(400);
    expect((await mongoose.model('Order').findOne({ idempotencyKey }).lean()).paymentStatus).toBe('pending');
    const delivered = await webhook(captured, 'evt_ok');
    expect(delivered.body).toMatchObject({ success: true, data: { received: true } });
    expect((await webhook(captured, 'evt_ok')).body.data).toEqual({ duplicate: true });
    expect((await mongoose.model('Order').findOne({ idempotencyKey }).lean()).paymentStatus).toBe('paid');
    await vi.waitFor(() => expect(sent.filter((message) => message.subject.includes(placed.body.data.orderNo))).toHaveLength(1));
  });

  it('emails the customer on admin status and tracking updates without failing them when SMTP is down', async () => {
    const order = await mongoose.model('Order').findOne({ paymentStatus: 'paid' }).lean();
    const csrf = await request(app).get('/api/admin/auth/csrf/session').set('Cookie', adminCookie);
    const token = csrf.body.data.csrfToken;
    const cookie = `${adminCookie.split('; ').filter((part) => !part.startsWith('csrf_token=')).join('; ')}; csrf_token=${token}`;
    const status = await request(app).put(`/api/admin/commerce/orders/${order._id}/status`).set('Cookie', cookie).set('X-CSRF-Token', token).send({ status: 'confirmed', __v: order.__v });
    expect(status.status).toBe(200);
    await vi.waitFor(() => expect(sent.some((message) => /confirmed/i.test(message.subject))).toBe(true));
    mail.fail = true;
    const shipment = await request(app).put(`/api/admin/commerce/orders/${order._id}/shipment`).set('Cookie', cookie).set('X-CSRF-Token', token).send({ carrier: 'Synthetic Courier', trackingNo: 'TRK123', __v: status.body.data.__v });
    expect(shipment.status).toBe(200);
  });
});

describe('admin email test', () => {
  it("sends a test email and shows the provider's error and the customer account state", async () => {
    const csrf = await request(app).get('/api/admin/auth/csrf/session').set('Cookie', adminCookie);
    const token = csrf.body.data.csrfToken;
    const cookie = `${adminCookie.split('; ').filter((part) => !part.startsWith('csrf_token=')).join('; ')}; csrf_token=${token}`;
    const send = (to) => request(app).post('/api/settings/admin/system/test-email').set('Origin', SITE).set('Cookie', cookie).set('X-CSRF-Token', token).send({ to });

    mail.fail = false;
    const ok = await send('Reset@Example.test');
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ sent: true, customerAccount: 'active' });
    expect(sent.at(-1)).toMatchObject({ to: 'reset@example.test', subject: 'Blumaq Diamonds email test' });

    mail.fail = true;
    const failed = await send('nobody@example.test');
    expect(failed.body.data).toMatchObject({ sent: false, customerAccount: 'none', providerCode: '535' });
    mail.fail = false;

    expect((await send('not-an-email')).status).toBe(400);
    expect((await request(app).post('/api/settings/admin/system/test-email').set('Origin', SITE).send({ to: 'a@example.test' })).status).toBe(401);
  });
});
