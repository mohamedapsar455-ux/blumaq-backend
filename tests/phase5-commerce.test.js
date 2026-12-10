import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import request from 'supertest';
import bcrypt from 'bcrypt';
import db from './helpers/db.js';

let app;
let cookie;

beforeAll(async () => {
  await db.setupDB();
  const env = {
    NODE_ENV: 'test', JWT_STAFF_SECRET: 'a'.repeat(32), JWT_CUSTOMER_SECRET: 'b'.repeat(32),
    REFRESH_TOKEN_SECRET: 'c'.repeat(32), CSRF_SECRET: 'd'.repeat(32), CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(32),
    USER_SITE_URL: 'http://localhost:5173', ADMIN_PANEL_URL: 'http://localhost:5174',
    AUTH_LOGIN_LIMIT: 100, AUTH_ACCOUNT_LOGIN_LIMIT: 100, AUTH_REFRESH_LIMIT: 100,
  };
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  const { createRouter: createAuthRouter } = await import('../src/routes/auth.js');
  const { createRouter: createCommerceRouter } = await import('../src/routes/phase5-commerce.js');
  app.use('/api/admin/auth', createAuthRouter(env));
  app.use('/api/admin/commerce', createCommerceRouter(env));

  await mongoose.model('Staff').create({
    name: 'Commerce test admin', email: 'commerce-admin@test.local',
    passwordHash: await bcrypt.hash('SyntheticPass123!', 4), isSuperAdmin: true, status: 'active',
  });
  const csrf = await request(app).get('/api/admin/auth/csrf');
  const preauthCookie = csrf.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
  const login = await request(app).post('/api/admin/auth/login').set('Cookie', preauthCookie)
    .set('X-CSRF-Token', csrf.body.data.csrfToken)
    .send({ email: 'commerce-admin@test.local', password: 'SyntheticPass123!' });
  cookie = login.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');

  const customer = await mongoose.model('User').create({
    name: 'Synthetic Customer', email: 'customer@example.test', phone: '9000000000', status: 'active',
    passwordHash: 'never-return-this', tokenVersion: 7, legacyId: 'fixture-user',
    marketingConsent: { email: true },
    addresses: [{ name: 'Synthetic Customer', phone: '9000000000', line1: '1 Test Road', city: 'Pune', state: 'MH', pincode: '411001' }],
  });
  await mongoose.model('Order').create({
    orderNo: 'TEST-ORDER-001', user: customer._id,
    customerSnapshot: { name: customer.name, email: customer.email, phone: customer.phone },
    shippingAddress: { name: 'Synthetic Customer', line1: '1 Test Road', city: 'Pune' },
    items: [{ sku: 'TEST-SKU', name: 'Synthetic Ring', qty: 1, unitPricePaise: 100000, priceBreakdown: { gold: 100000 }, lineTotalPaise: 100000 }],
    totals: { subtotal: 100000, discount: 0, tax: 0, shipping: 0, grandTotal: 100000 },
    paymentStatus: 'pending', status: 'pending', idempotencyKey: 'fixture-idempotency-secret', legacyId: 'fixture-order',
  });
}, 120000);

afterAll(async () => { await db.teardownDB(); });

describe('read-only Phase 5 commerce admin endpoints', () => {
  it('requires staff authentication and returns bounded, allowlisted customer data', async () => {
    expect((await request(app).get('/api/admin/commerce/customers')).status).toBe(401);
    const list = await request(app).get('/api/admin/commerce/customers?q=customer&limit=10').set('Cookie', cookie);
    expect(list.status).toBe(200);
    expect(list.body.pagination.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({ name: 'Synthetic Customer', email: 'customer@example.test' });
    for (const key of ['passwordHash', 'tokenVersion', 'legacyId', 'marketingConsent']) expect(list.body.data[0]).not.toHaveProperty(key);

    const detail = await request(app).get(`/api/admin/commerce/customers/${list.body.data[0]._id}`).set('Cookie', cookie);
    expect(detail.status).toBe(200);
    expect(detail.body.data.addresses[0].line1).toBe('1 Test Road');
    expect(detail.body.data).not.toHaveProperty('passwordHash');
  });

  it('filters and returns allowlisted order data without mutation or internal pricing/payment fields', async () => {
    const list = await request(app).get('/api/admin/commerce/orders?status=pending&q=TEST-ORDER').set('Cookie', cookie);
    expect(list.status).toBe(200);
    expect(list.body.pagination.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({ orderNo: 'TEST-ORDER-001', status: 'pending', customerSnapshot: { name: 'Synthetic Customer' } });
    expect(list.body.data[0]).not.toHaveProperty('shippingAddress');
    expect(list.body.data[0]).not.toHaveProperty('idempotencyKey');
    const id = String((await mongoose.model('Order').findOne({ orderNo: 'TEST-ORDER-001' }))._id);
    const detail = await request(app).get(`/api/admin/commerce/orders/${id}`).set('Cookie', cookie);
    expect(detail.status).toBe(200);
    expect(detail.body.data.items[0]).toMatchObject({ sku: 'TEST-SKU', qty: 1 });
    expect(detail.body.data.items[0]).not.toHaveProperty('priceBreakdown');
    expect(detail.body.data).not.toHaveProperty('idempotencyKey');
    expect(await mongoose.model('Order').countDocuments({ orderNo: 'TEST-ORDER-001', status: 'pending' })).toBe(1);
  });

  it('rejects invalid IDs and query parameters', async () => {
    expect((await request(app).get('/api/admin/commerce/customers/not-an-id').set('Cookie', cookie)).status).toBe(400);
    expect((await request(app).get('/api/admin/commerce/orders?status=unknown').set('Cookie', cookie)).status).toBe(400);
  });
});
