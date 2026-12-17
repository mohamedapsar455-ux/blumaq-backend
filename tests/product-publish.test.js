import { afterAll, beforeAll, expect, it } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import db from './helpers/db.js';

const require = createRequire(import.meta.url);
const env = { NODE_ENV: 'test', JWT_STAFF_SECRET: 'product-publish-staff-secret-'.repeat(2), CSRF_SECRET: 'product-publish-csrf-secret-'.repeat(2), REFRESH_TOKEN_SECRET: 'product-publish-hash-secret-'.repeat(2) };
const D = (value) => mongoose.Types.Decimal128.fromString(String(value));
let app; let cookie; let csrfToken;

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  const staff = await mongoose.model('Staff').create({ name: 'Publisher', email: 'publisher@test.local', passwordHash: 'synthetic-hash', isSuperAdmin: true, status: 'active' });
  const session = await mongoose.model('Session').create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'synthetic-refresh', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
  const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
  const nonce = 'publish-csrf-nonce'; const binding = String(session._id);
  const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
  csrfToken = `${binding}.${nonce}.${signature}`; cookie = `staff_token=${token}; csrf_token=${csrfToken}`;
  const { createRouter } = require('../src/routes/products.js');
  const { errorHandler } = require('../src/middleware/errorHandler.js');
  app = express(); app.use(express.json()); app.use(cookieParser()); app.use('/api/products', createRouter(env)); app.use(errorHandler);
}, 120_000);

afterAll(async () => { await db.teardownDB(); });

it('adds a tag to a formula-priced product and publishes it', async () => {
  const past = new Date('2026-01-01T00:00:00.000Z');
  await mongoose.model('MetalRate').create([{ metal: 'gold', karat: 18, ratePerG: D('9055'), effectiveFrom: past }, { metal: 'gold', karat: 22, ratePerG: D('10950'), effectiveFrom: past }]);
  await mongoose.model('DiamondRate').create({ quality: 'EF-VVS', ratePerCt: D('75000'), effectiveFrom: past });
  await mongoose.model('Tag').create({ name: 'New Year Offer', slug: 'new-year-offer' });
  const category = await mongoose.model('Category').create({ name: 'Earrings', slug: 'earrings' });
  const asset = await mongoose.model('Asset').create({ fileId: new mongoose.Types.ObjectId(), filename: 'p.webp', mimeType: 'image/webp', assetType: 'product_image', size: 64, checksum: 'publish-p' });
  const product = await mongoose.model('Product').create({
    sku: '18DE1001', slug: '18de1001', name: 'Floral Drop Studs', category: category._id, goldKarat: 18,
    grossWeightG: D('5.73'), diamondWeightCt: D('0.54'), netWeightG: D('5.622'), goldWeightG: D('5.622'), wastagePercent: 15, makingChargePerG: D('1500'),
    clarity: 'VVS', color: 'EF', taxPercent: 3, pricePaise: 18720002, thumbnail: asset._id, images: [{ asset: asset._id }],
    verification: 'verified', priceVerification: 'verified', status: 'draft',
  });

  const send = (method, path, body) => request(app)[method](`/api/products${path}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send(body);
  const saved = await send('put', `/${product._id}`, { tags: ['New Year Offer'], version: product.__v });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.data.tags).toEqual(['New Year Offer']);
  const published = await send('post', `/${product._id}/publish`, { version: saved.body.data.__v });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  expect(published.body.data.status).toBe('published');
});
