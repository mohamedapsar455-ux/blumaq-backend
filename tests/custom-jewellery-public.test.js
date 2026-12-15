import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';

let db;
let app;

beforeAll(async () => {
  db = await import('./helpers/db.js');
  await db.setupDB();
  const { createApp } = await import('../src/app.js');
  app = createApp({
    NODE_ENV: 'development',
    PORT: 0,
    JWT_STAFF_SECRET: 'a'.repeat(32),
    CSRF_SECRET: 'b'.repeat(32),
    USER_SITE_URL: 'http://localhost:5173',
    ADMIN_PANEL_URL: 'http://localhost:5174',
  });
}, 60000);

afterAll(async () => {
  if (db) await db.teardownDB();
});

describe('Public custom jewellery settings endpoint', () => {
  it('initializes defaults and returns an active promo banner for the customer site', async () => {
    const response = await request(app).get('/api/custom-jewellery/settings');
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.banner).toMatchObject({
      enabled: true,
      heading: 'Customize Your Diamond Jewellery',
      highlightWord: 'Diamond',
    });
    expect(response.body.data.banner.slides).toHaveLength(1);
    expect(await mongoose.model('CustomOrderSettings').countDocuments()).toBe(1);
  });
});
