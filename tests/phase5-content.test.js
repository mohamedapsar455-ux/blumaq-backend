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
  NODE_ENV: 'test', JWT_STAFF_SECRET: 'phase5-test-staff-secret-'.repeat(3),
  CSRF_SECRET: 'phase5-test-csrf-secret-'.repeat(3),
};
let app;
let staff;
let session;
let staffCookie;
let csrfToken;

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  const Staff = mongoose.model('Staff');
  const Session = mongoose.model('Session');
  staff = await Staff.create({ name: 'Synthetic Content Admin', email: 'content-admin@test.local', passwordHash: 'synthetic-hash', isSuperAdmin: true, status: 'active' });
  session = await Session.create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'synthetic-refresh-hash', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
  const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
  const nonce = 'synthetic-csrf-nonce';
  const binding = String(session._id);
  const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
  csrfToken = `${binding}.${nonce}.${signature}`;
  staffCookie = `staff_token=${token}; csrf_token=${csrfToken}`;
  const { createRouter } = require('../src/routes/phase5-content.js');
  const { errorHandler } = require('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/admin/content', createRouter(env));
  app.use('/api/homepage', require('../src/routes/homepage.js').createRouter(env));
  app.use('/api/products', require('../src/routes/products.js').createRouter(env));
  app.use('/api/categories', require('../src/routes/categories.js').createRouter(env));
  app.use(errorHandler);
}, 120_000);

afterAll(async () => { await db.teardownDB(); });

describe('Phase 5 Banner and Announcement APIs', () => {
  it('requires staff permission for banner listing', async () => {
    expect((await request(app).get('/api/admin/content/banners')).status).toBe(401);
    const response = await request(app).get('/api/admin/content/banners').set('Cookie', staffCookie);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, data: [], pagination: { total: 0 } });
  });

  it('returns populated desktop and mobile images for published hero banners', async () => {
    const Asset = mongoose.model('Asset');
    const Banner = mongoose.model('Banner');
    const [desktop, mobile] = await Asset.create(['desktop', 'mobile'].map(filename => ({
      fileId: new mongoose.Types.ObjectId(), filename: `${filename}.webp`, mimeType: 'image/webp',
      assetType: 'banner', size: 64, checksum: `hero-${filename}`,
    })));
    await Banner.create({ type: 'hero', image: desktop._id, mobileImage: mobile._id, published: true, displayOrder: 0 });

    const response = await request(app).get('/api/homepage');
    expect(response.status).toBe(200);
    expect(response.body.data.banners[0].image).toMatchObject({ _id: String(desktop._id), filename: 'desktop.webp' });
    expect(response.body.data.banners[0].mobileImage).toMatchObject({ _id: String(mobile._id), filename: 'mobile.webp' });
  });

  it('creates only unpublished banners, rejects mass assignment, and enforces versioned updates', async () => {
    const forbidden = await request(app).post('/api/admin/content/banners').set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ type: 'hero', published: true });
    expect(forbidden.status).toBe(400);

    const created = await request(app).post('/api/admin/content/banners').set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ type: 'hero', displayOrder: 0, bigTitle: 'Synthetic hero' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.published).toBe(false);
    expect(created.body.data.bigTitle).toBe('Synthetic hero');
    const id = created.body.data._id;
    const version = created.body.data.__v;

    const updated = await request(app).put(`/api/admin/content/banners/${id}`).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ version, bigTitle: 'Updated synthetic hero' });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.data.__v).toBe(version + 1);
    const stale = await request(app).put(`/api/admin/content/banners/${id}`).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ version, bigTitle: 'Stale update' });
    expect(stale.status).toBe(409);
    expect(await mongoose.model('AuditLog').countDocuments({ entity: 'banner' })).toBe(2);
  });

  it('publishes, unpublishes, and deletes a banner with permission, CSRF, version, and asset cleanup', async () => {
    const Asset = mongoose.model('Asset');
    const image = await Asset.create({ fileId: new mongoose.Types.ObjectId(), filename: 'publish-banner.webp', mimeType: 'image/webp', assetType: 'banner', size: 64, checksum: 'publish-banner' });
    const path = '/api/admin/content/banners';
    const create = await request(app).post(path).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ type: 'hero', image: String(image._id), bigTitle: 'Live banner' });
    expect(create.status, JSON.stringify(create.body)).toBe(201);
    const banner = create.body.data;
    const filtered = await request(app).get(path).set('Cookie', staffCookie).query({ q: 'hero' });
    expect(filtered.body.data.some(({ _id }) => _id === banner._id)).toBe(true);

    expect((await request(app).put(`${path}/${banner._id}/publication`).set('Cookie', staffCookie).send({ published: true, version: banner.__v })).status).toBe(403);
    const published = await request(app).put(`${path}/${banner._id}/publication`).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ published: true, version: banner.__v });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.data.published).toBe(true);
    expect((await request(app).get('/api/homepage')).body.data.banners.some(({ _id }) => _id === banner._id)).toBe(true);

    const unpublished = await request(app).put(`${path}/${banner._id}/publication`).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ published: false, version: published.body.data.__v });
    expect(unpublished.status).toBe(200);
    expect((await request(app).get('/api/homepage')).body.data.banners.some(({ _id }) => _id === banner._id)).toBe(false);

    const removed = await request(app).delete(`${path}/${banner._id}`).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ version: unpublished.body.data.__v });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(await mongoose.model('Banner').exists({ _id: banner._id })).toBeNull();
    expect((await Asset.findById(image._id)).usage).toHaveLength(0);
  });

  it('escapes announcement text and keeps a single active announcement on publication', async () => {
    const Announcement = mongoose.model('Announcement');
    const other = await Announcement.create({ text: 'Existing', status: 'active' });
    const created = await request(app).post('/api/admin/content/announcements').set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ text: '<img src=x onerror=alert(1)>' });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe('inactive');
    expect(created.body.data.text).toBe('&lt;img src=x onerror=alert(1)&gt;');

    const activated = await request(app).put(`/api/admin/content/announcements/${created.body.data._id}`).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken)
      .send({ version: created.body.data.__v, status: 'active' });
    expect(activated.status).toBe(200);
    expect(activated.body.data.publishedAt).toBeTruthy();
    expect(await Announcement.countDocuments({ status: 'active' })).toBe(1);
    const deactivated = await Announcement.findById(other._id);
    expect(deactivated.status).toBe('inactive');
    expect(deactivated.publishedAt).toBeUndefined();
    expect(deactivated.__v).toBe(other.__v + 1);
    const auditEvents = await mongoose.model('AuditLog').find({ entity: 'announcement' }).select('action').lean();
    expect(auditEvents.map(({ action }) => action)).toEqual(expect.arrayContaining(['announcement.create','announcement.update','announcement.deactivate']));
  });

  it('requires session CSRF for banner and announcement mutations', async () => {
    const response = await request(app).post('/api/admin/content/banners').set('Cookie', staffCookie).send({ type: 'hero' });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('CSRF_INVALID');
  });

  it('publishes only an active public video and keeps its GridFS reference in sync', async () => {
    const Asset = mongoose.model('Asset');
    const [first, second, privateVideo] = await Asset.create(['first', 'second', 'private'].map((name) => ({
      fileId: new mongoose.Types.ObjectId(), filename: `${name}.mp4`, mimeType: 'video/mp4',
      assetType: 'video', size: 64, checksum: name, visibility: name === 'private' ? 'private' : 'public',
    })));
    const path = '/api/admin/content/brand-video';
    const save = (video, version) => request(app).put(path).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken).send({ video, version });

    expect((await request(app).get(path)).status).toBe(401);
    const available = await request(app).get(path).set('Cookie', staffCookie);
    expect(available.body.data.videos.map(({ _id }) => _id)).toEqual([String(first._id), String(second._id)]);
    expect((await request(app).put(path).set('Cookie', staffCookie).send({ video: first._id, version: null })).status).toBe(403);
    expect((await save(privateVideo._id, null)).status).toBe(400);

    const created = await save(first._id, null);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect((await save(second._id, null)).status).toBe(409);
    const saved = await save(second._id, created.body.data.version);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const homepage = await request(app).get('/api/homepage');
    expect(homepage.status, JSON.stringify(homepage.body)).toBe(200);
    const section = homepage.body.data.sections.find(({ key }) => key === 'brand_video');
    expect(section.videos[0].video._id).toBe(String(second._id));
    expect((await Asset.findById(first._id)).usage).toHaveLength(0);
    expect((await Asset.findById(second._id)).usage[0].docId.toString()).toBe(section._id);
  });

  it('saves editable review links, FAQ entries and reels for the public homepage', async () => {
    const path = '/api/admin/content/customer-sections';
    const Asset = mongoose.model('Asset');
    const video = await Asset.create({ fileId: new mongoose.Types.ObjectId(), filename: 'customer-fixture.mp4',
      mimeType: 'video/mp4', assetType: 'video', size: 64, checksum: 'customer-fixture' });
    const payload = {
      reviewsUrl: 'https://example.test/reviews', writeReviewUrl: 'https://example.test/write',
      instagramUrl: 'https://example.test/social', faq: [{ question: 'Fixture question?', answer: 'Fixture answer.' }],
      videos: [{ video: String(video._id), caption: 'Fixture reel' }], version: null,
    };
    const save = (data) => request(app).put(path).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken).send(data);
    expect((await request(app).get(path)).status).toBe(401);
    expect((await request(app).get(path).set('Cookie', staffCookie)).body.data.faq).toHaveLength(7);
    expect((await save({ ...payload, reviewsUrl: 'javascript:alert(1)' })).status).toBe(400);
    const saved = await save(payload);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await save(payload)).status).toBe(409);
    const homepage = await request(app).get('/api/homepage');
    expect(homepage.status).toBe(200);
    const section = homepage.body.data.sections.find(({ key }) => key === 'customer_content');
    expect(section.rule.reviewsUrl).toBe(payload.reviewsUrl);
    expect(section.items).toEqual(payload.faq);
    expect(section.videos[0]).toMatchObject({ video: { _id: String(video._id) }, caption: 'Fixture reel' });
    const updated = await save({ ...payload, version: saved.body.data.version, faq: [{ question: 'Edited?', answer: 'Edited.' }] });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  });
});

it('updates a storefront image with CSRF, public asset checks and revision control', async () => {
  const Asset = mongoose.model('Asset');
  const image = await Asset.create({ fileId: new mongoose.Types.ObjectId(), filename: 'tile.webp',
    mimeType: 'image/webp', assetType: 'banner', size: 64, checksum: 'slot-test', visibility: 'public' });
  const path = '/api/admin/content/images';
  const payload = { key: 'posters', field: 'gift', image: String(image._id), version: null };
  const save = body => request(app).put(path).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken).send(body);
  expect((await request(app).put(path).set('Cookie', staffCookie).send(payload)).status).toBe(403);
  expect((await save({ ...payload, field: 'bad' })).status).toBe(400);
  expect((await save(payload)).status).toBe(200);
  expect((await save(payload)).status).toBe(409);
  expect((await save({ ...payload, version: 0 })).body.data.version).toBe(1);
  const home = await request(app).get('/api/homepage');
  expect(home.body.data.sections.find(row => row.key === 'posters').media.gift._id).toBe(String(image._id));
});

it('keeps home visibility independent from enabling a category and hides inactive products', async () => {
  const category = await mongoose.model('Category').create({ name: 'Test category', slug: 'test-cat' });
  const product = await mongoose.model('Product').create({
    name: 'Fixture', sku: 'FIX-1', slug: 'fix-1', category: category._id, status: 'published',
    verification: 'verified', priceVerification: 'verified', pricePaise: 10000, isActive: true, tags: ['New'],
  });
  const detail = () => request(app).get('/api/products/fix-1');
  const path = '/api/categories/' + category._id;
  const save = body => request(app).put(path).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken).send(body);
  const visible = async () => (await request(app).get('/api/categories')).body.data.some(row => row.slug === 'test-cat');
  expect((await save({ showOnHome: false, version: 0 })).status).toBe(200);
  expect(await visible()).toBe(true);
  expect((await save({ status: 'inactive', version: 1 })).status).toBe(200);
  expect(await visible()).toBe(false);
  expect((await detail()).status).toBe(404);
  expect((await request(app).get('/api/products')).body.data).toEqual([]);
  expect((await save({ status: 'active', version: 2 })).body.data.showOnHome).toBe(false);
  expect(await visible()).toBe(true);
  expect((await detail()).status).toBe(200);
  const toggle = (isActive, version) => request(app).post('/api/products/' + product._id + '/status')
    .set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken).send({ isActive, version });
  expect((await toggle(false, 0)).status).toBe(200);
  expect((await detail()).status).toBe(404);
  expect((await toggle(true, 1)).status).toBe(200);
  const asset = await mongoose.model('Asset').create({ fileId: new mongoose.Types.ObjectId(), filename: 'home.webp',
    mimeType: 'image/webp', assetType: 'banner', size: 64, checksum: 'tile-test', visibility: 'public' });
  expect((await save({ homeImage: String(asset._id), version: 3 })).status).toBe(200);
  const categories = await request(app).get('/api/categories');
  expect(categories.body.data.find(row => row.slug === 'test-cat').homeImage._id).toBe(String(asset._id));
  expect((await detail()).status).toBe(200);
});

it('publishes versioned Our Story copy and public images with protected writes', async () => {
  const endpoint = '/api/admin/content/our-story';
  const read = () => request(app).get('/api/homepage/our-story');
  const put = body => request(app).put(endpoint).set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken).send(body);
  await request(app).get(endpoint).expect(401);
  const data = (await request(app).get(endpoint).set('Cookie', staffCookie).expect(200)).body.data;
  expect(data.version).toBeNull();
  expect((await read()).body.data.text.welcome).toBe(data.text.welcome);
  await request(app).put(endpoint).set('Cookie', staffCookie).send(data).expect(403);
  await put({ ...data, text: { ...data.text, email: 'invalid' } }).expect(400);
  const Asset = mongoose.model('Asset');
  const image = await Asset.create({ fileId: new mongoose.Types.ObjectId(), filename: 'story.webp',
    mimeType: 'image/webp', assetType: 'banner', size: 64, checksum: 'story-fixture', visibility: 'private' });
  data.images.rings = String(image._id);
  data.text.welcome = 'Edited welcome';
  await put(data).expect(400);
  await Asset.updateOne({ _id: image._id }, { visibility: 'public' });
  const response = await put(data).expect(200);
  await put(data).expect(409);
  const published = (await read()).body.data;
  expect(published.text.welcome).toBe('Edited welcome');
  expect(published.images.rings._id).toBe(data.images.rings);
  expect((await Asset.findById(image._id)).usage).toHaveLength(1);
  data.images.rings = null;
  await put({ ...data, version: response.body.data.version }).expect(200);
  expect((await Asset.findById(image._id)).usage).toHaveLength(0);
  expect((await read()).body.data.images.rings).toBeNull();
});

it('saves an image-only offer popup with desktop and mobile images and a redirect', async () => {
  const Asset = mongoose.model('Asset');
  const [desktop, mobile] = await Asset.create(['popup-desktop', 'popup-mobile'].map(filename => ({
    fileId: new mongoose.Types.ObjectId(), filename: `${filename}.webp`, mimeType: 'image/webp',
    assetType: 'banner', size: 64, checksum: `popup-${filename}`,
  })));
  const put = (body) => request(app).put('/api/admin/content/offer-popup').set('Cookie', staffCookie).set('X-CSRF-Token', csrfToken).send(body);
  const current = await request(app).get('/api/admin/content/offer-popup').set('Cookie', staffCookie).expect(200);
  const version = current.body.data.version;

  const noImage = await put({ version, image: null, mobileImage: null, ctaLink: '/shop', enabled: true });
  expect(noImage.status).toBe(400);
  expect(noImage.body.error.message).toMatch(/Upload a popup image/);
  expect((await put({ version, image: String(desktop._id), ctaLink: '//evil.test', enabled: false })).status).toBe(400);

  const saved = await put({ version, image: String(desktop._id), mobileImage: String(mobile._id), ctaLink: '/category/rings', enabled: true });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.data).toMatchObject({ enabled: true, ctaLink: '/category/rings', heading: '', startsAt: null, endsAt: null, delaySeconds: 3 });

  const home = await request(app).get('/api/homepage').expect(200);
  expect(home.body.data.offerPopup).toMatchObject({ enabled: true, ctaLink: '/category/rings' });
  expect(home.body.data.offerPopup.image).toMatchObject({ _id: String(desktop._id) });
  expect(home.body.data.offerPopup.mobileImage).toMatchObject({ _id: String(mobile._id) });
  expect((await Asset.findById(mobile._id)).usage).toEqual([expect.objectContaining({ field: 'media.mobileImage' })]);
});
