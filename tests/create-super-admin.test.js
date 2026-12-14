import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createSuperAdmin } = require('../scripts/create-super-admin.js');
const { createApp } = require('../src/app.js');

const databaseName = 'blumaq_seed_admin_test';
const email = 'seed-admin@test.local';
const password = 'SyntheticSeedPassword123!';
const app = createApp({
  NODE_ENV: 'development',
  PORT: 0,
  LOCAL_ADMIN_AUTH_BYPASS: 'false',
  JWT_STAFF_SECRET: 'a'.repeat(32),
  JWT_CUSTOMER_SECRET: 'b'.repeat(32),
  REFRESH_TOKEN_SECRET: 'c'.repeat(32),
  CSRF_SECRET: 'd'.repeat(32),
  CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(32),
  USER_SITE_URL: 'http://localhost:5173',
  ADMIN_PANEL_URL: 'http://localhost:5174',
  DEV_PREVIEW_DRAFTS: 'false',
  UPLOAD_MAX_IMAGE_MB: 5,
  UPLOAD_MAX_VIDEO_MB: 50,
  AUTH_LOGIN_LIMIT: 100,
  AUTH_ACCOUNT_LOGIN_LIMIT: 100,
  AUTH_REFRESH_LIMIT: 100,
});

let replicaSet;

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ launchTimeout: 120000 }],
  });
  await createSuperAdmin({
    mongoUri: replicaSet.getUri(),
    dbName: databaseName,
    email,
    password,
  });
}, 120000);

afterAll(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  if (replicaSet) await replicaSet.stop();
});

describe('super-admin bootstrap', () => {
  it('creates the staff account in the configured database and accepts its credentials', async () => {
    expect(mongoose.connection.name).toBe(databaseName);
    expect(await mongoose.model('Staff').countDocuments({ email })).toBe(1);
    expect(await mongoose.connection.useDb('test').collection('staff').countDocuments()).toBe(0);

    const agent = request.agent(app);
    const csrf = await agent.get('/api/admin/auth/csrf').expect(200);
    const login = await agent.post('/api/admin/auth/login')
      .set('X-CSRF-Token', csrf.body.data.csrfToken)
      .send({ email, password })
      .expect(200);

    expect(login.body.data.staff.email).toBe(email);
    expect(login.headers['set-cookie'].join(';')).toContain('staff_token=');
  });

  it('rejects weak bootstrap passwords before attempting a connection', async () => {
    await expect(createSuperAdmin({
      mongoUri: 'mongodb://127.0.0.1:1',
      dbName: databaseName,
      email: 'weak-seed@test.local',
      password: 'short',
    })).rejects.toThrow(/password/i);
    expect(mongoose.connection.name).toBe(databaseName);
  });
});
