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
  const { createRouter: createCouponRouter } = await import('../src/routes/phase5-coupons.js');
  app.use('/api/admin/auth', createAuthRouter(env));
  app.use('/api/admin/coupons', createCouponRouter(env));

  await mongoose.model('Staff').create({
    name: 'Coupon test admin', email: 'coupon-admin@test.local',
    passwordHash: await bcrypt.hash('SyntheticPass123!', 4), isSuperAdmin: true, status: 'active',
  });
  await mongoose.model('Coupon').create([
    { code: 'DRAFT5', discountType: 'percentage', value: 5, status: 'inactive' },
    { code: 'ACTIVE5', discountType: 'flat', value: 500, status: 'active' },
  ]);
  const csrf = await request(app).get('/api/admin/auth/csrf');
  const preauthCookie = csrf.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
  const login = await request(app).post('/api/admin/auth/login').set('Cookie', preauthCookie)
    .set('X-CSRF-Token', csrf.body.data.csrfToken)
    .send({ email: 'coupon-admin@test.local', password: 'SyntheticPass123!' });
  cookie = login.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
}, 120000);

afterAll(async () => { await db.teardownDB(); });

async function mutationCsrf() {
  const response = await request(app).get('/api/admin/auth/csrf/session').set('Cookie', cookie);
  const csrfCookies = response.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
  return { token: response.body.data.csrfToken, cookie: `${cookie}; ${csrfCookies}` };
}

describe('Admin coupon draft management', () => {
  it('lists bounded coupon data and excludes internal archive fields', async () => {
    expect((await request(app).get('/api/admin/coupons')).status).toBe(401);
    const response = await request(app).get('/api/admin/coupons?q=draft&status=inactive&limit=5').set('Cookie', cookie);
    expect(response.status).toBe(200);
    expect(response.body.pagination.total).toBe(1);
    expect(response.body.data[0]).toMatchObject({ code: 'DRAFT5', status: 'inactive', __v: 0 });
    expect(response.body.data[0]).not.toHaveProperty('archivedAt');
  });

  it('creates only inactive drafts with strict fields and an audit event', async () => {
    const auth = await mutationCsrf();
    const body = {
      code: 'new-save', title: 'Synthetic draft', discountType: 'flat', value: 250,
      minOrderPaise: 1000, startsAt: '2027-01-01T00:00:00.000Z', expiresAt: '2027-02-01T00:00:00.000Z',
      perCustomerLimit: 2,
    };
    const created = await request(app).post('/api/admin/coupons').set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token).send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ code: 'NEW-SAVE', status: 'inactive', usedCount: 0, __v: 0 });
    expect(created.body.data).not.toHaveProperty('archivedAt');
    expect(await mongoose.model('AuditLog').countDocuments({ action: 'coupon.create_draft' })).toBe(1);

    const activationAttempt = await request(app).post('/api/admin/coupons').set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token)
      .send({ ...body, code: 'ACTIVATE', status: 'active' });
    expect(activationAttempt.status).toBe(400);
  });

  it('updates only inactive drafts with a current version and rejects stale versions', async () => {
    const auth = await mutationCsrf();
    const draft = await mongoose.model('Coupon').findOne({ code: 'DRAFT5' }).lean();
    const updated = await request(app).put(`/api/admin/coupons/${draft._id}`).set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token)
      .send({ title: 'Updated draft', version: draft.__v });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ title: 'Updated draft', __v: draft.__v + 1, status: 'inactive' });

    const stale = await request(app).put(`/api/admin/coupons/${draft._id}`).set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token)
      .send({ title: 'Stale draft', version: draft.__v });
    expect(stale.status).toBe(409);

    const active = await mongoose.model('Coupon').findOne({ code: 'ACTIVE5' }).lean();
    const activeUpdate = await request(app).put(`/api/admin/coupons/${active._id}`).set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token)
      .send({ title: 'Edited while active', version: active.__v });
    expect(activeUpdate.status).toBe(200);
    expect((await mongoose.model('Coupon').findById(active._id)).title).toBe('Edited while active');
  });

  it('activates, deactivates and deletes coupons, freeing the code for reuse', async () => {
    const auth = await mutationCsrf();
    const send = (method, url, body) => request(app)[method](url).set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token).send(body);
    const createdCoupon = await send('post', '/api/admin/coupons', { code: 'TOGGLE10', discountType: 'percentage', value: 10 });
    expect(createdCoupon.body.data.status).toBe('inactive');
    const on = await send('put', `/api/admin/coupons/${createdCoupon.body.data._id}/status`, { status: 'active', version: createdCoupon.body.data.__v });
    expect(on.status).toBe(200);
    expect(on.body.data.status).toBe('active');
    const off = await send('put', `/api/admin/coupons/${createdCoupon.body.data._id}/status`, { status: 'inactive', version: on.body.data.__v });
    expect(off.body.data.status).toBe('inactive');
    expect((await send('delete', `/api/admin/coupons/${createdCoupon.body.data._id}`)).status).toBe(200);
    const list = await request(app).get('/api/admin/coupons?q=TOGGLE10').set('Cookie', auth.cookie);
    expect(list.body.data).toHaveLength(0);
    expect((await send('post', '/api/admin/coupons', { code: 'TOGGLE10', discountType: 'flat', value: 50000 })).status).toBe(201);
    expect((await send('post', '/api/admin/coupons', { code: 'TOOMUCH', discountType: 'percentage', value: 150 })).status).toBe(400);
  });
});
