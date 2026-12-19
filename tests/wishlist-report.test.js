import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import request from 'supertest';
import bcrypt from 'bcrypt';
import db from './helpers/db.js';

let app;
let adminCookie;
let productId;
const SITE = 'http://localhost:5173';
const guestA = 'guest-aaaaaaaaaaaaaaaaaaaaaaaa';
const guestB = 'guest-bbbbbbbbbbbbbbbbbbbbbbbb';

beforeAll(async () => {
  await db.setupDB();
  await import('../src/models/index.js');
  const env = {
    NODE_ENV: 'test', JWT_STAFF_SECRET: 'a'.repeat(32), JWT_CUSTOMER_SECRET: 'b'.repeat(32),
    REFRESH_TOKEN_SECRET: 'c'.repeat(32), CSRF_SECRET: 'd'.repeat(32), CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(32),
    USER_SITE_URL: SITE, ADMIN_PANEL_URL: 'http://localhost:5174',
    AUTH_LOGIN_LIMIT: 100, AUTH_ACCOUNT_LOGIN_LIMIT: 100, AUTH_REFRESH_LIMIT: 100,
  };
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  const { createRouter: auth } = await import('../src/routes/auth.js');
  const { createRouter: commerce } = await import('../src/routes/phase5-commerce.js');
  const { createRouter: customer } = await import('../src/routes/customer.js');
  app.use('/api/admin/auth', auth(env));
  app.use('/api/admin/commerce', commerce(env));
  app.use('/api/customer', customer(env));

  await mongoose.model('Staff').create({ name: 'Admin', email: 'wish-admin@test.local', passwordHash: await bcrypt.hash('SyntheticPass123!', 4), isSuperAdmin: true, status: 'active' });
  const csrf = await request(app).get('/api/admin/auth/csrf');
  const pre = csrf.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
  const login = await request(app).post('/api/admin/auth/login').set('Cookie', pre).set('X-CSRF-Token', csrf.body.data.csrfToken)
    .send({ email: 'wish-admin@test.local', password: 'SyntheticPass123!' });
  adminCookie = login.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');

  const category = await mongoose.connection.collection('categories').insertOne({ name: 'Rings', slug: 'rings', status: 'active', archivedAt: null });
  const product = await mongoose.connection.collection('products').insertOne({
    sku: 'WISH-1', name: 'Wish Ring', slug: 'wish-ring', category: category.insertedId, status: 'published', isActive: true, archivedAt: null,
    verification: 'verified', priceVerification: 'verified', pricePaise: 100000, goldKarat: 18,
  });
  productId = String(product.insertedId);
}, 120000);

afterAll(async () => { await db.teardownDB(); });

const report = async () => (await request(app).get('/api/admin/commerce/wishlists').set('Cookie', adminCookie)).body;

describe('wishlist report', () => {
  it('counts wishlists of visitors who are not signed in alongside customers', async () => {
    expect((await request(app).put('/api/customer/wishlist/guest').set('Origin', SITE).send({ guestId: guestA, products: [productId] })).status).toBe(200);
    expect((await request(app).put('/api/customer/wishlist/guest').set('Origin', SITE).send({ guestId: guestB, products: [productId, productId] })).status).toBe(200);
    const user = await mongoose.model('User').create({ name: 'Customer', email: 'wish@example.test', status: 'active' });
    await mongoose.model('Wishlist').create({ user: user._id, items: [{ product: productId }] });

    const body = await report();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ wishlistCount: 3, product: { sku: 'WISH-1' } });
  });

  it('removes an anonymous wishlist when it is emptied and rejects bad input', async () => {
    await request(app).put('/api/customer/wishlist/guest').set('Origin', SITE).send({ guestId: guestA, products: [] });
    expect((await report()).data[0].wishlistCount).toBe(2);
    expect((await request(app).put('/api/customer/wishlist/guest').set('Origin', SITE).send({ guestId: 'short', products: [] })).status).toBe(400);
    expect((await request(app).put('/api/customer/wishlist/guest').set('Origin', 'https://evil.example.test').send({ guestId: guestA, products: [productId] })).status).toBe(403);
  });
});
