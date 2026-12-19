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
const env = { NODE_ENV: 'test', JWT_STAFF_SECRET: 'phase5-enquiry-staff-secret-'.repeat(2), CSRF_SECRET: 'phase5-enquiry-csrf-secret-'.repeat(2), REFRESH_TOKEN_SECRET: 'phase5-enquiry-hash-secret-'.repeat(2) };
let app; let cookie; let csrfToken;

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  const staff = await mongoose.model('Staff').create({ name: 'Enquiry Admin', email: 'enquiry-admin@test.local', passwordHash: 'synthetic-hash', isSuperAdmin: true, status: 'active' });
  const session = await mongoose.model('Session').create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'synthetic-refresh', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
  const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
  const nonce = 'enquiry-csrf-nonce'; const binding = String(session._id);
  const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
  csrfToken = `${binding}.${nonce}.${signature}`; cookie = `staff_token=${token}; csrf_token=${csrfToken}`;
  const { createRouter, createPublicRouter } = require('../src/routes/phase5-enquiries.js');
  const { errorHandler } = require('../src/middleware/errorHandler.js');
  app = express(); app.use(express.json()); app.use(cookieParser()); app.use('/api/admin/enquiries', createRouter(env)); app.use('/api/enquiries', createPublicRouter(env)); app.use(errorHandler);
}, 120_000);

afterAll(async () => { await db.teardownDB(); });

describe('Phase 5 enquiry admin APIs', () => {
  it('lists general and product enquiries with bounded search and pagination', async () => {
    const general = await mongoose.model('Enquiry').create({ name: 'Synthetic Customer', email: 'customer@test.local', message: 'Need a callback' });
    await mongoose.model('ProductEnquiry').create({ product: new mongoose.Types.ObjectId(), productSnapshot: { sku: 'SYN-01', name: 'Synthetic Ring' }, name: 'Product Lead', message: 'Ring detail' });
    expect((await request(app).get('/api/admin/enquiries/general')).status).toBe(401);
    const listed = await request(app).get('/api/admin/enquiries/general?q=Synthetic&limit=5').set('Cookie', cookie);
    expect(listed.status).toBe(200); expect(listed.body.data.map((row) => row._id)).toContain(String(general._id));
    const product = await request(app).get('/api/admin/enquiries/product?q=SYN-01').set('Cookie', cookie);
    expect(product.status).toBe(200); expect(product.body.data[0].productSnapshot.sku).toBe('SYN-01');
  });

  it('lists every website form, product enquiries included, in one newest-first list', async () => {
    await mongoose.model('ProductEnquiry').create({ product: new mongoose.Types.ObjectId(), productSnapshot: { sku: 'ALL-02', name: 'Cart Ring' }, name: 'Cart Lead', mobile: '9000000009', message: '' });
    expect((await request(app).get('/api/admin/enquiries/all')).status).toBe(401);
    const all = await request(app).get('/api/admin/enquiries/all?limit=50').set('Cookie', cookie);
    expect(all.status).toBe(200);
    const cart = all.body.data.find((row) => row.name === 'Cart Lead');
    expect(cart).toMatchObject({ type: 'product', source: 'product_enquiry', phone: '9000000009', productSnapshot: { sku: 'ALL-02' } });
    expect(all.body.data.some((row) => row.type === 'general')).toBe(true);
    expect(all.body.data[0].name).toBe('Cart Lead');
    const search = await request(app).get('/api/admin/enquiries/all?q=ALL-02').set('Cookie', cookie);
    expect(search.body.data.map((row) => row.name)).toEqual(['Cart Lead']);
  });

  it('audits status transitions and rejects stale enquiry versions', async () => {
    const enquiry = await mongoose.model('Enquiry').create({ name: 'Status Lead', message: 'Please call' });
    const changed = await request(app).patch(`/api/admin/enquiries/general/${enquiry._id}/status`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ status: 'resolved', version: enquiry.__v });
    expect(changed.status).toBe(200); expect(changed.body.data.status).toBe('resolved'); expect(changed.body.data.resolvedAt).toBeTruthy();
    const stale = await request(app).patch(`/api/admin/enquiries/general/${enquiry._id}/status`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ status: 'in_progress', version: enquiry.__v });
    expect(stale.status).toBe(409);
    expect(await mongoose.model('AuditLog').countDocuments({ entity: 'general_enquiry', entityId: enquiry._id })).toBe(1);
  });

  it('requires CSRF and rejects malformed queries', async () => {
    const lead = await mongoose.model('Enquiry').create({ name: 'CSRF Lead', message: 'Check' });
    const missing = await request(app).patch(`/api/admin/enquiries/general/${lead._id}/status`).set('Cookie', cookie).send({ status: 'resolved', version: 0 });
    expect(missing.status).toBe(403);
    const malformed = await request(app).get('/api/admin/enquiries/general?unexpected=true').set('Cookie', cookie);
    expect(malformed.status).toBe(400);
  });

  it('persists validated public enquiries as plain text and requires an available product', async () => {
    const general = await request(app).post('/api/enquiries/general').send({ name: ' Public Lead ', phone: '9876543210', email: 'LEAD@EXAMPLE.TEST', location: 'Madurai', message: '<script>plain text</script>' });
    expect(general.status, JSON.stringify(general.body)).toBe(201);
    const stored = await mongoose.model('Enquiry').findById(general.body.data.id).lean();
    expect(stored.name).toBe('Public Lead'); expect(stored.email).toBe('lead@example.test'); expect(stored.message).toBe('<script>plain text</script>'); expect(stored.ipHash).toHaveLength(64);
    const invalid = await request(app).post('/api/enquiries/general').send({ name: 'x', phone: 'bad', email: 'invalid', location: 'Madurai' });
    expect(invalid.status).toBe(400);

    const category = await mongoose.model('Category').create({ name: 'Public Test Category', slug: 'public-test-category' });
    const product = await mongoose.model('Product').create({ sku: 'PUBLIC-ENQUIRY-1', slug: 'public-enquiry-1', name: 'Public Enquiry Ring', category: category._id, pricePaise: 200000, status: 'published', isActive: true, verification: 'verified', priceVerification: 'verified' });
    const productResponse = await request(app).post('/api/enquiries/product').send({ productCode: product.sku, name: 'Product Lead', phone: '9876543210', email: 'lead@example.test', location: 'Madurai', whatsappOptIn: true });
    expect(productResponse.status).toBe(201);
    const productEnquiry = await mongoose.model('ProductEnquiry').findById(productResponse.body.data.id).lean();
    expect(productEnquiry.productSnapshot).toMatchObject({ sku: product.sku, name: product.name }); expect(productEnquiry.whatsappOptIn).toBe(true);
    const sample = await require('sharp')({ create: { width: 10, height: 10, channels: 3, background: 'white' } }).jpeg().toBuffer();
    const details = { productCode: product.sku, name: 'Sample Lead', phone: '9876543210', email: 'lead@example.test', location: 'Madurai' };
    await request(app).post('/api/enquiries/product').send({ ...details, sample: 'YWJj' }).expect(400);
    const uploaded = await request(app).post('/api/enquiries/product').send({ ...details, sample: sample.toString('base64') }).expect(201);
    const path = '/api/admin/enquiries/product/' + uploaded.body.data.id + '/sample';
    await request(app).get(path).expect(401);
    await request(app).get(path).set('Cookie', cookie).expect(200).expect('Content-Type', /image\/webp/);
    const unavailable = await request(app).post('/api/enquiries/product').send({ productCode: 'MISSING-1', name: 'Product Lead', phone: '9876543210', email: 'lead@example.test', location: 'Madurai' });
    expect(unavailable.status).toBe(404);
  });
  it('labels each storefront form and stores appointments for the admin', async () => {
    const { createRouter, createPublicRouter } = require('../src/routes/phase5-enquiries.js');
    const { errorHandler } = require('../src/middleware/errorHandler.js');
    const fresh = express(); fresh.use(express.json()); fresh.use(cookieParser()); fresh.use('/api/admin/enquiries', createRouter(env)); fresh.use('/api/enquiries', createPublicRouter(env)); fresh.use(errorHandler);
    const person = { name: 'Form Lead', phone: '9876543210', email: 'form@example.test', location: 'Madurai' };
    await request(fresh).post('/api/enquiries/general').send({ ...person, message: 'Store hours?', source: 'contact' }).expect(201);
    await request(fresh).post('/api/enquiries/general').send({ ...person, message: 'Custom jewellery request\nRing', source: 'custom_jewellery' }).expect(201);
    const today = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
    const booked = await request(fresh).post('/api/enquiries/appointment').send({ name: 'Visit Lead', phone: '9876543210', mode: 'virtual', channel: 'Google Meet', date: today, time: '7:30 PM' });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    await request(fresh).post('/api/enquiries/appointment').send({ name: 'Past Lead', phone: '9876543210', mode: 'in_store', date: '2020-01-01', time: '11:00 AM' }).expect(400);
    await request(fresh).post('/api/enquiries/appointment').send({ name: 'Bad Slot', phone: '9876543210', mode: 'in_store', date: today, time: '2:00 AM' }).expect(400);

    const appointments = await request(fresh).get('/api/admin/enquiries/general?source=appointment').set('Cookie', cookie).expect(200);
    expect(appointments.body.data).toHaveLength(1);
    expect(appointments.body.data[0]).toMatchObject({ name: 'Visit Lead', source: 'appointment', appointment: { mode: 'virtual', channel: 'Google Meet', date: today, time: '7:30 PM' } });
    const contact = await request(fresh).get('/api/admin/enquiries/general?source=contact').set('Cookie', cookie).expect(200);
    expect(contact.body.data.map((row) => row.message)).toEqual(['Store hours?']);
    const summary = await request(fresh).get('/api/admin/enquiries/summary').set('Cookie', cookie).expect(200);
    expect(summary.body.data.general.appointment).toEqual({ total: 1, new: 1 });
    expect(summary.body.data.general.custom_jewellery.total).toBeGreaterThanOrEqual(1);
    await request(fresh).get('/api/admin/enquiries/general?source=customization').set('Cookie', cookie).expect(400);
  });
});
