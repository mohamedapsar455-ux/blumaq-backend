import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'http';
import fs from 'node:fs';
import vm from 'node:vm';
import mongoose from 'mongoose';
import request from 'supertest';
import jwt from 'jsonwebtoken';

let db, server, base, createApp;
const appEnv = {
  NODE_ENV: 'development',
  PORT: 0,
  JWT_STAFF_SECRET: 'a'.repeat(32),
  JWT_CUSTOMER_SECRET: 'b'.repeat(32),
  REFRESH_TOKEN_SECRET: 'c'.repeat(32),
  CSRF_SECRET: 'd'.repeat(32),
  CREDENTIAL_ENCRYPTION_KEY: 'e'.repeat(32),
  USER_SITE_URL: 'http://localhost:5173',
  ADMIN_PANEL_URL: 'http://localhost:5174',
  DEV_PREVIEW_DRAFTS: 'true',
  UPLOAD_MAX_IMAGE_MB: 5,
  UPLOAD_MAX_VIDEO_MB: 50,
  AUTH_LOGIN_LIMIT: 100,
  AUTH_ACCOUNT_LOGIN_LIMIT: 100,
  AUTH_REFRESH_LIMIT: 100,
};

async function req(path, options = {}) {
  const url = new URL(path, base);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) url.searchParams.set(k, v);
  }
  const headers = { ...(options.binary ? {} : { 'Content-Type': 'application/json' }), ...(options.headers || {}) };
  let cookie = options.cookie || '';
  const method = options.method || 'GET';
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !headers['X-CSRF-Token'] && !headers['x-csrf-token'] && !options.skipCsrf) {
    const csrfPath = path.endsWith('/auth/login') ? '/api/admin/auth/csrf'
      : path.endsWith('/auth/logout') || path.endsWith('/auth/refresh') ? '/api/admin/auth/csrf/refresh' : '/api/admin/auth/csrf/session';
    const csrfUrl = new URL(csrfPath, base);
    const csrfResponse = await fetch(csrfUrl, { headers: cookie ? { Cookie: cookie } : {} });
    const csrfJson = await csrfResponse.json();
    headers['X-CSRF-Token'] = csrfJson.data?.csrfToken;
    const responseCookies = csrfResponse.headers.getSetCookie?.() || [];
    const merged = new Map(cookie.split(';').map((part) => part.trim().split('=')).filter(([name]) => name).map(([name, ...value]) => [name, `${name}=${value.join('=')}`]));
    for (const line of responseCookies) { const pair = line.split(';', 1)[0]; const [name] = pair.split('='); merged.set(name, pair); }
    cookie = [...merged.values()].join('; ');
  }
  if (cookie) headers.Cookie = cookie;

  const fetchOpts = { method, headers };
  if (options.binary) fetchOpts.body = options.binary;
  else if (options.body) fetchOpts.body = JSON.stringify(options.body);

  const res = await fetch(url, fetchOpts);
  const json = await res.json().catch(() => null);
  const cookies = res.headers.getSetCookie?.() || (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  const setCookie = cookies.join('; ');
  return { status: res.status, json, setCookie, cookies, headers: Object.fromEntries(res.headers.entries()) };
}

beforeAll(async () => {
  db = await import('./helpers/db.js');
  await db.setupDB();

  // Run migration to seed data
  const { runMigration } = await import('../scripts/migrate-static.js');
  await runMigration({ log: () => {} });
  const { restoreMedia } = await import('../scripts/restore-phase3-media.js');
  await restoreMedia();
  await restoreMedia();

  // Load all models (migration only loads the ones it uses)
  await import('../src/models/index.js');

  // Create a test staff user for auth tests
  const bcrypt = await import('bcrypt');
  const Staff = mongoose.model('Staff');
  const hash = await bcrypt.hash('TestPass123!', 10);
  await Staff.create({
    name: 'Test Admin',
    email: 'admin@test.local',
    passwordHash: hash,
    isSuperAdmin: true,
    status: 'active',
  });

  // Create the app with test env
  ({ createApp } = await import('../src/app.js'));
  const app = createApp(appEnv);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
}, 300000);

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.teardownDB();
});

// ---- Helper: login and get cookie ----
async function loginAs(email, password) {
  const csrf = await req('/api/admin/auth/csrf');
  const cookie = csrf.cookies.map((line) => line.split(';', 1)[0]).join('; ');
  const r = await req('/api/admin/auth/login', {
    method: 'POST',
    cookie,
    headers: { 'X-CSRF-Token': csrf.json.data.csrfToken },
    body: { email, password },
  });
  return r.cookies.filter((line) => line.startsWith('staff_token=') || line.startsWith('staff_refresh=')).map((line) => line.split(';', 1)[0]).join('; ');
}

const loginAsAdmin = () => loginAs('admin@test.local', 'TestPass123!');

// ==================== Public Product API ====================

describe('Public Product API', () => {
  it('GET /api/products returns paginated products', async () => {
    const r = await req('/api/products');
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);
    expect(r.json.data).toBeInstanceOf(Array);
    expect(r.json.pagination).toBeTruthy();
    if (r.json.data[0]) for (const field of ['verification','priceVerification','sourceRef','legacyId','archivedAt']) expect(r.json.data[0]).not.toHaveProperty(field);
    expect(r.json.pagination.total).toBe(123);
    expect(r.json.data.length).toBe(20);
  });

  it('filters by category slug', async () => {
    const r = await req('/api/products', { query: { cat: 'nosepins' } });
    expect(r.status).toBe(200);
    expect(r.json.pagination.total).toBe(9);
    r.json.data.forEach(p => expect(p.category).toBeTruthy());
  });

  it('filters by tag', async () => {
    const r = await req('/api/products', { query: { tag: 'Bestseller' } });
    expect(r.status).toBe(200);
    r.json.data.forEach(p => expect(p.tags).toContain('Bestseller'));
  });

  it('filters by price range', async () => {
    const r = await req('/api/products', { query: { price: 'u25' } });
    expect(r.status).toBe(200);
    r.json.data.forEach(p => expect(p.pricePaise).toBeLessThan(2500000));
  });

  it('combines repeated filters and reports counts for the visible catalogue', async () => {
    const [rings, earrings, combined, facets] = await Promise.all([
      req('/api/products?cat=rings&price=u25&price=25-50'),
      req('/api/products?cat=earrings&price=u25&price=25-50'),
      req('/api/products?cat=rings&cat=earrings&price=u25&price=25-50&limit=100'),
      req('/api/products/facets'),
    ]);
    expect(combined.status).toBe(200);
    expect(combined.json.pagination.total).toBe(rings.json.pagination.total + earrings.json.pagination.total);
    expect(combined.json.data.some(({ pricePaise }) => pricePaise < 2500000)).toBe(true);
    expect(combined.json.data.some(({ pricePaise }) => pricePaise >= 2500000)).toBe(true);
    expect(combined.json.data.every(({ pricePaise }) => pricePaise < 5000000)).toBe(true);
    expect(facets.status).toBe(200);
    const { price, metal, tag } = facets.json.data;
    const { u40, ...bands } = price;
    expect(Object.values(bands).reduce((sum, count) => sum + count, 0)).toBe(123);
    expect(u40).toBeGreaterThan(price.u25);
    expect(metal['18K Yellow Gold']).toBeGreaterThan(0);
    expect(tag.Bestseller).toBe(9);
  });

  it('sorts by price ascending', async () => {
    const r = await req('/api/products', { query: { sort: 'price_asc', limit: '5' } });
    expect(r.status).toBe(200);
    const prices = r.json.data.map(p => p.pricePaise);
    for (let i = 1; i < prices.length; i++) {
      expect(prices[i]).toBeGreaterThanOrEqual(prices[i - 1]);
    }
  });

  it('paginates correctly', async () => {
    const r1 = await req('/api/products', { query: { page: '1', limit: '10' } });
    const r2 = await req('/api/products', { query: { page: '2', limit: '10' } });
    expect(r1.json.data[0].sku).not.toBe(r2.json.data[0].sku);
    expect(r1.json.pagination.pages).toBe(Math.ceil(123 / 10));
  });

  it.each(['ring', 'rings', 'SOLITAIRE', 'BD-R0', 'rose gold', 'bridal', 'Nose Pins', '.*', '[ring]'])(
    'matches original search selection, order and count for %s', async (q) => {
      const window = { BQ: {} };
      const context = { window, BQ: window.BQ };
      const source = fs.readFileSync(new URL('../../blumaq-store/assets/js/data.js', import.meta.url), 'utf8');
      vm.runInNewContext(source, context);
      const { PRODUCTS, CATS } = window.BQ;
      const categoryNames = new Map(CATS.map(({ id, name }) => [id, name]));
      const normalize = (value) => value.toLowerCase().replace(/s\b/g, '');
      const expected = Array.from(PRODUCTS.filter((p) => normalize(
        p.n + ' ' + p.c + ' ' + categoryNames.get(p.cat) + ' ' + p.m + ' ' + p.t + (p.br ? ' bridal' : ''),
      ).includes(normalize(q))), (p) => p.c);

      const res = await req('/api/products', { query: { q, limit: '24' } });
      expect(res.status).toBe(200);
      expect(res.json.pagination.total).toBe(expected.length);
      expect(res.json.data.map(({ sku }) => sku)).toEqual(expected.slice(0, 24));
    },
  );

  it('rejects search input above the length limit', async () => {
    const res = await req('/api/products', { query: { q: 'a'.repeat(201) } });
    expect(res.status).toBe(400);
  });

  it('GET /api/products/:code returns single product', async () => {
    const r = await req('/api/products/bd-r01');
    expect(r.status).toBe(200);
    expect(r.json.data.sku).toBe('BD-R01');
    expect(r.json.data.name).toBe('Bloom Solitaire Ring');
    expect(r.json.data.category).toBeTruthy();
    expect(r.json.data.images).toBeInstanceOf(Array);
  });

  it('publishes only stored charge amounts and percentage rates on product detail', async () => {
    const products = mongoose.model('Product').collection;
    const filter = { sku: 'BD-R01' };
    const before = await products.findOne(filter);
    try {
      await products.updateOne(filter, { $set: {
        huidChargesPaise: 0, certificationChargesPaise: 12345,
        vaCharges: { type: 'percent', value: 7 }, discount: { type: 'percentage', value: 2 },
      } });
      const { json } = await req('/api/products/bd-r01');
      expect(json.data).toMatchObject({ huidChargesPaise: 0, certificationChargesPaise: 12345,
        vaPercent: 7, discountPercent: 2, pricePaise: before.pricePaise });
      expect(json.data).not.toHaveProperty('priceOverridePaise');
    } finally {
      await products.replaceOne(filter, before);
    }
  });

  it('calculates per-product gold rows, discount, GST and total from the selected live karat rate', async () => {
    const products = mongoose.model('Product').collection;
    const rates = mongoose.model('MetalRate');
    const filter = { sku: 'BD-R01' };
    const before = await products.findOne(filter);
    const now = new Date(Date.now() - 1000);
    const insertedRates = await rates.create([
      { metal: 'gold', karat: 18, ratePerG: mongoose.Types.Decimal128.fromString('10000'), effectiveFrom: now },
      { metal: 'gold', karat: 22, ratePerG: mongoose.Types.Decimal128.fromString('12000'), effectiveFrom: now },
    ]);
    try {
      await products.updateOne(filter, { $set: { priceChart: [
        { component: 'Gold', kind: 'gold', weightG: mongoose.Types.Decimal128.fromString('1.25') },
        { component: 'Diamond', kind: 'charge', valuePaise: 100000 },
        { component: 'Discount', kind: 'discount', valuePaise: 5000 },
      ] } });
      const [quote18, quote22] = await Promise.all([
        req('/api/products/BD-R01/price-chart', { query: { karat: '18' } }),
        req('/api/products/BD-R01/price-chart', { query: { karat: '22' } }),
      ]);
      expect(quote18.status).toBe(200);
      expect(quote18.json.data).toMatchObject({ subtotalPaise: 1345000, gstPercent: 3, gstPaise: 40350, grandTotalPaise: 1385350 });
      expect(quote18.json.data.rows[0]).toMatchObject({ ratePerG: 10000, weightG: 1.25, valuePaise: 1250000 });
      expect(quote22.status).toBe(200);
      expect(quote22.json.data).toMatchObject({ subtotalPaise: 1595000, gstPercent: 3, gstPaise: 47850, grandTotalPaise: 1642850 });
      expect(quote22.json.data.rows[0]).toMatchObject({ ratePerG: 12000, weightG: 1.25, valuePaise: 1500000 });
    } finally {
      await products.replaceOne(filter, before);
      await rates.deleteMany({ _id: { $in: insertedRates.map(({ _id }) => _id) } });
    }
  });

  it('returns 404 for nonexistent product', async () => {
    const r = await req('/api/products/nonexistent');
    expect(r.status).toBe(404);
    expect(r.json.success).toBe(false);
  });

  it('returns empty for nonexistent category filter', async () => {
    const r = await req('/api/products', { query: { cat: 'nonexistent' } });
    expect(r.status).toBe(200);
    expect(r.json.pagination.total).toBe(0);
  });
});

describe('Production product visibility', () => {
  it('keeps published but unverified products out of production list and detail', async () => {
    const category = await mongoose.model('Category').findOne({ slug: 'rings' });
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const [product] = await mongoose.model('Product').create([{ sku: `UNVER-${suffix}`, slug: `unverified-${suffix}`, name: 'Synthetic unverified product', category: category._id, status: 'published', pricePaise: 12345, isActive: true }]);
    try {
      const api = request(createApp({ ...appEnv, NODE_ENV: 'production', DEV_PREVIEW_DRAFTS: 'false' }));
      const list = await api.get('/api/products').expect(200);
      expect(list.body.data.some(({ _id }) => _id === String(product._id))).toBe(false);
      await api.get(`/api/products/${product.slug}`).expect(404);
    } finally { await product.deleteOne(); }
  });

  it.each(['false', 'true'])('excludes draft products with preview set to %s', async (preview) => {
    const api = request(createApp({
      ...appEnv,
      NODE_ENV: 'production',
      DEV_PREVIEW_DRAFTS: preview,
    }));

    const list = await api.get('/api/products').expect(200);
    expect(list.body.pagination.total).toBe(0);
    const facets = await api.get('/api/products/facets').expect(200);
    expect(Object.values(facets.body.data.price).every((count) => count === 0)).toBe(true);
    expect(facets.body.data.metal).toEqual({});
    expect(facets.body.data.tag).toEqual({});

    const category = await api.get('/api/categories/rings').expect(200);
    expect(category.body.data.products.total).toBe(0);
    expect(category.body.data.category.stats).toEqual({ productCount: 0, minPricePaise: null });
    const categories = await api.get('/api/categories').expect(200);
    const rings = categories.body.data.find((item) => item.slug === 'rings');
    expect(rings.featuredProducts).toEqual([]);
    expect(rings.stats).toEqual({ productCount: 0, minPricePaise: null });

    const homepage = await api.get('/api/homepage').expect(200);
    expect(homepage.body.data.trending).toEqual([]);
    expect(homepage.body.data.categories.every((item) => item.stats.productCount === 0)).toBe(true);

    await api.get('/api/products/BD-R01').expect(404);
    await api.get('/api/products/bd-r01').expect(404);
    await api.post('/api/orders').send({ sku: 'BD-R01', pricePaise: 1 }).expect(404);
    await api.post('/api/payments').send({ sku: 'BD-R01', pricePaise: 1 }).expect(404);
  });
});

// ==================== Public Category API ====================

describe('Public Category API', () => {
  it('GET /api/categories returns all active categories', async () => {
    const r = await req('/api/categories');
    expect(r.status).toBe(200);
    expect(r.json.data).toHaveLength(8);
    expect(r.json.data[0].name).toBeTruthy();
    expect(r.json.data[0].slug).toBeTruthy();
  });

  it('GET /api/categories/:slug returns category with products', async () => {
    const r = await req('/api/categories/rings');
    expect(r.status).toBe(200);
    expect(r.json.data.category.slug).toBe('rings');
    expect(r.json.data.products.total).toBe(30);
    expect(r.json.data.products.docs.length).toBe(20);
  });

  it('returns 404 for nonexistent category', async () => {
    const r = await req('/api/categories/nonexistent');
    expect(r.status).toBe(404);
  });
});

// ==================== Homepage API ====================

describe('Homepage API', () => {
  it('GET /api/homepage returns all homepage data', async () => {
    const r = await req('/api/homepage');
    expect(r.status).toBe(200);
    const d = r.json.data;
    expect(d.banners).toBeInstanceOf(Array);
    expect(d.banners.length).toBe(3);
    expect(d.sections).toBeInstanceOf(Array);
    expect(d.categories).toBeInstanceOf(Array);
    expect(d.categories.length).toBe(8);
    expect(d.rates).toBeInstanceOf(Array);
    expect(d.rates.length).toBe(4);
    expect(d.trending).toBeInstanceOf(Array);
  });

  it('homepage includes announcement', async () => {
    const r = await req('/api/homepage');
    expect(r.json.data.announcement).toBeTruthy();
    expect(r.json.data.announcement.text).toContain('Free shipping');
  });
});

// ==================== Settings API ====================

describe('Settings API', () => {
  it('GET /api/settings/public returns business settings', async () => {
    const r = await req('/api/settings/public');
    expect(r.status).toBe(200);
    expect(r.json.data.settings.company.name).toBe('Blumaq Diamonds');
    expect(r.json.data.socials).toBeInstanceOf(Array);
    expect(r.json.data.rates).toBeInstanceOf(Array);
  });
});

// ==================== Admin Dashboard Analytics API ====================

describe('Admin Dashboard Analytics API', () => {
  it('requires an authenticated staff session and dashboard.view permission', async () => {
    expect((await req('/api/admin/dashboard/analytics')).status).toBe(401);
    const Role = mongoose.model('Role');
    const Staff = mongoose.model('Staff');
    const role = await Role.create({ name: 'Dashboard Denial Fixture', permissions: ['product.view'], status: 'active' });
    const hash = await (await import('bcrypt')).hash('SyntheticStaff123!', 10);
    await Staff.create({ name: 'Dashboard Denial Fixture', email: 'dashboard-denied@test.local', passwordHash: hash, role: role._id, status: 'active' });
    const denied = await req('/api/admin/dashboard/analytics', { cookie: await loginAs('dashboard-denied@test.local', 'SyntheticStaff123!') });
    expect(denied.status).toBe(403);
  });

  it('returns read-only product, active customer and exact order status counts', async () => {
    const Product = mongoose.model('Product');
    const User = mongoose.model('User');
    const Order = mongoose.model('Order');
    const category = await mongoose.model('Category').findOne();
    const prefix = `DASH-${Date.now()}`;
    const baselineProducts = await Product.countDocuments({ status: { $ne: 'archived' }, archivedAt: null });
    const baselineCustomers = await User.countDocuments({ status: 'active' });
    const beforeOrders = await Order.aggregate([{ $match: { status: { $in: ['pending', 'confirmed', 'processing', 'delivered'] } } }, { $group: { _id: '$status', value: { $sum: 1 } } }]);
    const orderBaseline = Object.fromEntries(beforeOrders.map(({ _id, value }) => [_id, value]));
    await Product.create([
      { sku: `${prefix}-D`, slug: `${prefix}-draft`, name: 'Draft fixture', category: category._id, status: 'draft', isActive: false },
      { sku: `${prefix}-P`, slug: `${prefix}-published`, name: 'Published fixture', category: category._id, status: 'published' },
      { sku: `${prefix}-A`, slug: `${prefix}-archived`, name: 'Archived fixture', category: category._id, status: 'archived' },
      { sku: `${prefix}-X`, slug: `${prefix}-archive-date`, name: 'Archived date fixture', category: category._id, status: 'draft', archivedAt: new Date() },
    ]);
    await User.create([
      { name: 'Active customer fixture', email: `${prefix}-active@example.test`, status: 'active' },
      { name: 'Blocked customer fixture', email: `${prefix}-blocked@example.test`, status: 'blocked' },
      { name: 'Deleted customer fixture', email: `${prefix}-deleted@example.test`, status: 'deleted' },
    ]);
    await Order.create(['pending', 'confirmed', 'processing', 'delivered', 'out_for_delivery', 'cancelled', 'returned'].map((status, index) => ({ orderNo: `${prefix}-${index}`, status })));

    const beforeCounts = await Promise.all([Product.countDocuments(), User.countDocuments(), Order.countDocuments()]);
    const response = await req('/api/admin/dashboard/analytics', { cookie: await loginAsAdmin() });
    expect(response.status).toBe(200);
    expect(response.json.data.metrics.totalSale).toEqual({ availability: 'unavailable', value: null, reason: 'financial_rules_deferred' });
    expect(response.json.data.metrics.totalProducts).toEqual({ availability: 'available', value: baselineProducts + 2 });
    expect(response.json.data.metrics.totalCustomers).toEqual({ availability: 'available', value: baselineCustomers + 1 });
    for (const status of ['pending', 'confirmed', 'processing', 'delivered']) {
      expect(response.json.data.metrics.orders[status]).toEqual({ availability: 'available', value: (orderBaseline[status] || 0) + 1 });
    }
    expect(response.headers['cache-control']).toContain('no-store');
    expect(await Promise.all([Product.countDocuments(), User.countDocuments(), Order.countDocuments()])).toEqual(beforeCounts);
    await Promise.all([Product.deleteMany({ sku: new RegExp(`^${prefix}-`) }), User.deleteMany({ email: new RegExp(`^${prefix}-`) }), Order.deleteMany({ orderNo: new RegExp(`^${prefix}-`) })]);
  });

  it('represents available zero counts accurately and fails closed on database errors', async () => {
    const role = await mongoose.model('Role').create({ name: 'Dashboard Read Fixture', permissions: ['dashboard.view'], status: 'active' });
    const hash = await (await import('bcrypt')).hash('SyntheticStaff123!', 10);
    await mongoose.model('Staff').create({ name: 'Dashboard Reader', email: 'dashboard-reader@test.local', passwordHash: hash, role: role._id, status: 'active' });
    const cookie = await loginAs('dashboard-reader@test.local', 'SyntheticStaff123!');
    const Product = mongoose.model('Product');
    const User = mongoose.model('User');
    const Order = mongoose.model('Order');
    const productSpy = vi.spyOn(Product, 'countDocuments').mockImplementation(() => ({ maxTimeMS: () => Promise.resolve(0) }));
    const userSpy = vi.spyOn(User, 'countDocuments').mockImplementation(() => ({ maxTimeMS: () => Promise.resolve(0) }));
    const orderSpy = vi.spyOn(Order, 'aggregate').mockImplementation(() => ({ option: () => Promise.resolve([]) }));
    const zeroed = await req('/api/admin/dashboard/analytics', { cookie });
    expect(zeroed.status).toBe(200);
    expect(zeroed.json.data.metrics.totalProducts).toEqual({ availability: 'available', value: 0 });
    expect(zeroed.json.data.metrics.totalCustomers).toEqual({ availability: 'available', value: 0 });
    expect(zeroed.json.data.metrics.orders.pending).toEqual({ availability: 'available', value: 0 });
    productSpy.mockRestore(); userSpy.mockRestore(); orderSpy.mockRestore();

    const failureSpy = vi.spyOn(Product, 'countDocuments').mockImplementationOnce(() => ({ maxTimeMS: () => Promise.reject(new Error('synthetic database failure')) }));
    const failed = await req('/api/admin/dashboard/analytics', { cookie });
    failureSpy.mockRestore();
    expect(failed.status).toBe(503);
    expect(failed.json.data).toBeUndefined();
    expect(failed.json.error.code).toBe('ANALYTICS_UNAVAILABLE');
  });
});
// ==================== Admin Auth API ====================

describe('Admin Auth API', () => {
  it('declares explicit permissions on every mounted category and product admin operation', () => {
    const routes = ['categories', 'products'].flatMap((name) => {
      const source = fs.readFileSync(new URL(`../src/routes/${name}.js`, import.meta.url), 'utf8');
      return [...source.matchAll(/router\.(get|post|put|delete)\('([^']+)'\s*,([^\n]*)/g)]
        .filter(([, method, path]) => path === '/admin/list' || ['post', 'put', 'delete'].includes(method))
        .map(([, method, path, middleware]) => ({ name, method, path, middleware }));
    });
    expect(routes).toHaveLength(13);
    routes.forEach(({ middleware }) => expect(middleware).toMatch(/requirePermission\(|\.\.\.(?:read|write)\b/));
    const categorySource = fs.readFileSync(new URL('../src/routes/categories.js', import.meta.url), 'utf8');
    expect(categorySource).toMatch(/const read = \[staffAuth, requirePermission\('category\.view'\)\]/);
    expect(categorySource).toMatch(/const write = \(permission\) => \[staffAuth, requirePermission\(permission\), csrf\.session\]/);
  });

  it('POST /api/admin/auth/login succeeds with valid credentials', async () => {
    const r = await req('/api/admin/auth/login', {
      method: 'POST',
      body: { email: 'admin@test.local', password: 'TestPass123!' },
    });
    expect(r.status).toBe(200);
    expect(r.json.data.staff.name).toBe('Test Admin');
    expect(r.setCookie).toContain('staff_token');
    expect(r.setCookie).toContain('HttpOnly');
  });

  it('rejects invalid password', async () => {
    const r = await req('/api/admin/auth/login', {
      method: 'POST',
      body: { email: 'admin@test.local', password: 'wrong' },
    });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('rejects nonexistent email', async () => {
    const r = await req('/api/admin/auth/login', {
      method: 'POST',
      body: { email: 'nobody@test.local', password: 'TestPass123!' },
    });
    expect(r.status).toBe(401);
  });

  it('GET /api/admin/auth/me returns staff profile with valid cookie', async () => {
    const cookie = await loginAsAdmin();
    const r = await req('/api/admin/auth/me', { cookie });
    expect(r.status).toBe(200);
    expect(r.json.data.name).toBe('Test Admin');
    expect(r.json.data.email).toBe('admin@test.local');
    expect(r.json.data.__v).toEqual(expect.any(Number));
  });

  it('updates only the signed-in staff member profile with CSRF, version check, and audit', async () => {
    const cookie = await loginAsAdmin();
    const profile = await req('/api/admin/auth/me', { cookie });
    const saved = await req('/api/admin/auth/profile', { method: 'PUT', cookie, body: { name: 'Synthetic Admin Profile', phone: '+919876543210', __v: profile.json.data.__v } });
    expect(saved.status).toBe(200);
    expect(saved.json.data).toMatchObject({ id: profile.json.data.id, name: 'Synthetic Admin Profile', email: 'admin@test.local', phone: '+919876543210' });
    expect(saved.json.data.__v).toBe(profile.json.data.__v + 1);
    expect(saved.json.data).not.toHaveProperty('passwordHash');
    expect((await req('/api/admin/auth/me', { cookie })).json.data.name).toBe('Synthetic Admin Profile');

    const stale = await req('/api/admin/auth/profile', { method: 'PUT', cookie, body: { name: 'Stale Profile', __v: profile.json.data.__v } });
    expect(stale.status).toBe(409);
    expect((await req('/api/admin/auth/profile', { method: 'PUT', cookie: '', body: { name: 'Anonymous', __v: 0 } })).status).toBe(401);
    const mutation = await req('/api/admin/auth/profile', { method: 'PUT', cookie, body: { name: 'Escalated', isSuperAdmin: true, __v: saved.json.data.__v } });
    expect(mutation.status).toBe(400);
    const event = await mongoose.model('AuditLog').findOne({ action: 'staff.profile.update', entityId: new mongoose.Types.ObjectId(profile.json.data.id) });
    expect(event).toBeTruthy();
    const restored = await req('/api/admin/auth/profile', { method: 'PUT', cookie, body: { name: 'Test Admin', phone: null, __v: saved.json.data.__v } });
    expect(restored.status).toBe(200);
  });

  it('GET /api/admin/auth/me rejects without cookie', async () => {
    const r = await req('/api/admin/auth/me');
    expect(r.status).toBe(401);
  });

  it('rejects customer tokens on staff-only routes', async () => {
    const token = jwt.sign({ sub: new mongoose.Types.ObjectId().toString(), type: 'customer' }, appEnv.JWT_CUSTOMER_SECRET, { expiresIn: '5m' });
    expect((await req('/api/admin/auth/me', { cookie: `staff_token=${token}` })).status).toBe(401);
  });

  it('sets ten-minute access and seven-day refresh lifetimes and rejects an expired access token', async () => {
    const cookie = await loginAsAdmin();
    const token = cookie.match(/(?:^|;\s*)staff_token=([^;]+)/)?.[1];
    const payload = jwt.decode(token);
    expect(payload.exp - payload.iat).toBe(600);
    const session = await mongoose.model('Session').findById(payload.sid);
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
    expect(session.expiresAt.getTime()).toBeLessThan(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const expired = jwt.sign({ sub: payload.sub, sid: payload.sid, ver: payload.ver, type: payload.type, iss: payload.iss, aud: payload.aud,
      iat: Math.floor(Date.now() / 1000) - 1200, exp: Math.floor(Date.now() / 1000) - 600 }, appEnv.JWT_STAFF_SECRET, { algorithm: 'HS256' });
    expect((await req('/api/admin/auth/me', { cookie: `staff_token=${expired}` })).status).toBe(401);
  });

  it('sets production cookie security flags and exact cookie paths', async () => {
    const app = createApp({ ...appEnv, NODE_ENV: 'production' });
    const csrfResponse = await request(app).get('/api/admin/auth/csrf').expect(200);
    const bootstrapCookies = csrfResponse.headers['set-cookie'];
    const contextCookie = bootstrapCookies.find((cookie) => cookie.startsWith('csrf_context='));
    const csrfCookie = bootstrapCookies.find((cookie) => cookie.startsWith('csrf_token='));
    expect(contextCookie).toContain('HttpOnly'); expect(contextCookie).toContain('Secure'); expect(contextCookie).toContain('SameSite=None'); expect(contextCookie).toContain('Path=/api/admin');
    expect(csrfCookie).not.toContain('HttpOnly'); expect(csrfCookie).toContain('Secure'); expect(csrfCookie).toContain('SameSite=None'); expect(csrfCookie).toContain('Path=/api');
    const cookieHeader = bootstrapCookies.map((cookie) => cookie.split(';', 1)[0]).join('; ');
    const login = await request(app).post('/api/admin/auth/login').set('Cookie', cookieHeader).set('X-CSRF-Token', csrfResponse.body.data.csrfToken)
      .send({ email: 'admin@test.local', password: 'TestPass123!' }).expect(200);
    const cookies = login.headers['set-cookie'];
    const access = cookies.find((cookie) => cookie.startsWith('staff_token='));
    const refresh = cookies.find((cookie) => cookie.startsWith('staff_refresh='));
    expect(access).toContain('HttpOnly'); expect(access).toContain('Secure'); expect(access).toContain('SameSite=None'); expect(access).toContain('Path=/api'); expect(access).toContain('Max-Age=600');
    expect(refresh).toContain('HttpOnly'); expect(refresh).toContain('Secure'); expect(refresh).toContain('SameSite=None'); expect(refresh).toContain('Path=/api/admin/auth'); expect(refresh).toContain('Max-Age=604800');
  });

  it('rejects missing or mismatched CSRF tokens before any catalogue write', async () => {
    const cookie = await loginAsAdmin();
    const count = await mongoose.model('Category').countDocuments();
    const missing = await req('/api/categories', { method: 'POST', cookie, skipCsrf: true, body: { name: 'CSRF fixture', slug: 'csrf-fixture' } });
    const mismatched = await req('/api/categories', { method: 'POST', cookie, headers: { 'X-CSRF-Token': 'incorrect-token' }, body: { name: 'CSRF fixture', slug: 'csrf-fixture' } });
    expect(missing.status).toBe(403);
    expect(missing.json.error.code).toBe('CSRF_INVALID');
    expect(mismatched.status).toBe(403);
    expect(await mongoose.model('Category').countDocuments()).toBe(count);
  });

  it('expires refresh sessions without extending their original lifetime', async () => {
    const cookie = await loginAsAdmin();
    const token = cookie.match(/(?:^|;\s*)staff_token=([^;]+)/)?.[1];
    const session = await mongoose.model('Session').findById(jwt.decode(token).sid);
    await mongoose.model('Session').updateOne({ _id: session._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await req('/api/admin/auth/refresh', { method: 'POST', cookie })).status).toBe(401);
  });

  it('POST /api/admin/auth/logout clears cookie', async () => {
    const cookie = await loginAsAdmin();
    const r = await req('/api/admin/auth/logout', { method: 'POST', cookie });
    expect(r.status).toBe(200);
    expect(r.json.data.loggedOut).toBe(true);
    expect((await req('/api/admin/auth/me', { cookie })).status).toBe(401);
    expect((await req('/api/products/admin/list', { cookie })).status).toBe(401);
  });

  it('immediately blocks an existing session when staff is disabled', async () => {
    const hash = await (await import('bcrypt')).hash('SyntheticStaff123!', 10);
    const staff = await mongoose.model('Staff').create({ name: 'Disable Fixture', email: 'disable-me@test.local', passwordHash: hash, isSuperAdmin: true, status: 'active' });
    const cookie = await loginAs('disable-me@test.local', 'SyntheticStaff123!');
    await mongoose.model('Staff').updateOne({ _id: staff._id }, { $set: { status: 'inactive' } });
    expect((await req('/api/admin/auth/me', { cookie })).status).toBe(401);
    expect((await req('/api/products/admin/list', { cookie })).status).toBe(401);
  });

  it('allows super-admin permission bypass for the documented catalogue admin routes', async () => {
    const cookie = await loginAsAdmin();
    expect((await req('/api/categories/admin/list', { cookie })).status).toBe(200);
    expect((await req('/api/products/admin/list', { cookie })).status).toBe(200);
  });

  it('rotates refresh tokens and revokes the session when an old token is reused', async () => {
    const originalCookie = await loginAsAdmin();
    const originalAccess = originalCookie.match(/(?:^|;\s*)staff_token=([^;]+)/)?.[1];
    const sessionId = jwt.decode(originalAccess).sid;
    const originalExpiry = (await mongoose.model('Session').findById(sessionId)).expiresAt.getTime();
    const refresh = await req('/api/admin/auth/refresh', { method: 'POST', cookie: originalCookie });
    expect(refresh.status).toBe(200);
    expect((await mongoose.model('Session').findById(sessionId)).expiresAt.getTime()).toBe(originalExpiry);
    const replacementCookie = refresh.cookies.filter((line) => line.startsWith('staff_token=') || line.startsWith('staff_refresh=')).map((line) => line.split(';', 1)[0]).join('; ');
    expect(replacementCookie).not.toBe(originalCookie);
    const replay = await req('/api/admin/auth/refresh', { method: 'POST', cookie: originalCookie });
    expect(replay.status).toBe(401);
    expect((await req('/api/admin/auth/me', { cookie: replacementCookie })).status).toBe(401);
  });

  it('rejects an access cookie after staff tokenVersion changes', async () => {
    const cookie = await loginAsAdmin();
    const staff = await mongoose.model('Staff').findOne({ email: 'admin@test.local' });
    await mongoose.model('Staff').updateOne({ _id: staff._id }, { $inc: { tokenVersion: 1 } });
    expect((await req('/api/admin/auth/me', { cookie })).status).toBe(401);
  });

  it('enforces current role permissions without allowing a denied write', async () => {
    const Role = mongoose.model('Role');
    const Staff = mongoose.model('Staff');
    const role = await Role.create({ name: 'Phase 4.3 Read Only Fixture', permissions: ['product.view'], status: 'active' });
    const hash = await (await import('bcrypt')).hash('SyntheticStaff123!', 10);
    await Staff.create({ name: 'Read Only Fixture', email: 'readonly@test.local', passwordHash: hash, role: role._id, status: 'active' });
    const cookie = await loginAs('readonly@test.local', 'SyntheticStaff123!');
    expect((await req('/api/products/admin/list', { cookie })).status).toBe(200);
    const before = await mongoose.model('Product').countDocuments();
    const category = await mongoose.model('Category').findOne({ slug: 'rings' });
    const product = await mongoose.model('Product').findOne({ category: category._id });
    const denied = await req('/api/products', { method: 'POST', cookie, body: { sku: 'RBAC-DENIED', name: 'Denied fixture', category: category._id.toString() } });
    expect(denied.status).toBe(403);
    expect((await req(`/api/products/${product._id}`, { method: 'PUT', cookie, body: { name: 'Unauthorized update' } })).status).toBe(403);
    expect((await req(`/api/products/${product._id}`, { method: 'DELETE', cookie })).status).toBe(403);
    expect((await req('/api/categories/admin/list', { cookie })).status).toBe(403);
    expect((await req('/api/categories', { method: 'POST', cookie, body: { name: 'Denied category', slug: 'denied-category' } })).status).toBe(403);
    expect((await req(`/api/categories/${category._id}`, { method: 'PUT', cookie, body: { name: 'Unauthorized category' } })).status).toBe(403);
    expect((await req(`/api/categories/${category._id}`, { method: 'DELETE', cookie })).status).toBe(403);
    expect(await mongoose.model('Product').countDocuments()).toBe(before);
    expect((await mongoose.model('Product').findById(product._id).lean()).name).toBe(product.name);
    expect((await mongoose.model('Category').findById(category._id).lean()).name).toBe(category.name);
    await Role.updateOne({ _id: role._id }, { $set: { permissions: ['unknown.permission'] } });
    expect((await req('/api/products/admin/list', { cookie })).status).toBe(403);
    await Role.updateOne({ _id: role._id }, { $set: { status: 'inactive' } });
    expect((await req('/api/admin/auth/me', { cookie })).status).toBe(401);
  });

  it('allows only one concurrent refresh rotation and revokes on replay', async () => {
    const cookie = await loginAsAdmin();
    const [first, second] = await Promise.all([
      req('/api/admin/auth/refresh', { method: 'POST', cookie }),
      req('/api/admin/auth/refresh', { method: 'POST', cookie }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 401]);
    const winner = first.status === 200 ? first : second;
    const rotatedCookie = winner.cookies.filter((line) => line.startsWith('staff_token=') || line.startsWith('staff_refresh=')).map((line) => line.split(';', 1)[0]).join('; ');
    expect((await req('/api/admin/auth/me', { cookie: rotatedCookie })).status).toBe(401);
  });

  it('does not allow inactive staff to establish a session', async () => {
    const hash = await (await import('bcrypt')).hash('SyntheticStaff123!', 10);
    await mongoose.model('Staff').create({ name: 'Inactive Fixture', email: 'inactive@test.local', passwordHash: hash, status: 'inactive' });
    const inactive = await req('/api/admin/auth/login', { method: 'POST', body: { email: 'inactive@test.local', password: 'SyntheticStaff123!' } });
    const missing = await req('/api/admin/auth/login', { method: 'POST', body: { email: 'not-found@test.local', password: 'SyntheticStaff123!' } });
    expect(inactive.status).toBe(401);
    expect(inactive.json.error.message).toBe(missing.json.error.message);
  });

  it('applies login throttling and rejects untrusted request origins', async () => {
    const app = createApp({ ...appEnv, AUTH_LOGIN_LIMIT: 2 });
    const agent = request.agent(app);
    const bootstrap = await agent.get('/api/admin/auth/csrf').expect(200);
    for (let attempt = 0; attempt < 2; attempt++) {
      await agent.post('/api/admin/auth/login').set('X-CSRF-Token', bootstrap.body.data.csrfToken)
        .send({ email: 'nobody@test.local', password: 'bad' }).expect(401);
    }
    await agent.post('/api/admin/auth/login').set('X-CSRF-Token', bootstrap.body.data.csrfToken)
      .send({ email: 'nobody@test.local', password: 'bad' }).expect(429);
    expect((await req('/api/health', { headers: { Origin: 'https://untrusted.example' } })).status).toBe(403);
  });

  it('throttles a normalized account across distinct client IPs without exposing the identity', async () => {
    const app = createApp({ ...appEnv, AUTH_LOGIN_LIMIT: 100, AUTH_ACCOUNT_LOGIN_LIMIT: 2 });
    app.set('trust proxy', 1);
    const clients = [request.agent(app), request.agent(app), request.agent(app)];
    const attempts = [
      ['203.0.113.10', 'admin@test.local'],
      ['203.0.113.11', 'ADMIN@TEST.LOCAL'],
      ['203.0.113.12', 'admin@test.local'],
    ];
    const responses = [];
    for (let index = 0; index < attempts.length; index++) {
      const bootstrap = await clients[index].get('/api/admin/auth/csrf').expect(200);
      responses.push(await clients[index].post('/api/admin/auth/login')
        .set('X-Forwarded-For', attempts[index][0])
        .set('X-CSRF-Token', bootstrap.body.data.csrfToken)
        .send({ email: attempts[index][1], password: 'wrong' }));
    }
    expect(responses.map(({ status }) => status)).toEqual([401, 401, 429]);
    expect(responses[0].body.error.message).toBe(responses[1].body.error.message);
    expect(JSON.stringify(responses.map(({ body }) => body))).not.toContain('admin@test.local');

    const unknownClient = request.agent(app);
    const unknownCsrf = await unknownClient.get('/api/admin/auth/csrf').expect(200);
    const unknown = await unknownClient.post('/api/admin/auth/login').set('X-Forwarded-For', '203.0.113.13')
      .set('X-CSRF-Token', unknownCsrf.body.data.csrfToken).send({ email: 'missing@test.local', password: 'wrong' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.message).toBe(responses[0].body.error.message);
  });

  it('does not return password hashes or auth tokens and records redacted login failures', async () => {
    const before = await mongoose.model('AuditLog').countDocuments({ action: 'staff.login.failed' });
    const failed = await req('/api/admin/auth/login', { method: 'POST', body: { email: 'unknown@test.local', password: 'SyntheticSecret' } });
    const successResponse = await req('/api/admin/auth/login', { method: 'POST', body: { email: 'admin@test.local', password: 'TestPass123!' } });
    expect(failed.status).toBe(401);
    expect(successResponse.status).toBe(200);
    expect(JSON.stringify(successResponse.json)).not.toMatch(/passwordHash|staff_token|staff_refresh|SyntheticSecret/);
    const logs = await mongoose.model('AuditLog').find({ action: 'staff.login.failed' }).lean();
    expect(logs.length).toBeGreaterThan(before);
    expect(JSON.stringify(logs)).not.toContain('SyntheticSecret');
  });

  it('fails closed when login audit persistence fails', async () => {
    const AuditLog = mongoose.model('AuditLog');
    const before = await mongoose.model('Session').countDocuments();
    const create = vi.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('synthetic audit storage outage'));
    try {
      const response = await req('/api/admin/auth/login', { method: 'POST', body: { email: 'admin@test.local', password: 'TestPass123!' } });
      expect(response.status).toBe(503);
      expect(response.cookies.some((cookie) => cookie.startsWith('staff_token='))).toBe(false);
      expect(await mongoose.model('Session').countDocuments()).toBe(before);
    } finally { create.mockRestore(); }
  });

  it('does not rotate a refresh token when its audit event cannot be persisted', async () => {
    const cookie = await loginAsAdmin();
    const token = cookie.match(/(?:^|;\s*)staff_token=([^;]+)/)?.[1];
    const session = await mongoose.model('Session').findById(jwt.decode(token).sid);
    const beforeHash = session.refreshTokenHash;
    const create = vi.spyOn(mongoose.model('AuditLog'), 'create').mockRejectedValueOnce(new Error('synthetic audit storage outage'));
    try {
      const response = await req('/api/admin/auth/refresh', { method: 'POST', cookie });
      expect(response.status).toBe(503);
      expect((await mongoose.model('Session').findById(session._id)).refreshTokenHash).toBe(beforeHash);
      expect(response.cookies.some((item) => item.startsWith('staff_refresh='))).toBe(false);
    } finally { create.mockRestore(); }
  });

  it('rolls back a catalogue mutation when its required audit write fails', async () => {
    const cookie = await loginAsAdmin();
    const before = await mongoose.model('Product').countDocuments();
    const create = vi.spyOn(mongoose.model('AuditLog'), 'create').mockRejectedValueOnce(new Error('synthetic audit storage outage'));
    try {
      const response = await req('/api/products', { method: 'POST', cookie, body: { sku: 'AUDIT-ROLLBACK', name: 'Synthetic rollback', category: String((await mongoose.model('Category').findOne({ slug: 'rings' }))._id) } });
      expect(response.status).toBe(503);
      expect(await mongoose.model('Product').countDocuments()).toBe(before);
      expect(await mongoose.model('Product').exists({ sku: 'AUDIT-ROLLBACK' })).toBeNull();
    } finally { create.mockRestore(); }
  });

  it('still denies an unauthorized write if denial-audit persistence fails', async () => {
    const Role = mongoose.model('Role');
    const role = await Role.create({ name: 'Audit Denial Fixture', permissions: ['product.view'], status: 'active' });
    const hash = await (await import('bcrypt')).hash('SyntheticStaff123!', 10);
    await mongoose.model('Staff').create({ name: 'Audit Denial Fixture', email: 'audit-denial@test.local', passwordHash: hash, role: role._id, status: 'active' });
    const cookie = await loginAs('audit-denial@test.local', 'SyntheticStaff123!');
    const before = await mongoose.model('Product').countDocuments();
    const create = vi.spyOn(mongoose.model('AuditLog'), 'create').mockRejectedValueOnce(new Error('synthetic audit storage outage'));
    try {
      const response = await req('/api/products', { method: 'POST', cookie, body: { sku: 'DENIAL-AUDIT', name: 'Denied fixture', category: String((await mongoose.model('Category').findOne({ slug: 'rings' }))._id) } });
      expect(response.status).toBe(503);
      expect(await mongoose.model('Product').countDocuments()).toBe(before);
    } finally { create.mockRestore(); }
  });

  it('revokes and clears a session even when the logout audit write fails', async () => {
    const cookie = await loginAsAdmin();
    const create = vi.spyOn(mongoose.model('AuditLog'), 'create').mockRejectedValueOnce(new Error('synthetic audit storage outage'));
    try {
      const response = await req('/api/admin/auth/logout', { method: 'POST', cookie });
      expect(response.status).toBe(503);
      expect(response.cookies.some((item) => item.startsWith('staff_token=;'))).toBe(true);
      expect((await req('/api/admin/auth/me', { cookie })).status).toBe(401);
    } finally { create.mockRestore(); }
  });
});

// ==================== Protected Admin Product API ====================

describe('Protected Admin Product API', () => {
  let cookie;

  beforeAll(async () => {
    cookie = await loginAsAdmin();
  });

  it('GET /api/products/admin/list requires auth', async () => {
    const r = await req('/api/products/admin/list');
    expect(r.status).toBe(401);
  });

  it('GET /api/products/admin/list returns all products including drafts', async () => {
    const r = await req('/api/products/admin/list', { cookie });
    expect(r.status).toBe(200);
    expect(r.json.pagination.total).toBe(123);
  });

  it('POST /api/products creates a new product', async () => {
    const catDoc = await mongoose.model('Category').findOne({ slug: 'rings' });
    const r = await req('/api/products', {
      method: 'POST',
      cookie,
      body: {
        sku: 'TEST-001',
        name: 'Test Ring',
        category: catDoc._id.toString(),
        pricePaise: 100000,
        descriptionHtml: '<p onclick="alert(1)">A ring</p><script>alert(2)</script><img src=x>',
      },
    });
    expect(r.status).toBe(201);
    expect(r.json.data.sku).toBe('TEST-001');
    expect(r.json.data.status).toBe('draft');
    expect(r.json.data.descriptionHtml).toBe('<p>A ring</p>');
  });

  it('PUT /api/products/:id updates a product', async () => {
    const p = await mongoose.model('Product').findOne({ sku: 'TEST-001' });
    const r = await req(`/api/products/${p._id}`, {
      method: 'PUT',
      cookie,
      body: { name: 'Updated Test Ring', version: p.__v },
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.data.name).toBe('Updated Test Ring');
  });

  it('rejects product creation without auth', async () => {
    const r = await req('/api/products', {
      method: 'POST',
      body: { sku: 'FAIL', name: 'No Auth', category: 'fake' },
    });
    expect(r.status).toBe(401);
  });

  it('rejects lifecycle and identity mass assignment and stale product writes', async () => {
    const product = await mongoose.model('Product').findOne({ sku: 'TEST-001' });
    const protectedWrite = await req(`/api/products/${product._id}`, { method: 'PUT', cookie, body: { name: 'Nope', status: 'published', version: product.__v } });
    expect(protectedWrite.status, JSON.stringify(protectedWrite.json)).toBe(400);
    expect(protectedWrite.json.error.code).toBe('PROTECTED_FIELD');
    const staleWrite = await req(`/api/products/${product._id}`, { method: 'PUT', cookie, body: { name: 'Stale name', version: product.__v + 1 } });
    expect(staleWrite.status, JSON.stringify(staleWrite.json)).toBe(409);
    expect(staleWrite.json.error.code).toBe('VERSION_CONFLICT');
  });

  it('requires verified product and price data, a valid category, and media before publication', async () => {
    const product = await mongoose.model('Product').findOne({ sku: 'TEST-001' });
    const r = await req(`/api/products/${product._id}/publish`, { method: 'POST', cookie, body: { version: product.__v } });
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json.error.code).toBe('PUBLICATION_INELIGIBLE');
    const stored = await mongoose.model('Product').findById(product._id).lean();
    expect(stored.status).toBe('draft');
    expect(stored.verification).toBe('pending');
    expect(stored.priceVerification).toBe('pending');
  });

  it('DELETE /api/products/:id archives a product', async () => {
    const p = await mongoose.model('Product').findOne({ sku: 'TEST-001' });
    const r = await req(`/api/products/${p._id}`, { method: 'DELETE', cookie, body: { version: p.__v } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.data.archived).toBe(true);
  });
});

// ==================== Protected Admin Category API ====================

describe('Protected Admin Category API', () => {
  let cookie;
  let categoryFixture;
  let sharedImage;

  const categoryImage = (color = '#123456', width = 128, height = 128) => require('sharp')({
    create: { width, height, channels: 3, background: color },
  }).png().toBuffer();

  const uploadCategory = (name, binary) => req('/api/categories/admin/create-with-logo', {
    method: 'POST', cookie, binary,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Category-Name': encodeURIComponent(name) },
  });

  beforeAll(async () => {
    cookie = await loginAsAdmin();
  });

  it('GET /api/categories/admin/list requires auth', async () => {
    const r = await req('/api/categories/admin/list');
    expect(r.status).toBe(401);
  });

  it('GET /api/categories/admin/list returns all categories', async () => {
    const r = await req('/api/categories/admin/list', { cookie });
    expect(r.status).toBe(200);
    expect(r.json.data.length).toBe(8);
  });

  it('POST /api/categories creates a new category', async () => {
    const sharp = require('sharp');
    const square = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#223344' } }).png().toBuffer();
    const r = await req('/api/categories', {
      method: 'POST',
      cookie,
      body: { name: ' Test   Category ', thumbImage: '000000000000000000000000' },
    });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('INVALID_ASSET');

    const createdCategory = await req('/api/categories/admin/create-with-logo', {
      method: 'POST', cookie, binary: square,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Category-Name': encodeURIComponent('Test Category') },
    });
    expect(createdCategory.status).toBe(201);
    expect(createdCategory.json.data.name).toBe('Test Category');
    expect(createdCategory.json.data.slug).toBe('test-category');
    expect(createdCategory.json.data.thumbImage).toBeTruthy();
    categoryFixture = createdCategory.json.data;
    sharedImage = String(categoryFixture.thumbImage);
  });

  it('searches literally with bounded pagination and returns a safe edit record', async () => {
    const list = await req('/api/categories/admin/list', { cookie, query: { q: '[', page: '1', limit: '1' } });
    expect(list.status).toBe(200);
    expect(list.json.data).toEqual([]);
    expect(list.json.pagination).toMatchObject({ total: 0, page: 1, limit: 1, pages: 0 });

    const edit = await req(`/api/categories/admin/${categoryFixture._id}`, { cookie });
    expect(edit.status).toBe(200);
    expect(edit.json.data.slug).toBe('test-category');
    expect(edit.json.data.__v).toBe(0);
    expect(edit.json.data.stats).toBeUndefined();
    expect(edit.json.data.sourceRef).toBeUndefined();
  });

  it('rejects normalized duplicate names and unsupported create fields safely', async () => {
    const duplicate = await req('/api/categories', {
      method: 'POST', cookie,
      body: { name: '  test   CATEGORY ', thumbImage: sharedImage },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.json.error.code).toBe('CATEGORY_NAME_CONFLICT');

    const unsupported = await req('/api/categories', {
      method: 'POST', cookie,
      body: { name: 'Unsupported Slug', slug: 'caller-controlled', thumbImage: sharedImage },
    });
    expect(unsupported.status).toBe(400);
  });

  it('prevents concurrent case-insensitive category name and slug duplicates', async () => {
    const create = (name) => req('/api/categories', {
      method: 'POST', cookie,
      body: { name, thumbImage: sharedImage },
    });
    const responses = await Promise.all([
      create('Concurrent Category Fixture'),
      create(' concurrent   category fixture '),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(responses.find(({ status }) => status === 409).json.error.code).toBe('CATEGORY_NAME_CONFLICT');
    const duplicates = await mongoose.model('Category').find({ name: 'Concurrent Category Fixture' })
      .collation({ locale: 'en', strength: 2 }).lean();
    expect(duplicates).toHaveLength(1);
  });

  it('edits a category without changing its slug and keeps home visibility independent', async () => {
    const updated = await req(`/api/categories/${categoryFixture._id}`, {
      method: 'PUT', cookie,
      body: { name: 'Renamed Test Category', showOnHome: false, version: 0 },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.data.name).toBe('Renamed Test Category');
    expect(updated.json.data.slug).toBe('test-category');
    expect(updated.json.data.status).toBe('active');
    expect(updated.json.data.showOnHome).toBe(false);

    expect((await req('/api/categories')).json.data.some(({ slug }) => slug === 'test-category')).toBe(true);
    expect((await req('/api/homepage')).json.data.categories.some(({ slug }) => slug === 'test-category')).toBe(false);
    expect((await req(`/api/categories/${updated.json.data.slug}`)).status).toBe(200);
    expect((await req(`/api/categories/${categoryFixture._id}`, { method: 'PUT', cookie, body: { name: 'Stale Name', version: 0 } })).status).toBe(409);
  });

  it('validates file contents and square ratio before creating any asset', async () => {
    const assets = mongoose.model('Asset');
    const before = await assets.countDocuments({ assetType: 'category_image' });
    const corrupt = await uploadCategory('Corrupt Image Fixture', Buffer.from('not an image'));
    expect(corrupt.status).toBe(415);
    expect(corrupt.json.error.code).toBe('UNSUPPORTED_MEDIA');
    const wide = await uploadCategory('Wide Image Fixture', await categoryImage('#123456', 180, 120));
    expect(wide.status).toBe(400);
    expect(wide.json.error.code).toBe('INVALID_IMAGE_RATIO');
    expect(await assets.countDocuments({ assetType: 'category_image' })).toBe(before);
  });

  it('reuses shared images and replacement preserves the other category reference', async () => {
    const shared = await uploadCategory('Shared Image Fixture', await categoryImage('#223344'));
    expect(shared.status).toBe(201);
    expect(String(shared.json.data.thumbImage)).toBe(sharedImage);
    const first = await mongoose.model('Category').findOne({ slug: 'test-category' });
    const second = await mongoose.model('Category').findOne({ slug: 'shared-image-fixture' });
    const assetModel = mongoose.model('Asset');
    expect((await assetModel.findById(sharedImage)).usage.filter(({ model, docId, field }) => model === 'Category' && field === 'thumbImage' && [String(first._id), String(second._id)].includes(String(docId)))).toHaveLength(2);

    const replacement = await req(`/api/categories/${first._id}/edit-with-logo`, {
      method: 'PUT', cookie, binary: await categoryImage('#abcdef'),
      headers: { 'Content-Type': 'application/octet-stream', 'X-Category-Name': encodeURIComponent('Renamed Test Category'), 'X-Category-Version': String(first.__v) },
    });
    expect(replacement.status).toBe(200);
    expect(String(replacement.json.data.thumbImage)).not.toBe(sharedImage);
    const retained = await assetModel.findById(sharedImage).lean();
    expect(retained).toBeTruthy();
    expect(retained.usage.some(({ docId }) => String(docId) === String(second._id))).toBe(true);
  });

  it('rolls back category image metadata and removes staged GridFS files if audit persistence fails', async () => {
    const Asset = mongoose.model('Asset');
    const Category = mongoose.model('Category');
    const AuditLog = mongoose.model('AuditLog');
    const assetService = await import('../src/services/asset.service.js');
    const buffer = await categoryImage('#654321');
    const checksum = assetService.computeChecksum(buffer);
    const beforeCategories = await Category.countDocuments({});
    const create = vi.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('synthetic audit persistence failure'));
    const response = await uploadCategory('Audit Rollback Fixture', buffer);
    create.mockRestore();
    expect(response.status).toBe(503);
    expect(await Category.countDocuments({})).toBe(beforeCategories);
    expect(await Asset.countDocuments({ checksum, assetType: 'category_image' })).toBe(0);
    const files = await mongoose.connection.db.collection('media.files').countDocuments({ 'metadata.checksum': checksum });
    expect(files).toBe(0);
  });

  it('blocks archive when draft or inactive non-archived products still reference a category', async () => {
    const products = mongoose.model('Product');
    const category = await mongoose.model('Category').findOne({ slug: 'rings' });
    await products.updateOne({ category: category._id }, { $set: { isActive: false, status: 'draft' } });
    const response = await req(`/api/categories/${category._id}`, { method: 'DELETE', cookie });
    expect(response.status).toBe(409);
    expect(response.json.error.code).toBe('CATEGORY_IN_USE');
    expect(response.json.error.message).toContain('30 non-archived product(s)');
    expect((await mongoose.model('Category').findById(category._id)).archivedAt).toBeFalsy();
  });

  it('serializes concurrent category archive and product assignment', async () => {
    const category = await mongoose.model('Category').create({ name: 'Relationship Race Fixture', slug: 'relationship-race-fixture' });
    const [archive, assignment] = await Promise.all([
      req(`/api/categories/${category._id}`, { method: 'DELETE', cookie }),
      req('/api/products', {
        method: 'POST', cookie,
        body: { sku: 'RACE-CAT-01', name: 'Category Race Product', category: String(category._id) },
      }),
    ]);
    const persistedCategory = await mongoose.model('Category').findById(category._id);
    const persistedProduct = await mongoose.model('Product').findOne({ sku: 'RACE-CAT-01' });
    if (archive.status === 200) {
      expect(assignment.status).toBe(400);
      expect(persistedCategory.archivedAt).toBeTruthy();
      expect(persistedProduct).toBeFalsy();
    } else {
      expect(archive.status).toBe(409);
      expect(assignment.status).toBe(201);
      expect(persistedCategory.archivedAt).toBeFalsy();
      expect(String(persistedProduct.category)).toBe(String(category._id));
    }
  });

  it('rejects assigning products to inactive categories', async () => {
    const category = await mongoose.model('Category').create({ name: 'Inactive Assignment Fixture', slug: 'inactive-assignment-fixture', status: 'inactive' });
    const response = await req('/api/products', {
      method: 'POST', cookie,
      body: { sku: 'INACTIVE-CAT-01', name: 'Inactive Category Product', category: String(category._id) },
    });
    expect(response.status).toBe(400);
    expect(response.json.error.code).toBe('INVALID_CATEGORY');
    expect(await mongoose.model('Product').exists({ sku: 'INACTIVE-CAT-01' })).toBeFalsy();
  });

  it('DELETE /api/categories/:id archives a category', async () => {
    const c = await mongoose.model('Category').findOne({ slug: 'shared-image-fixture' });
    const r = await req(`/api/categories/${c._id}`, { method: 'DELETE', cookie });
    expect(r.status).toBe(200);
    expect(r.json.data.archived).toBe(true);
  });
});

// ==================== Asset Serving API ====================

async function uploadWideTestAsset() {
  const sharp = require('sharp');
  const { uploadAsset } = require('../src/services/asset.service');
  const buffer = await sharp({
    create: { width: 1500, height: 1000, channels: 3, background: '#112233' },
  }).webp().toBuffer();
  return uploadAsset({ buffer, originalFilename: 'wide-fixture.webp', mimeType: 'image/webp', assetType: 'product_image' });
}

describe('Asset Serving API', () => {
  it('requires asset.view permission for the media library', async () => {
    expect((await req('/api/assets/admin/list')).status).toBe(401);
    const cookie = await loginAsAdmin();
    const response = await req('/api/assets/admin/list', { cookie, query: { page: '1', limit: '3' } });
    expect(response.status).toBe(200);
    expect(response.json.success).toBe(true);
    expect(response.json.data).toHaveLength(3);
    expect(response.json.pagination.total).toBeGreaterThan(0);
  });

  it('validates uploaded image content instead of trusting the filename or MIME header', async () => {
    const cookie = await loginAsAdmin();
    const response = await req('/api/assets/admin/upload', {
      method: 'POST', cookie, binary: Buffer.from('not an image'),
      headers: { 'Content-Type': 'application/octet-stream', 'X-Asset-Type': 'other', 'X-Asset-Filename': 'fake.png' },
    });
    expect(response.status).toBe(415);
    expect(response.json.error.code).toBe('UNSUPPORTED_MEDIA');
  });

  it('GET /api/assets/:id serves an asset', async () => {
    const asset = await mongoose.model('Asset').findOne({ assetType: 'product_image', status: 'active' });
    const url = new URL(`/api/assets/${asset._id}`, base);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/image/);
    expect(res.headers.get('cache-control')).toContain('immutable');
  });

  it.each(['s', 'm', 'l'])('serves a complete %s variant', async (variant) => {
    const asset = await mongoose.model('Asset').findOne({
      status: 'active',
      'variants.name': variant,
    }) || await uploadWideTestAsset();
    const expectedSize = asset.variants.find((entry) => entry.name === variant).size;
    const url = new URL(`/api/assets/${asset._id}/${variant}`, base);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(Number(res.headers.get('content-length'))).toBe(expectedSize);
    expect((await res.arrayBuffer()).byteLength).toBe(expectedSize);
  });

  it('falls back to the original 18np2041-1-l.webp for m and l', async () => {
    const asset = await mongoose.model('Asset').findOne({ filename: '18np2041-1-l.webp' });
    expect(asset).toBeTruthy();
    expect(asset.variants.map(({ name }) => name).sort()).toEqual(['original', 's']);

    const fetchVariant = async (variant) => {
      const response = await fetch(new URL(`/api/assets/${asset._id}/${variant}`, base));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/webp');
      return Buffer.from(await response.arrayBuffer());
    };
    const original = await fetchVariant('original');
    expect(await fetchVariant('m')).toEqual(original);
    expect(await fetchVariant('l')).toEqual(original);
  });

  it('returns 400 for an invalid asset ID', async () => {
    expect((await req('/api/assets/invalid')).status).toBe(400);
  });

  it('returns 404 for nonexistent asset', async () => {
    const fakeId = new mongoose.Types.ObjectId();
    const r = await req(`/api/assets/${fakeId}`);
    expect(r.status).toBe(404);
  });
});

describe('Read-only Admin Commerce API', () => {
  it('provides privacy-safe wishlist popularity and draft-only Deal of the Day management', async () => {
    const cookie = await loginAsAdmin();
    const Category = mongoose.model('Category');
    const Product = mongoose.model('Product');
    const Wishlist = mongoose.model('Wishlist');
    const DealOfDay = mongoose.model('DealOfDay');
    const User = mongoose.model('User');
    const category = await Category.findOne({ slug: 'rings', status: 'active', archivedAt: null });
    const suffix = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
    const sku = `WLD${suffix}`.slice(0, 24);
    const [product] = await Product.create([{
      sku, slug: sku.toLowerCase(), name: 'Synthetic Wishlist and Deal Ring', category: category._id,
      status: 'published', isActive: true, verification: 'verified', priceVerification: 'verified', pricePaise: 140000,
    }]);
    const [unverified] = await Product.create([{
      sku: `WLU${suffix}`.slice(0, 24), slug: `wishlist-unverified-${suffix}`,
      name: 'Synthetic Hidden Wishlist Ring', category: category._id, status: 'published', isActive: true, pricePaise: 90000,
    }]);
    const users = await User.create([
      { name: 'Private Wishlist Customer One', email: `wl-one-${suffix}@test.local` },
      { name: 'Private Wishlist Customer Two', email: `wl-two-${suffix}@test.local` },
    ]);
    try {
      await Wishlist.create([
        { user: users[0]._id, items: [{ product: product._id, addedAt: new Date('2026-01-02T00:00:00Z') }, { product: unverified._id }] },
        { user: users[1]._id, items: [{ product: product._id, addedAt: new Date('2026-01-03T00:00:00Z') }] },
      ]);
      const unauthenticated = await req('/api/admin/commerce/wishlists');
      expect(unauthenticated.status).toBe(401);
      const list = await req('/api/admin/commerce/wishlists', { cookie });
      expect(list.status).toBe(200);
      expect(list.json.data).toEqual([expect.objectContaining({
        product: expect.objectContaining({ sku, name: 'Synthetic Wishlist and Deal Ring' }), wishlistCount: 2,
      })]);
      expect(JSON.stringify(list.json)).not.toContain('Private Wishlist Customer');
      expect((await req('/api/admin/commerce/wishlists?q=missing', { cookie })).json.data).toEqual([]);

      const activeAttempt = await req('/api/admin/commerce/deals', { method: 'POST', cookie, body: { product: product._id, status: 'active' } });
      expect(activeAttempt.status).toBe(400);
      const draftResponse = await req('/api/admin/commerce/deals', { method: 'POST', cookie, body: { product: product._id, displayOrder: 3 } });
      expect(draftResponse.status).toBe(201);
      expect(draftResponse.json.data).toMatchObject({ product: product._id.toString(), status: 'inactive', displayOrder: 3 });
      const deal = await DealOfDay.findById(draftResponse.json.data._id);
      expect(deal.status).toBe('inactive');
      const updated = await req(`/api/admin/commerce/deals/${deal._id}`, { method: 'PUT', cookie, body: { displayOrder: 4, __v: deal.__v } });
      expect(updated.status).toBe(200);
      expect(updated.json.data).toMatchObject({ status: 'inactive', displayOrder: 4 });
      const stale = await req(`/api/admin/commerce/deals/${deal._id}`, { method: 'PUT', cookie, body: { displayOrder: 5, __v: deal.__v } });
      expect(stale.status).toBe(409);

      const active = await DealOfDay.create({ product: unverified._id, status: 'active' });
      const activeUpdate = await req(`/api/admin/commerce/deals/${active._id}`, { method: 'PUT', cookie, body: { displayOrder: 5, __v: active.__v } });
      expect(activeUpdate.status).toBe(409);
      expect((await DealOfDay.findById(active._id)).status).toBe('active');
      expect(await mongoose.model('AuditLog').countDocuments({ action: /^deal_draft\./ })).toBeGreaterThan(0);
    } finally {
      await Promise.all([
        Wishlist.deleteMany({ user: { $in: users.map(({ _id }) => _id) } }),
        User.deleteMany({ _id: { $in: users.map(({ _id }) => _id) } }),
        DealOfDay.deleteMany({ product: { $in: [product._id, unverified._id] } }),
        Product.deleteMany({ _id: { $in: [product._id, unverified._id] } }),
      ]);
    }
  });
});

describe('Customer account and persistence API', () => {
  it('registers and logs in a customer, protects profile, and persists an address', async () => {
    const email = `customer-${Date.now()}@test.local`;
    const registered = await req('/api/customer/register', { method: 'POST', skipCsrf: true, body: { name: 'Test Customer', email, phone: `9${String(Date.now()).slice(-9)}`, password: 'SecurePass123!' } });
    expect(registered.status).toBe(201);
    const loggedIn = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email, password: 'SecurePass123!' } });
    expect(loggedIn.status).toBe(200);
    const cookie = loggedIn.cookies.filter((line) => line.startsWith('customer_token=')).map((line) => line.split(';', 1)[0]).join('; ');
    expect((await req('/api/customer/me')).status).toBe(401);
    expect((await req('/api/customer/me', { cookie })).json.data.email).toBe(email);
    const address = await req('/api/customer/addresses', { method: 'POST', cookie, skipCsrf: true, body: { name: 'Test Customer', phone: '9876543210', line1: '1 Test Street', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' } });
    expect(address.status).toBe(201);
    expect((await req('/api/customer/me', { cookie })).json.data.addresses).toHaveLength(1);
    await req('/api/customer/logout', { method: 'POST', cookie, skipCsrf: true });
    expect((await req('/api/customer/me', { cookie })).status).toBe(401);
  });

  it('persists a guest cart and rejects unverified products', async () => {
    const cart = await req('/api/customer/cart');
    expect(cart.status).toBe(200);
    expect(cart.json.data.items).toEqual([]);
    const guestCookie = cart.cookies.find((line) => line.startsWith('cart_guest=')).split(';', 1)[0];
    const saved = await req('/api/customer/cart', { method: 'PUT', cookie: guestCookie, skipCsrf: true, body: { items: [] } });
    expect(saved.status).toBe(200);
    expect((await req('/api/customer/cart', { cookie: guestCookie })).json.data.items).toEqual([]);
    expect((await req('/api/customer/cart', { method: 'PUT', cookie: guestCookie, skipCsrf: true, body: { items: [{ product: new mongoose.Types.ObjectId().toString(), qty: 1 }] } })).status).toBe(400);
  });

  it('validates owned addresses, product options, stock, and price verification before checkout without creating an order', async () => {
    const Category = mongoose.model('Category');
    const Product = mongoose.model('Product');
    const Order = mongoose.model('Order');
    const category = await Category.findOne({ status: 'active', archivedAt: null });
    const sku = `CHK${Date.now()}`;
    const product = await Product.create({
      sku, slug: sku.toLowerCase(), name: 'Synthetic Checkout Validation Ring', category: category._id,
      status: 'published', isActive: true, verification: 'verified', priceVerification: 'verified', pricePaise: 850000,
      goldKarat: 18, purityOptions: [{ karat: 18, enabled: true }], metalColourOptions: ['yellow'], sizeOptions: ['7'],
      stock: { mode: 'tracked', qty: 2 },
    });
    const email = `checkout-${Date.now()}@test.local`;
    await req('/api/customer/register', { method: 'POST', skipCsrf: true, body: { name: 'Checkout Customer', email, password: 'SecurePass123!' } });
    const login = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email, password: 'SecurePass123!' } });
    const cookie = login.cookies.find((line) => line.startsWith('customer_token=')).split(';', 1)[0];
    const address = await req('/api/customer/addresses', { method: 'POST', cookie, skipCsrf: true, body: { name: 'Checkout Customer', phone: '9876543210', line1: '1 Synthetic Road', city: 'Madurai', state: 'Tamil Nadu', pincode: '625001', isDefault: true } });
    expect(address.status).toBe(201);

    const wrongOption = await req('/api/customer/cart', { method: 'PUT', cookie, skipCsrf: true, body: { items: [{ product: product._id, purity: '22 KT', colour: 'Yellow', size: '7', qty: 1 }] } });
    expect(wrongOption.status).toBe(400);
    const saved = await req('/api/customer/cart', { method: 'PUT', cookie, skipCsrf: true, body: { items: [{ product: product._id, purity: '18 KT', colour: 'Yellow', size: '7', qty: 1 }] } });
    expect(saved.status).toBe(200);

    const foreignAddress = await req('/api/customer/checkout/validate', { method: 'POST', cookie, skipCsrf: true, body: { addressId: new mongoose.Types.ObjectId().toString() } });
    expect(foreignAddress.status).toBe(400);
    const validated = await req('/api/customer/checkout/validate', { method: 'POST', cookie, skipCsrf: true, body: { addressId: address.json.data._id } });
    expect(validated.status).toBe(200);
    expect(validated.json.data).toMatchObject({ validationStatus: 'ready_for_pricing_rules', orderCreationEnabled: false });
    expect(validated.json.data.items).toEqual([expect.objectContaining({ sku, qty: 1 })]);
    expect(JSON.stringify(validated.json.data)).not.toContain('unitPricePaise');
    expect(await Order.countDocuments({ user: login.json.data.id })).toBe(0);

    await Product.updateOne({ _id: product._id }, { $set: { priceVerification: 'pending' } });
    const unverified = await req('/api/customer/checkout/validate', { method: 'POST', cookie, skipCsrf: true, body: { addressId: address.json.data._id } });
    expect(unverified.status).toBe(409);
    expect(unverified.json.error.code).toBe('PRODUCT_NOT_CHECKOUT_READY');
  });

  it('returns order detail only to its owning customer with historical snapshots', async () => {
    const Order = mongoose.model('Order');
    const suffix = Date.now();
    const ownerEmail = `order-owner-${suffix}@test.local`;
    const otherEmail = `order-other-${suffix}@test.local`;
    const ownerRegistration = await req('/api/customer/register', { method: 'POST', skipCsrf: true, body: { name: 'Order Owner', email: ownerEmail, password: 'SecurePass123!' } });
    const otherRegistration = await req('/api/customer/register', { method: 'POST', skipCsrf: true, body: { name: 'Other Customer', email: otherEmail, password: 'SecurePass123!' } });
    const ownerLogin = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email: ownerEmail, password: 'SecurePass123!' } });
    const otherLogin = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email: otherEmail, password: 'SecurePass123!' } });
    const ownerCookie = ownerLogin.cookies.find((line) => line.startsWith('customer_token=')).split(';', 1)[0];
    const otherCookie = otherLogin.cookies.find((line) => line.startsWith('customer_token=')).split(';', 1)[0];
    const order = await Order.create({
      orderNo: `BD-${suffix}`, user: ownerRegistration.json.data.id,
      customerSnapshot: { name: 'Order Owner', email: ownerEmail },
      shippingAddress: { name: 'Order Owner', line1: 'Synthetic Order Road', city: 'Madurai' },
      items: [{ sku: 'SYNTHETIC-ORDER-SKU', name: 'Historical Ring Name', qty: 1, unitPricePaise: 125000 }],
      totals: { subtotal: 125000, grandTotal: 125000 }, status: 'pending', paymentStatus: 'pending', currency: 'INR',
    });

    expect((await req(`/api/customer/orders/${order._id}`, { cookie: ownerCookie })).json.data).toMatchObject({
      orderNo: `BD-${suffix}`, shippingAddress: { line1: 'Synthetic Order Road' },
      items: [expect.objectContaining({ sku: 'SYNTHETIC-ORDER-SKU', name: 'Historical Ring Name', unitPricePaise: 125000 })],
    });
    expect((await req(`/api/customer/orders/${order._id}`, { cookie: otherCookie })).status).toBe(404);
    expect((await req(`/api/customer/orders/${order._id}`)).status).toBe(401);
    expect((await req('/api/customer/orders/not-an-id', { cookie: ownerCookie })).status).toBe(400);
  });

  it('allows customer password change and revokes other sessions', async () => {
    const suffix = Date.now();
    const email = `pw-change-${suffix}@test.local`;
    await req('/api/customer/register', { method: 'POST', skipCsrf: true, body: { name: 'PW Test', email, password: 'OriginalPass10!' } });
    const login1 = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email, password: 'OriginalPass10!' } });
    const cookie1 = login1.cookies.find((c) => c.startsWith('customer_token=')).split(';', 1)[0];

    const badCurrent = await req('/api/customer/change-password', { method: 'POST', cookie: cookie1, body: { currentPassword: 'WrongPassword', newPassword: 'NewSecure123!' } });
    expect(badCurrent.status).toBe(401);

    const samePw = await req('/api/customer/change-password', { method: 'POST', cookie: cookie1, body: { currentPassword: 'OriginalPass10!', newPassword: 'OriginalPass10!' } });
    expect(samePw.status).toBe(400);

    const changed = await req('/api/customer/change-password', { method: 'POST', cookie: cookie1, body: { currentPassword: 'OriginalPass10!', newPassword: 'NewSecure123!' } });
    expect(changed.status).toBe(200);
    expect(changed.json.data.changed).toBe(true);

    const newLogin = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email, password: 'NewSecure123!' } });
    expect(newLogin.status).toBe(200);

    const oldLogin = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email, password: 'OriginalPass10!' } });
    expect(oldLogin.status).toBe(401);
  });
});

describe('Admin order management', () => {
  it('transitions order status and updates shipment tracking', async () => {
    const cookie = await loginAsAdmin();
    const Order = mongoose.model('Order');
    const order = await Order.create({
      orderNo: `ADM-${Date.now()}`, customerSnapshot: { name: 'Status Test' },
      shippingAddress: { name: 'Test', line1: 'Test Road', city: 'Test City' },
      items: [{ sku: 'TST-01', name: 'Test Ring', qty: 1, unitPricePaise: 100000 }],
      totals: { subtotal: 100000, grandTotal: 100000 }, status: 'pending', paymentStatus: 'pending', currency: 'INR',
    });

    const detail = await req(`/api/admin/commerce/orders/${order._id}`, { cookie });
    expect(detail.status).toBe(200);
    expect(detail.json.data.__v).toBe(0);

    const confirm = await req(`/api/admin/commerce/orders/${order._id}/status`, { method: 'PUT', cookie, body: { status: 'confirmed', note: 'Verified by staff', __v: 0 } });
    expect(confirm.status).toBe(200);
    expect(confirm.json.data.status).toBe('confirmed');
    expect(confirm.json.data.statusHistory).toContainEqual(expect.objectContaining({ status: 'confirmed', note: 'Verified by staff' }));

    const invalid = await req(`/api/admin/commerce/orders/${order._id}/status`, { method: 'PUT', cookie, body: { status: 'delivered', __v: confirm.json.data.__v } });
    expect(invalid.status).toBe(400);

    const shipment = await req(`/api/admin/commerce/orders/${order._id}/shipment`, { method: 'PUT', cookie, body: { carrier: 'BlueDart', trackingNo: 'BD123456', __v: confirm.json.data.__v } });
    expect(shipment.status).toBe(200);
    expect(shipment.json.data.shipment.carrier).toBe('BlueDart');
    expect(shipment.json.data.shipment.trackingNo).toBe('BD123456');

    const staleStatus = await req(`/api/admin/commerce/orders/${order._id}/status`, { method: 'PUT', cookie, body: { status: 'processing', __v: 0 } });
    expect(staleStatus.status).toBe(409);
  });

  it('admin status changes are visible to the owning customer', async () => {
    const adminCookie = await loginAsAdmin();
    const suffix = Date.now();
    const email = `sync-test-${suffix}@test.local`;
    await req('/api/customer/register', { method: 'POST', skipCsrf: true, body: { name: 'Sync User', email, password: 'SyncUserPass10!' } });
    const login = await req('/api/customer/login', { method: 'POST', skipCsrf: true, body: { email, password: 'SyncUserPass10!' } });
    const customerCookie = login.cookies.find((c) => c.startsWith('customer_token=')).split(';', 1)[0];

    const User = mongoose.model('User');
    const user = await User.findOne({ email });
    const Order = mongoose.model('Order');
    const order = await Order.create({
      orderNo: `SYNC-${suffix}`, user: user._id, customerSnapshot: { name: 'Sync User' },
      shippingAddress: { name: 'Sync', line1: 'Sync Road', city: 'Mumbai' },
      items: [{ sku: 'SNC-01', name: 'Sync Ring', qty: 1, unitPricePaise: 50000 }],
      totals: { subtotal: 50000, grandTotal: 50000 }, status: 'pending', paymentStatus: 'pending', currency: 'INR',
    });

    const customerBefore = await req(`/api/customer/orders/${order._id}`, { cookie: customerCookie });
    expect(customerBefore.status).toBe(200);
    expect(customerBefore.json.data.status).toBe('pending');

    const adminConfirm = await req(`/api/admin/commerce/orders/${order._id}/status`, { method: 'PUT', cookie: adminCookie, body: { status: 'confirmed', note: 'Admin confirmed', __v: 0 } });
    expect(adminConfirm.status).toBe(200);
    const customerAfter = await req(`/api/customer/orders/${order._id}`, { cookie: customerCookie });
    expect(customerAfter.json.data.status).toBe('confirmed');
    expect(customerAfter.json.data.statusHistory).toContainEqual(expect.objectContaining({ status: 'confirmed' }));

    const shipResult = await req(`/api/admin/commerce/orders/${order._id}/shipment`, { method: 'PUT', cookie: adminCookie, body: { carrier: 'DTDC', trackingNo: 'DTDC999', __v: adminConfirm.json.data.__v } });
    expect(shipResult.status).toBe(200);
    const customerShipment = await req(`/api/customer/orders/${order._id}`, { cookie: customerCookie });
    expect(customerShipment.json.data.shipment.carrier).toBe('DTDC');
    expect(customerShipment.json.data.shipment.trackingNo).toBe('DTDC999');
  });
});

describe('Business and social settings API', () => {
  it('shows allowlisted runtime metadata and provider status without revealing secrets', async () => {
    const cookie = await loginAsAdmin();
    const environment = await req('/api/settings/admin/system/environment', { cookie });
    expect(environment.status).toBe(200);
    expect(Object.keys(environment.json.data).sort()).toEqual([
      'ADMIN_PANEL_URL', 'DEV_PREVIEW_DRAFTS', 'NODE_ENV', 'PORT', 'UPLOAD_MAX_IMAGE_MB', 'UPLOAD_MAX_VIDEO_MB', 'USER_SITE_URL',
    ].sort());
    expect(JSON.stringify(environment.json.data)).not.toContain('CREDENTIAL_ENCRYPTION_KEY');
    expect((await req('/api/settings/admin/system/environment?secret=true', { cookie })).status).toBe(400);

    const IntegrationConfig = mongoose.model('IntegrationConfig');
    await IntegrationConfig.create({ provider: 'mail_smtp', category: 'mail', active: false, mode: 'test', publicConfig: { host: 'mail.invalid' }, secretConfig: Buffer.from('synthetic-test-secret') });
    const status = await req('/api/settings/admin/integrations/status', { cookie });
    expect(status.status).toBe(200);
    expect(status.json.data.providers).toContainEqual({ provider: 'mail_smtp', category: 'mail', configured: true, active: false, mode: 'test' });
    expect(JSON.stringify(status.json.data)).not.toContain('synthetic-test-secret');
    expect(JSON.stringify(status.json.data)).not.toContain('mail.invalid');
    expect((await req('/api/settings/admin/integrations/status?secret=true', { cookie })).status).toBe(400);
  });

  it('allows audited versioned business settings updates and rejects stale versions', async () => {
    const cookie = await loginAsAdmin();
    const current = await req('/api/settings/admin/business', { cookie });
    expect(current.status).toBe(200);
    const version = current.json.data.__v;
    const update = await req('/api/settings/admin/business', { method: 'PUT', cookie, body: { version, company: { name: 'Synthetic Settings Test', country: 'India' }, business: { paginationSize: 30 }, storeHours: 'Mon-Fri' } });
    expect(update.status).toBe(200);
    expect(update.json.data.company.name).toBe('Synthetic Settings Test');
    expect(update.json.data.business.paginationSize).toBe(30);
    const stale = await req('/api/settings/admin/business', { method: 'PUT', cookie, body: { version, company: { name: 'Stale Settings' } } });
    expect(stale.status).toBe(409);
  });

  it('lists and safely updates supported HTTPS social profiles', async () => {
    const cookie = await loginAsAdmin();
    const list = await req('/api/settings/admin/social-links', { cookie });
    expect(list.status).toBe(200);
    const existing = list.json.data.find((item) => item.name === 'instagram');
    const version = existing?.__v ?? 0;
    const unsafe = await req('/api/settings/admin/social-links/instagram', { method: 'PUT', cookie, body: { link: 'javascript:alert(1)', version } });
    expect(unsafe.status).toBe(400);
    const saved = await req('/api/settings/admin/social-links/instagram', { method: 'PUT', cookie, body: { link: 'https://example.test/blumaq', status: 'active', version } });
    expect(saved.status).toBe(200);
    expect(saved.json.data.link).toBe('https://example.test/blumaq');
  });
});

describe('Custom jewellery settings API', () => {
  it('seeds safe defaults on first read and only returns currently active promo slides', async () => {
    const response = await req('/api/custom-jewellery/settings');
    expect(response.status, JSON.stringify(response.json)).toBe(200);
    expect(response.json.data.banner).toMatchObject({
      enabled: true,
      eyebrow: 'BESPOKE JEWELLERY',
      heading: 'Customize Your Diamond Jewellery',
      highlightWord: 'Diamond',
      ctaText: 'Customize Now',
    });
    expect(response.json.data.banner.slides).toHaveLength(1);
    expect(response.json.data.options.budget.enabled).toBe(false);
    expect(response.json.data.options.advance.enabled).toBe(false);
    expect(response.json.data.guide).toMatchObject({ enabled: false, images: [] });

    const futureBanner = {
      ...response.json.data.banner,
      slides: [{ ...response.json.data.banner.slides[0], startsAt: '2099-01-01T00:00:00.000Z' }],
    };
    const cookie = await loginAsAdmin();
    const saved = await req('/api/admin/custom-jewellery/settings/banner', {
      method: 'PUT', cookie,
      body: { version: response.json.data.version, data: futureBanner },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const hidden = await req('/api/custom-jewellery/settings');
    expect(hidden.json.data.banner.enabled).toBe(false);
    expect(hidden.json.data.banner.slides).toHaveLength(0);
  });

  it('requires staff authorization and supports audited versioned section saves', async () => {
    expect((await req('/api/admin/custom-jewellery/settings')).status).toBe(401);
    const cookie = await loginAsAdmin();
    const current = await req('/api/admin/custom-jewellery/settings', { cookie });
    expect(current.status).toBe(200);
    const form = current.json.data.form;
    const updatedForm = { ...form, subtitle: 'Synthetic custom order settings fixture.' };
    const saved = await req('/api/admin/custom-jewellery/settings/form', {
      method: 'PUT', cookie,
      body: { version: current.json.data.__v, data: updatedForm },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.data.form.subtitle).toBe('Synthetic custom order settings fixture.');

    const stale = await req('/api/admin/custom-jewellery/settings/form', {
      method: 'PUT', cookie,
      body: { version: current.json.data.__v, data: updatedForm },
    });
    expect(stale.status).toBe(409);
    const audit = await mongoose.model('AuditLog').findOne({ action: 'custom_order_settings.form.update' }).lean();
    expect(audit).toBeTruthy();
  });

  it('rejects settings that disable essential customer contact, payment, or unconfigured budget rules', async () => {
    const cookie = await loginAsAdmin();
    const current = await req('/api/admin/custom-jewellery/settings', { cookie });
    const invalidForm = structuredClone(current.json.data.form);
    invalidForm.fields.find(({ key }) => key === 'customerPhone').enabled = false;
    expect((await req('/api/admin/custom-jewellery/settings/form', {
      method: 'PUT', cookie, body: { version: current.json.data.__v, data: invalidForm },
    })).status).toBe(400);

    const invalidOptions = structuredClone(current.json.data.options);
    invalidOptions.budget.enabled = true;
    expect((await req('/api/admin/custom-jewellery/settings/options', {
      method: 'PUT', cookie, body: { version: current.json.data.__v, data: invalidOptions },
    })).status).toBe(400);
  });

  it('allocates distinct references under concurrent requests', async () => {
    const { nextCustomOrderReference } = await import('../src/services/custom-order.service.js');
    const timestamp = new Date('2026-12-15T12:00:00.000Z');
    const references = await Promise.all(Array.from({ length: 20 }, () => nextCustomOrderReference(timestamp)));
    expect(new Set(references).size).toBe(20);
    expect(references).toContain('BQ-CUST-2026-0001');
  });
});
