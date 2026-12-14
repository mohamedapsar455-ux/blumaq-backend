import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createApp } = require('../src/app');

const appEnv = {
  NODE_ENV: 'development',
  LOCAL_ADMIN_AUTH_BYPASS: 'true',
  JWT_STAFF_SECRET: 'a'.repeat(32),
  JWT_CUSTOMER_SECRET: 'b'.repeat(32),
  REFRESH_TOKEN_SECRET: 'c'.repeat(32),
  CSRF_SECRET: 'd'.repeat(32),
  USER_SITE_URL: 'http://localhost:5173',
  ADMIN_PANEL_URL: 'http://localhost:5174',
};

describe('local staff auth bypass', () => {
  it('remains enabled for local development', async () => {
    const app = createApp(appEnv);

    const response = await request(app).get('/api/admin/auth/me').expect(200);
    expect(response.body.data.id).toBe('000000000000000000000001');
  });

  it('is disabled when the app is configured for production', async () => {
    const app = createApp({ ...appEnv, NODE_ENV: 'production' });

    await request(app).get('/api/admin/auth/me').expect(401);
  });

  it('is disabled when the app is running on Vercel', async () => {
    const originalVercel = process.env.VERCEL;
    process.env.VERCEL = 'true';
    try {
      const app = createApp(appEnv);

      await request(app).get('/api/admin/auth/me').expect(401);
    } finally {
      if (originalVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = originalVercel;
    }
  });
});
