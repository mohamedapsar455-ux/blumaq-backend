import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import bcrypt from 'bcrypt';
import db from './helpers/db.js';

let app;
let cookie;
let env;

beforeAll(async () => {
  await db.setupDB();
  env = {
    NODE_ENV: 'test', JWT_STAFF_SECRET: 'a'.repeat(32), JWT_CUSTOMER_SECRET: 'b'.repeat(32),
    REFRESH_TOKEN_SECRET: 'c'.repeat(32), CSRF_SECRET: 'd'.repeat(32), CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(32),
    USER_SITE_URL: 'http://localhost:5173', ADMIN_PANEL_URL: 'http://localhost:5174',
    DEV_PREVIEW_DRAFTS: 'false', UPLOAD_MAX_IMAGE_MB: 5, UPLOAD_MAX_VIDEO_MB: 50,
  };
  const { createApp } = await import('../src/app.js');
  app = createApp(env);
  const Staff = mongoose.model('Staff');
  await Staff.create({ name: 'Rates test admin', email: 'rates-admin@test.local', passwordHash: await bcrypt.hash('SyntheticPass123!', 4), isSuperAdmin: true, status: 'active' });

  const csrf = await request(app).get('/api/admin/auth/csrf');
  const preauthCookie = csrf.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
  const login = await request(app).post('/api/admin/auth/login').set('Cookie', preauthCookie)
    .set('X-CSRF-Token', csrf.body.data.csrfToken).send({ email: 'rates-admin@test.local', password: 'SyntheticPass123!' });
  cookie = login.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
}, 120000);

afterAll(async () => { await db.teardownDB(); });

async function mutationCsrf() {
  const response = await request(app).get('/api/admin/auth/csrf/session').set('Cookie', cookie);
  const csrfCookies = response.headers['set-cookie'].map((item) => item.split(';')[0]).join('; ');
  return { token: response.body.data.csrfToken, cookie: `${cookie}; ${csrfCookies}` };
}

describe('admin rate management', () => {
  it('lists rate history and appends a validated gold rate with an audit record', async () => {
    const auth = await mutationCsrf();
    const body = { metal: 'gold', karat: 22, ratePerG: '1234.5678', effectiveFrom: '2026-01-02T03:04:05.000Z' };
    const created = await request(app).post('/api/admin/rates/metals').set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token).send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.ratePerG).toBe('1234.5678');

    const duplicate = await request(app).post('/api/admin/rates/metals').set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token).send(body);
    expect(duplicate.status).toBe(409);
    const listed = await request(app).get('/api/admin/rates/metals').set('Cookie', cookie);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);
    expect(await mongoose.model('AuditLog').countDocuments({ action: 'pricing.metal_rate.create' })).toBe(1);
  });

  it('rejects invalid rates and protects writes behind staff auth and CSRF', async () => {
    const invalid = await request(app).post('/api/admin/rates/diamonds').send({ quality: 'VVS', ratePerCt: '-1', effectiveFrom: 'bad' });
    expect(invalid.status).toBe(401);
    const auth = await mutationCsrf();
    const noCsrf = await request(app).post('/api/admin/rates/diamonds').set('Cookie', auth.cookie).send({ quality: 'VVS', ratePerCt: '10', effectiveFrom: '2026-01-02T03:04:05.000Z' });
    expect(noCsrf.status).toBe(403);
    const invalidAuthed = await request(app).post('/api/admin/rates/diamonds').set('Cookie', auth.cookie).set('X-CSRF-Token', auth.token)
      .send({ quality: 'VVS', ratePerCt: '-1', effectiveFrom: 'bad', extra: true });
    expect(invalidAuthed.status).toBe(400);
  });
});
