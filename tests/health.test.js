import { describe, it, expect, beforeAll } from 'vitest';
import http from 'http';

const testEnv = {
  NODE_ENV: 'test',
  PORT: 0,
  MONGODB_URI: 'mongodb://localhost:27017/test',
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
};

describe('Health endpoint', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    const { createApp } = await import('../src/app.js');
    const app = createApp(testEnv);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    return () => server.close();
  });

  it('GET /api/health returns 200 with success envelope', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('online');
    expect(body.data.env).toBe('test');
  });

  it('GET /api/nonexistent returns 404 envelope', async () => {
    const res = await fetch(`${baseUrl}/api/nonexistent`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('rejects NoSQL injection in query parameters', async () => {
    const res = await fetch(`${baseUrl}/api/health?${encodeURIComponent('$gt')}=1`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('INVALID_INPUT');
  });
});
