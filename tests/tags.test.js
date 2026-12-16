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
  NODE_ENV: 'test', JWT_STAFF_SECRET: 'tags-test-staff-secret-'.repeat(3),
  CSRF_SECRET: 'tags-test-csrf-secret-'.repeat(3),
};
let app;
let staffCookie;
let csrfToken;
let categoryId;

const admin = (method, url) => request(app)[method](url).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken);

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  const Staff = mongoose.model('Staff');
  const Session = mongoose.model('Session');
  const staff = await Staff.create({ name: 'Synthetic Tag Admin', email: 'tag-admin@test.local', passwordHash: 'synthetic-hash', isSuperAdmin: true, status: 'active' });
  const session = await Session.create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'synthetic-refresh-hash', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
  const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
  const nonce = 'synthetic-csrf-nonce';
  const binding = String(session._id);
  const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
  csrfToken = `${binding}.${nonce}.${signature}`;
  staffCookie = `staff_token=${token}; csrf_token=${csrfToken}`;
  const { errorHandler } = require('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/tags', require('../src/routes/tags.js').createRouter(env));
  app.use('/api/products', require('../src/routes/products.js').createRouter(env));
  app.use(errorHandler);
  categoryId = String((await mongoose.model('Category').create({ name: 'Rings', slug: 'rings' }))._id);
}, 120_000);

afterAll(async () => { await db.teardownDB(); });

describe('Tags', () => {
  it('creates the original six tags on first use and lists them publicly', async () => {
    const response = await request(app).get('/api/tags').expect(200);
    expect(response.body.data.map(({ name }) => name)).toEqual(['Bestseller', 'New', 'Bridal', 'Signature', 'Gift', 'For Him']);
    expect(response.body.data[0]).toMatchObject({ slug: 'bestseller', productCount: 0, showOnHome: true });
  });

  it('requires staff auth to create and rejects duplicate names in any letter case', async () => {
    expect((await request(app).post('/api/tags').send({ name: 'Temple' })).status).toBe(401);
    const created = await admin('post', '/api/tags').send({ name: '  Temple   Collection ', description: 'Heritage designs' }).expect(201);
    expect(created.body.data).toMatchObject({ name: 'Temple Collection', slug: 'temple-collection', status: 'active' });
    expect((await admin('post', '/api/tags').send({ name: 'temple collection' })).status).toBe(409);
  });

  it('lets a product carry several tags and stores the tag spelling', async () => {
    const response = await admin('post', '/api/products').send({ name: 'Synthetic ring', category: categoryId, tags: ['bridal', 'TEMPLE COLLECTION'] });
    expect(response.status).toBe(201);
    expect(response.body.data.tags).toEqual(['Bridal', 'Temple Collection']);
    const rejected = await admin('post', '/api/products').send({ name: 'Synthetic ring 2', category: categoryId, tags: ['No Such Tag'] });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('INVALID_TAG');
  });

  it('renames the tag on products, then archiving removes it from them', async () => {
    const list = await admin('get', '/api/tags/admin/list').expect(200);
    const temple = list.body.data.find(({ name }) => name === 'Temple Collection');
    expect(temple.productCount).toBe(1);
    await admin('put', `/api/tags/${temple._id}`).send({ name: 'Temple', version: temple.__v }).expect(200);
    const Product = mongoose.model('Product');
    expect((await Product.findOne({ name: 'Synthetic ring' }).lean()).tags).toEqual(['Bridal', 'Temple']);
    const archived = await admin('delete', `/api/tags/${temple._id}`).expect(200);
    expect(archived.body.data).toEqual({ archived: true, removedFrom: 1 });
    expect((await Product.findOne({ name: 'Synthetic ring' }).lean()).tags).toEqual(['Bridal']);
    await admin('post', '/api/tags').send({ name: 'Temple' }).expect(201);
  });

  it('offers active tags in the product form options', async () => {
    const response = await admin('get', '/api/products/admin/options').expect(200);
    expect(response.body.data.tags.map(({ name }) => name)).toContain('Temple');
  });
});
