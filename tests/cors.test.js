import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createApp } = require('../src/app');

const appEnv = {
  NODE_ENV: 'production',
  JWT_STAFF_SECRET: 'a'.repeat(32),
  JWT_CUSTOMER_SECRET: 'b'.repeat(32),
  REFRESH_TOKEN_SECRET: 'c'.repeat(32),
  CSRF_SECRET: 'd'.repeat(32),
  USER_SITE_URL: 'http://localhost:5173',
  ADMIN_PANEL_URL: 'http://localhost:5174',
};

describe('CORS origin allowlist', () => {
  it.each([
    'https://blumaquser.vercel.app',
    'https://blumaq-usersite.vercel.app',
    'https://blumaq-admin.vercel.app',
  ])('allows the first-party production origin %s with credentials', async (origin) => {
    const response = await request(createApp(appEnv))
      .get('/api/health')
      .set('Origin', origin);

    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does not trust unrelated Vercel origins', async () => {
    const response = await request(createApp(appEnv))
      .get('/api/health')
      .set('Origin', 'https://unrelated-project.vercel.app');

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('ORIGIN_DENIED');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows an explicitly configured preview origin', async () => {
    const previewOrigin = 'https://blumaq-admin-git-fix-cors-team.vercel.app';
    const response = await request(createApp({
      ...appEnv,
      CORS_ORIGINS: previewOrigin,
    }))
      .get('/api/health')
      .set('Origin', previewOrigin);

    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe(previewOrigin);
  });
});

it('requires an authenticated session for remote staff reads', async () => {
  const app = createApp(appEnv);
  await request(app).get('/api/admin/auth/me').expect(401);
  await request(app).get('/api/categories/admin/list').expect(401);
  await request(app).put('/api/admin/content/images').send({}).expect(401);
});
