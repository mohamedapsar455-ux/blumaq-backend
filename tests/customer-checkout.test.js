import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import request from 'supertest';
import db from './helpers/db.js';

let app;
let productId;

const SITE = 'https://shop.example.test';
const cartItem = () => ({ product: String(productId), purity: '18 KT', qty: 2 });
const contact = { name: 'Synthetic Buyer', phone: '9000000001', email: 'Buyer@Example.test' };
const key = () => `test-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

beforeAll(async () => {
  await db.setupDB();
  await import('../src/models/index.js');
  const env = {
    NODE_ENV: 'test', JWT_CUSTOMER_SECRET: 'b'.repeat(32), REFRESH_TOKEN_SECRET: 'c'.repeat(32),
    CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(32), USER_SITE_URL: SITE, AUTH_LOGIN_LIMIT: 100, ORDER_ENQUIRY_LIMIT: 100,
  };
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  const { createRouter } = await import('../src/routes/customer.js');
  app.use('/api/customer', createRouter(env));

  const inserted = await mongoose.connection.collection('products').insertOne({
    sku: 'SYN-RING-1', name: 'Synthetic Ring', slug: 'syn-ring-1', status: 'published', isActive: true, archivedAt: null,
    verification: 'verified', priceVerification: 'verified', pricePaise: 5_000_000, goldKarat: 18,
  });
  productId = inserted.insertedId;
}, 120000);

afterAll(async () => { await db.teardownDB(); });

describe('customer sign-in', () => {
  it('registers with mobile and PAN, then signs in with only email and password', async () => {
    const registered = await request(app).post('/api/customer/register').set('Origin', SITE)
      .send({ name: 'Login Tester', email: 'login@example.test', phone: '9000000002', pan: 'ABCDE1234F', password: 'SecurePass123!' });
    expect(registered.status).toBe(201);
    const login = await request(app).post('/api/customer/login').set('Origin', SITE).send({ email: 'LOGIN@example.test', password: 'SecurePass123!' });
    expect(login.status).toBe(200);
    expect(login.headers['set-cookie'].join(';')).toContain('customer_token=');
    const wrong = await request(app).post('/api/customer/login').set('Origin', SITE).send({ email: 'login@example.test', password: 'WrongPass123!' });
    expect(wrong.status).toBe(401);
  });

  it('accepts the www form of the site origin and rejects other sites', async () => {
    const www = await request(app).post('/api/customer/login').set('Origin', 'https://www.shop.example.test').send({ email: 'login@example.test', password: 'SecurePass123!' });
    expect(www.status).toBe(200);
    const other = await request(app).post('/api/customer/login').set('Origin', 'https://evil.example.test').send({ email: 'login@example.test', password: 'SecurePass123!' });
    expect(other.status).toBe(403);
  });
});

describe('order enquiry checkout', () => {
  it('creates a pending, server-priced order for a guest', async () => {
    const response = await request(app).post('/api/customer/order-enquiry').set('Origin', SITE).send({
      items: [cartItem()], contact, address: { line1: '1 Test Road', city: 'Madurai', pincode: '625001' }, idempotencyKey: key(),
    });
    expect(response.status).toBe(201);
    expect(response.body.data.orderNo).toMatch(/^BD\d{6}-[A-F0-9]{6}$/);
    const order = await mongoose.model('Order').findOne({ orderNo: response.body.data.orderNo }).lean();
    expect(order.status).toBe('pending');
    expect(order.paymentStatus).toBe('pending');
    expect(order.paymentMethod).toBe('enquiry');
    expect(order.customerSnapshot).toMatchObject({ name: 'Synthetic Buyer', phone: '9000000001', email: 'buyer@example.test' });
    expect(order.items[0]).toMatchObject({ sku: 'SYN-RING-1', qty: 2, unitPricePaise: 5_000_000, lineTotalPaise: 10_000_000 });
    expect(order.totals.grandTotal).toBe(10_000_000);
    expect(order.shippingAddress).toMatchObject({ line1: '1 Test Road', city: 'Madurai', pincode: '625001' });
  });

  it('ignores client prices, is idempotent, and links signed-in customers', async () => {
    const login = await request(app).post('/api/customer/login').set('Origin', SITE).send({ email: 'login@example.test', password: 'SecurePass123!' });
    const cookie = login.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
    const idempotencyKey = key();
    const body = { items: [cartItem()], contact, storePickup: true, idempotencyKey };
    const first = await request(app).post('/api/customer/order-enquiry').set('Origin', SITE).set('Cookie', cookie).send(body);
    const second = await request(app).post('/api/customer/order-enquiry').set('Origin', SITE).set('Cookie', cookie).send(body);
    expect(first.status).toBe(201);
    expect(second.body.data.orderNo).toBe(first.body.data.orderNo);
    expect(await mongoose.model('Order').countDocuments({ idempotencyKey })).toBe(1);
    const order = await mongoose.model('Order').findOne({ idempotencyKey }).lean();
    expect(order.storePickup).toBe(true);
    expect(String(order.user)).toBe(String((await mongoose.model('User').findOne({ email: 'login@example.test' }))._id));
    const history = await request(app).get('/api/customer/orders').set('Cookie', cookie);
    expect(history.body.data.map((row) => row.orderNo)).toContain(first.body.data.orderNo);

    const tampered = await request(app).post('/api/customer/order-enquiry').set('Origin', SITE)
      .send({ ...body, idempotencyKey: key(), items: [{ ...cartItem(), unitPricePaise: 1 }] });
    expect(tampered.status).toBe(400);
  });

  it('requires a delivery address unless the order is a store pickup', async () => {
    const response = await request(app).post('/api/customer/order-enquiry').set('Origin', SITE).send({ items: [cartItem()], contact, idempotencyKey: key() });
    expect(response.status).toBe(400);
    expect(await mongoose.model('Order').countDocuments({ 'customerSnapshot.phone': '9000000001', storePickup: false, 'shippingAddress.line1': { $exists: false } })).toBe(0);
  });
});

describe('coupons at checkout', () => {
  const coupon = (fields) => mongoose.model('Coupon').create({ status: 'active', perCustomerLimit: 1, ...fields });

  it('lists live coupons and applies a capped percentage discount in the quote', async () => {
    await coupon({ code: 'TEN', title: 'Ten percent', discountType: 'percentage', value: 10, maxDiscountPaise: 500_000 });
    await coupon({ code: 'OFFLINE', discountType: 'flat', value: 100, status: 'inactive' });
    await coupon({ code: 'OLD', discountType: 'flat', value: 100, expiresAt: new Date(Date.now() - 1000) });
    const list = await request(app).get('/api/customer/coupons');
    expect(list.body.data.map((row) => row.code)).toEqual(['TEN']);
    expect(list.body.data[0].description).toBe('10% off (up to ₹5,000)');

    const quote = await request(app).post('/api/customer/cart/quote').set('Origin', SITE).send({ items: [cartItem()], couponCode: 'ten' });
    expect(quote.body.data).toMatchObject({ subtotalPaise: 10_000_000, discountPaise: 500_000, totalPaise: 9_500_000, coupon: { code: 'TEN' } });
    const bad = await request(app).post('/api/customer/cart/quote').set('Origin', SITE).send({ items: [cartItem()], couponCode: 'OFFLINE' });
    expect(bad.body.data).toMatchObject({ discountPaise: 0, totalPaise: 10_000_000, couponError: 'This coupon code is not valid or has expired' });
  });

  it('applies the coupon to the order, counts usage and enforces limits', async () => {
    await coupon({ code: 'FLAT1000', discountType: 'flat', value: 100_000, minOrderPaise: 1_000_000, usageLimit: 2 });
    const place = (phone) => request(app).post('/api/customer/order-enquiry').set('Origin', SITE).send({
      items: [cartItem()], contact: { ...contact, phone }, storePickup: true, couponCode: 'FLAT1000', idempotencyKey: key(),
    });
    const first = await place('9111111111');
    expect(first.status).toBe(201);
    const order = await mongoose.model('Order').findOne({ orderNo: first.body.data.orderNo }).lean();
    expect(order.coupon).toMatchObject({ code: 'FLAT1000', discountPaise: 100_000 });
    expect(order.totals).toMatchObject({ subtotal: 10_000_000, discount: 100_000, grandTotal: 9_900_000 });

    const again = await place('9111111111');
    expect(again.status).toBe(400);
    expect(again.body.error.message).toBe('You have already used this coupon');
    expect((await place('9222222222')).status).toBe(201);
    const third = await place('9333333333');
    expect(third.body.error.message).toBe('This coupon has been fully redeemed');
    expect((await mongoose.model('Coupon').findOne({ code: 'FLAT1000' })).usedCount).toBe(2);
  });
});
