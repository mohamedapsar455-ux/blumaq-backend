import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mongoose = require('mongoose');
const database = require('../src/config/database');
const appModule = require('../src/app');
const envKeys = [
  'MONGODB_URI',
  'MONGODB_DB_NAME',
  'JWT_STAFF_SECRET',
  'JWT_CUSTOMER_SECRET',
  'REFRESH_TOKEN_SECRET',
  'CSRF_SECRET',
  'CREDENTIAL_ENCRYPTION_KEY',
];
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
let mongo;
let mongoUri;
const databaseName = `connection_pool_test_${process.pid}`;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: '7.0.24' } });
  mongoUri = mongo.getUri();
  const hostname = new URL(mongoUri).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)) {
    throw new Error('Connection tests may use only the local MongoDB memory server');
  }

  process.env.MONGODB_URI = mongoUri;
  process.env.MONGODB_DB_NAME = databaseName;
  process.env.JWT_STAFF_SECRET = 's'.repeat(32);
  process.env.JWT_CUSTOMER_SECRET = 'c'.repeat(32);
  process.env.REFRESH_TOKEN_SECRET = 'r'.repeat(32);
  process.env.CSRF_SECRET = 'f'.repeat(32);
  process.env.CREDENTIAL_ENCRYPTION_KEY = 'e'.repeat(32);
}, 30000);

afterAll(async () => {
  await database.disconnectDB();
  await mongo?.stop();
  for (const key of envKeys) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  delete require.cache[require.resolve('../api/index.js')];
  vi.restoreAllMocks();
}, 30000);

describe('MongoDB serverless connection reuse', () => {
  it('shares one connection promise and applies bounded pool settings', async () => {
    const connect = vi.spyOn(mongoose, 'connect');
    const connections = await Promise.all(
      Array.from({ length: 24 }, () => database.connectDB(mongoUri, databaseName))
    );

    expect(connect).toHaveBeenCalledTimes(1);
    expect(connections.every((connection) => connection === mongoose.connection)).toBe(true);

    const options = mongoose.connection.getClient().options;
    expect({
      maxPoolSize: options.maxPoolSize,
      minPoolSize: options.minPoolSize,
      maxConnecting: options.maxConnecting,
      maxIdleTimeMS: options.maxIdleTimeMS,
      serverSelectionTimeoutMS: options.serverSelectionTimeoutMS,
      waitQueueTimeoutMS: options.waitQueueTimeoutMS,
    }).toEqual({
      maxPoolSize: 5,
      minPoolSize: 0,
      maxConnecting: 2,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 10000,
      waitQueueTimeoutMS: 10000,
    });
  }, 30000);

  it('initializes the Vercel handler once for concurrent cold requests', async () => {
    await database.disconnectDB();
    const connect = vi.spyOn(mongoose, 'connect');
    connect.mockClear();
    const createApp = vi.spyOn(appModule, 'createApp');
    const handler = require('../api/index.js');
    const app = express();
    app.use((req, res, next) => {
      handler(req, res).catch(next);
    });

    const responses = await Promise.all(
      Array.from({ length: 24 }, () => request(app).get('/api/health'))
    );

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(responses.every((response) => response.body.data.db === 'connected')).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(createApp).toHaveBeenCalledTimes(1);
  }, 30000);
});
