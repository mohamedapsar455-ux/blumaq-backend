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

const env = { NODE_ENV: 'test', JWT_STAFF_SECRET: 'collections-staff-secret-'.repeat(3), CSRF_SECRET: 'collections-csrf-secret-'.repeat(3) };
let app; let staffCookie; let csrfToken; let images;
const admin = (method, url) => request(app)[method](url).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken);

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  const staff = await mongoose.model('Staff').create({ name: 'Synthetic Banner Admin', email: 'banner-admin@test.local', passwordHash: 'synthetic-hash', isSuperAdmin: true, status: 'active' });
  const session = await mongoose.model('Session').create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'synthetic-refresh-hash', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
  const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
  const binding = String(session._id);
  const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.nonce`).digest('base64url');
  csrfToken = `${binding}.nonce.${signature}`;
  staffCookie = `staff_token=${token}; csrf_token=${csrfToken}`;
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/admin/content', require('../src/routes/phase5-content.js').createRouter(env));
  app.use(require('../src/middleware/errorHandler.js').errorHandler);
  images = await mongoose.model('Asset').create(['one', 'two'].map((name, i) => ({
    fileId: new mongoose.Types.ObjectId(), filename: `${name}.webp`, mimeType: 'image/webp', size: 10, assetType: 'banner', status: 'active', visibility: 'public',
    checksum: `collection-checksum-${i}`, variants: [], alt: '',
  })));
}, 120_000);

afterAll(async () => { await db.teardownDB(); });

describe('Curated collections list', () => {
  it('starts with the original seven cards', async () => {
    const response = await admin('get', '/api/admin/content/collections').expect(200);
    expect(response.body.data).toMatchObject({ version: null, custom: false });
    expect(response.body.data.items).toHaveLength(7);
    expect(response.body.data.items[0]).toMatchObject({ title: 'The wedding vault', link: '/shop?tag=Bridal' });
  });

  it('saves an admin list, then rejects unsafe links and stale versions', async () => {
    const items = [
      { image: String(images[0]._id), kicker: 'Temple', title: 'Temple gold', link: '/shop?tag=Temple' },
      { image: String(images[1]._id), title: 'Gift ideas', link: 'https://blumaqdiamonds.com/shop?tag=Gift' },
    ];
    const saved = await admin('put', '/api/admin/content/collections').send({ items, version: null }).expect(200);
    expect(saved.body.data.items.map(({ title }) => title)).toEqual(['Temple gold', 'Gift ideas']);
    const reread = await admin('get', '/api/admin/content/collections').expect(200);
    expect(reread.body.data).toMatchObject({ custom: true, version: saved.body.data.version });
    expect((await admin('put', '/api/admin/content/collections').send({ items: [{ ...items[0], link: 'javascript:alert(1)' }], version: saved.body.data.version })).status).toBe(400);
    expect((await admin('put', '/api/admin/content/collections').send({ items, version: null })).status).toBe(409);
    const asset = await mongoose.model('Asset').findById(images[0]._id).lean();
    expect(asset.usage.some(({ field }) => field === 'items.image')).toBe(true);
  });

  it('keeps an original card that has no uploaded picture, but not a new card without one', async () => {
    const { version } = (await admin('get', '/api/admin/content/collections').expect(200)).body.data;
    const items = [
      { image: String(images[0]._id), kicker: 'Bridal', title: 'The wedding vault', link: '/shop?tag=Bridal' },
      { image: null, slot: 'pendants', kicker: 'Pendants', title: 'Light & lovely', link: '/category/pendants' },
    ];
    const saved = await admin('put', '/api/admin/content/collections').send({ items, version }).expect(200);
    expect(saved.body.data.items[1]).toMatchObject({ image: null, slot: 'pendants', title: 'Light & lovely' });
    const original = await mongoose.model('Asset').create({ fileId: new mongoose.Types.ObjectId(), filename: 'imported.webp', mimeType: 'image/webp', size: 10,
      assetType: 'lifestyle', status: 'active', visibility: 'public', checksum: 'collection-imported', variants: [], alt: '' });
    const withImported = [{ image: String(original._id), slot: 'bridal', kicker: 'Bridal', title: 'The wedding vault', link: '/shop?tag=Wedding' }, items[1]];
    const resaved = await admin('put', '/api/admin/content/collections').send({ items: withImported, version: saved.body.data.version }).expect(200);
    expect(resaved.body.data.items[0]).toMatchObject({ link: '/shop?tag=Wedding' });
    saved.body.data.version = resaved.body.data.version;
    const noImage = { image: null, title: 'New card', link: '/shop' };
    expect((await admin('put', '/api/admin/content/collections').send({ items: [noImage], version: saved.body.data.version })).status).toBe(400);
    expect((await admin('put', '/api/admin/content/collections').send({ items: [{ ...noImage, slot: 'unknown' }], version: saved.body.data.version })).status).toBe(400);
  });
});
