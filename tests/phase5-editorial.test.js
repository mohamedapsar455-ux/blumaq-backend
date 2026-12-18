import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import db from './helpers/db.js';

const require = createRequire(import.meta.url);
const env = {
  NODE_ENV: 'test', JWT_STAFF_SECRET: 'phase5-editorial-staff-secret-'.repeat(2),
  CSRF_SECRET: 'phase5-editorial-csrf-secret-'.repeat(2),
};
let app;
let staff;
let cookie;
let csrfToken;

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  const Staff = mongoose.model('Staff');
  const Session = mongoose.model('Session');
  staff = await Staff.create({ name: 'Synthetic Editorial Admin', email: 'editorial@test.local', passwordHash: 'synthetic-hash', isSuperAdmin: true, status: 'active' });
  const session = await Session.create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'synthetic-refresh', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
  const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
  const binding = String(session._id);
  const nonce = 'editorial-csrf-nonce';
  const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
  csrfToken = `${binding}.${nonce}.${signature}`;
  cookie = `staff_token=${token}; csrf_token=${csrfToken}`;
  const { createRouter, createPublicPagesRouter } = require('../src/routes/phase5-editorial.js');
  const { errorHandler } = require('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/admin/editorial', createRouter(env));
  app.use('/api/pages', createPublicPagesRouter(env));
  app.use(errorHandler);
}, 120_000);

afterAll(async () => { await db.teardownDB(); });

describe('Phase 5 Blog and policy page APIs', () => {
  it('requires staff authentication and lists editorial data through allowlisted projections', async () => {
    expect((await request(app).get('/api/admin/editorial/blogs')).status).toBe(401);
    const response = await request(app).get('/api/admin/editorial/blogs').set('Cookie', cookie);
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([]);
  });

  it('creates unpublished blog categories and keeps published categories read-only', async () => {
    const created = await request(app).post('/api/admin/editorial/blog-categories').set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ name: 'Synthetic Stories' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.slug).toBe('synthetic-stories');
    expect(created.body.data.published).toBe(false);

    const updated = await request(app).put(`/api/admin/editorial/blog-categories/${created.body.data._id}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ name: 'Synthetic Journal', version: created.body.data.__v });
    expect(updated.status).toBe(200);
    expect(updated.body.data.slug).toBe('synthetic-stories');

    const BlogCategory = mongoose.model('BlogCategory');
    const published = await BlogCategory.create({ name: 'Published Category', slug: 'published-category', published: true });
    const denied = await request(app).put(`/api/admin/editorial/blog-categories/${published._id}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ name: 'Changed Public Name', version: published.__v });
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe('PUBLISHED_CONTENT_READ_ONLY');
  });

  it('saves and edits draft blogs with escaped content, a stable slug, and optimistic versioning', async () => {
    const category = await mongoose.model('BlogCategory').create({ name: 'Draft Category', slug: 'draft-category', published: false });
    const created = await request(app).post('/api/admin/editorial/blogs').set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ title: 'Synthetic Article', category: String(category._id), description: '<script>alert(1)</script>', briefDescription: 'Short text' });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe('draft');
    expect(created.body.data.slug).toBe('synthetic-article');
    expect(created.body.data.description).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');

    const edited = await request(app).put(`/api/admin/editorial/blogs/${created.body.data._id}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ title: 'Renamed Article', version: created.body.data.__v });
    expect(edited.status).toBe(200);
    expect(edited.body.data.slug).toBe('synthetic-article');
    const stale = await request(app).put(`/api/admin/editorial/blogs/${created.body.data._id}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ title: 'Stale Name', version: created.body.data.__v });
    expect(stale.status).toBe(409);

    const published = await mongoose.model('Blog').create({ title: 'Published', slug: 'published-blog', status: 'published', author: staff._id });
    const denied = await request(app).put(`/api/admin/editorial/blogs/${published._id}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ title: 'Changed Published', version: published.__v });
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe('PUBLISHED_CONTENT_READ_ONLY');
  });

  it('creates and revisions only draft policy pages, retaining bounded edit history', async () => {
    const created = await request(app).post('/api/admin/editorial/pages').set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ type: 'privacy-policy', contentHtml: '<img src=x onerror=alert(1)>' });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe('draft');
    expect(created.body.data.approved).toBe(false);
    expect(created.body.data.contentHtml).toBe('&lt;img src=x onerror=alert(1)&gt;');

    const edited = await request(app).put('/api/admin/editorial/pages/privacy-policy').set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ contentHtml: '<p>Second draft</p>', version: created.body.data.__v });
    expect(edited.status).toBe(200);
    expect(edited.body.data.versions).toHaveLength(1);
    expect(edited.body.data.versions[0].contentHtml).toBe('&lt;img src=x onerror=alert(1)&gt;');

    const published = await mongoose.model('Page').create({ type: 'terms-condition', contentHtml: 'Existing policy', status: 'published', approved: true });
    const denied = await request(app).put('/api/admin/editorial/pages/terms-condition').set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ contentHtml: 'Replacement', version: published.__v });
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe('PUBLISHED_CONTENT_READ_ONLY');
  });

  it('publishes a policy in one step and serves only published text to the website', async () => {
    const put = (body) => request(app).put('/api/admin/editorial/pages/shipping-and-return/publish').set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send(body);
    expect((await request(app).get('/api/pages/shipping-and-return')).status).toBe(404);
    const first = await put({ contentHtml: 'Free shipping\nAll orders ship insured & free.' });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ status: 'published', approved: true });
    const live = await request(app).get('/api/pages/shipping-and-return').expect(200);
    expect(live.body.data.content).toBe('Free shipping\nAll orders ship insured & free.');
    const second = await put({ contentHtml: '<b>Updated</b>', version: first.body.data.__v });
    expect(second.status).toBe(200);
    expect(second.body.data.versions).toHaveLength(1);
    expect((await request(app).get('/api/pages/shipping-and-return')).body.data.content).toBe('<b>Updated</b>');
    expect((await put({ contentHtml: 'Stale', version: first.body.data.__v })).status).toBe(409);
    expect((await put({ contentHtml: '   ' })).status).toBe(400);
    expect((await request(app).put('/api/admin/editorial/pages/shipping-and-return/publish').set('Cookie', cookie).send({ contentHtml: 'x' })).status).toBe(403);
    expect((await request(app).get('/api/pages/privacy-policy')).status).toBe(404); // saved earlier as a draft only
    await request(app).put('/api/admin/editorial/pages/csr-policy/publish').set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ contentHtml: 'Removed page' }).expect(200);
    expect((await request(app).get('/api/pages/csr-policy')).status).toBe(404);
  });

  it('requires CSRF and rejects protected lifecycle fields', async () => {
    const noCsrf = await request(app).post('/api/admin/editorial/pages').set('Cookie', cookie).send({ type: 'csr-policy' });
    expect(noCsrf.status).toBe(403);
    const protectedField = await request(app).post('/api/admin/editorial/blogs').set('Cookie', cookie).set('X-CSRF-Token', csrfToken)
      .send({ title: 'Bad status', status: 'published' });
    expect(protectedField.status).toBe(400);
  });
});
