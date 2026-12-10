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
const env = { NODE_ENV: 'test', JWT_STAFF_SECRET: 'staff-mgmt-staff-secret-'.repeat(2), CSRF_SECRET: 'staff-mgmt-csrf-secret-'.repeat(2) };
let app; let cookie; let csrfToken;

beforeAll(async () => {
  await db.setupDB(); require('../src/models/index.js');
  const staff = await mongoose.model('Staff').create({ name: 'Super Admin', email: 'staff-mgmt-admin@test.local', passwordHash: 'synthetic-hash', isSuperAdmin: true, status: 'active' });
  const session = await mongoose.model('Session').create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'synthetic-refresh', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
  const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
  const nonce = 'staff-mgmt-csrf-nonce'; const binding = String(session._id);
  const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
  csrfToken = `${binding}.${nonce}.${signature}`; cookie = `staff_token=${token}; csrf_token=${csrfToken}`;
  const { createRouter } = require('../src/routes/staff-management.js'); const { errorHandler } = require('../src/middleware/errorHandler.js');
  const { createRouter: authRouter } = require('../src/routes/auth.js'); const { requireStaff } = require('../src/middleware/auth.js');
  app = express(); app.use(express.json()); app.use(cookieParser()); app.use('/api/admin/staff', createRouter(env)); app.use('/api/admin/auth', authRouter(env)); app.get('/api/protected', requireStaff(env.JWT_STAFF_SECRET), (_req, res) => res.json({ success: true })); app.use(errorHandler);
}, 120_000);
afterAll(async () => { await db.teardownDB(); });

describe('Employee and Role Management APIs', () => {
  it('creates least-privilege roles and prevents permission escalation', async () => {
    const roles = await request(app).get('/api/admin/staff/roles').set('Cookie', cookie);
    expect(roles.status).toBe(200);
    const saved = await request(app).post('/api/admin/staff/roles').set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ name: 'Synthetic Viewer', modules: ['dashboard'], permissions: [] });
    expect(saved.status).toBe(201); expect(saved.body.data.modules).toEqual(['dashboard']);
    const rejected = await request(app).post('/api/admin/staff/roles').set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ name: 'Unknown Grant', modules: ['dashboard'], permissions: ['root.superuser'] });
    expect(rejected.status).toBe(400);
  });

  it('hashes temporary passwords, omits hashes, and revokes employee sessions on status change', async () => {
    const role = await mongoose.model('Role').create({ name: 'Synthetic Staff', modules: [], permissions: ['employee.view'], status: 'active' });
    const created = await request(app).post('/api/admin/staff/employees').set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ name: 'New Employee', email: 'new-employee@test.local', role: String(role._id), password: 'TemporaryPassword-123' });
    expect(created.status).toBe(201); expect(created.body.data.passwordHash).toBeUndefined(); expect(created.body.data.mustChangePassword).toBe(true);
    const raw = await mongoose.model('Staff').findById(created.body.data._id).select('+passwordHash').lean();
    expect(raw.passwordHash).not.toBe('TemporaryPassword-123');
    const changed = await request(app).patch(`/api/admin/staff/employees/${raw._id}/status`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ status: 'inactive', version: raw.__v });
    expect(changed.status).toBe(200); expect(changed.body.data.tokenVersion).toBeUndefined();
    const after = await mongoose.model('Staff').findById(raw._id).lean(); expect(after.tokenVersion).toBe(raw.tokenVersion + 1);
  });

  it('requires CSRF and uses version checks for role writes', async () => {
    const role = await mongoose.model('Role').create({ name: 'Version Role', modules: ['dashboard'], permissions: [], status: 'active' });
    const missingCsrf = await request(app).put(`/api/admin/staff/roles/${role._id}`).set('Cookie', cookie).send({ name: role.name, modules: [], permissions: [], version: role.__v });
    expect(missingCsrf.status).toBe(403);
    const update = await request(app).put(`/api/admin/staff/roles/${role._id}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ name: role.name, modules: [], permissions: ['dashboard.view'], version: role.__v });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    const stale = await request(app).put(`/api/admin/staff/roles/${role._id}`).set('Cookie', cookie).set('X-CSRF-Token', csrfToken).send({ name: role.name, modules: [], permissions: [], version: role.__v });
    expect(stale.status).toBe(409);
  });

  it('blocks forced-password sessions except for profile and self-service password change', async () => {
    const bcrypt = await import('bcrypt');
    const staff = await mongoose.model('Staff').create({ name: 'Forced Password', email: 'forced-password@test.local', passwordHash: await bcrypt.hash('TemporaryPassword-123', 4), isSuperAdmin: true, status: 'active', mustChangePassword: true });
    const session = await mongoose.model('Session').create({ subjectType: 'staff', subject: staff._id, refreshTokenHash: 'forced-refresh', tokenVersion: 0, expiresAt: new Date(Date.now() + 60_000) });
    const token = jwt.sign({ sub: String(staff._id), sid: String(session._id), type: 'staff', ver: 0 }, env.JWT_STAFF_SECRET, { algorithm: 'HS256', issuer: 'blumaq-admin', audience: 'blumaq-admin', expiresIn: 60 });
    const nonce = 'forced-password-csrf'; const binding = String(session._id); const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
    const forcedCsrf = `${binding}.${nonce}.${signature}`; const forcedCookie = `staff_token=${token}; csrf_token=${forcedCsrf}`;
    const profile = await request(app).get('/api/admin/auth/me').set('Cookie', forcedCookie);
    expect(profile.status).toBe(200); expect(profile.body.data.mustChangePassword).toBe(true);
    expect((await request(app).get('/api/protected').set('Cookie', forcedCookie)).status).toBe(403);
    const changed = await request(app).post('/api/admin/auth/change-password').set('Cookie', forcedCookie).set('X-CSRF-Token', forcedCsrf).send({ currentPassword: 'TemporaryPassword-123', newPassword: 'PermanentPassword-456' });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect((await request(app).get('/api/protected').set('Cookie', forcedCookie)).status).toBe(200);
    const stored = await mongoose.model('Staff').findById(staff._id).select('+passwordHash').lean();
    expect(stored.mustChangePassword).toBe(false); expect(await bcrypt.compare('PermanentPassword-456', stored.passwordHash)).toBe(true);
  });
});
