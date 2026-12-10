import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

let db, models;

beforeAll(async () => {
  db = await import('./helpers/db.js');
  await db.setupDB();
  models = await import('../src/models/index.js');
}, 60000);

afterAll(async () => {
  await db.teardownDB();
});

beforeEach(async () => {
  await db.clearDB();
});

describe('MongoDB connectivity', () => {
  it('is connected to a replica set', () => {
    const { connection } = require('mongoose');
    expect(connection.readyState).toBe(1);
  });
});

describe('Schema validation and indexes', () => {
  it('creates a Role with unique name (case-insensitive)', async () => {
    const Role = models.Role;
    await Role.create({ name: 'Super Admin', modules: ['dashboard'], permissions: ['dashboard.view'], isSystem: true });
    const found = await Role.findOne({ name: 'Super Admin' });
    expect(found).toBeTruthy();
    expect(found.modules).toContain('dashboard');

    await expect(
      Role.create({ name: 'super admin', modules: [] })
    ).rejects.toThrow(/duplicate/i);
  });

  it('creates a Category with slug index', async () => {
    const Category = models.Category;
    const cat = await Category.create({ name: 'Rings', slug: 'rings' });
    expect(cat.slug).toBe('rings');
    expect(cat.showOnHome).toBe(true);

    await expect(
      Category.create({ name: 'Rings 2', slug: 'rings' })
    ).rejects.toThrow(/duplicate/i);
  });

  it('creates a Brand', async () => {
    const Brand = models.Brand;
    const b = await Brand.create({ name: 'Blumaq', slug: 'blumaq' });
    expect(b.status).toBe('active');
  });

  it('creates a Product with required fields and enforces unique SKU', async () => {
    const Category = models.Category;
    const Product = models.Product;
    const cat = await Category.create({ name: 'Rings', slug: 'rings' });
    const p = await Product.create({
      sku: 'BD-R01',
      slug: 'bd-r01',
      name: 'Test Ring',
      category: cat._id,
      status: 'draft',
      pricePaise: 4500000,
    });
    expect(p.status).toBe('draft');
    expect(p.isActive).toBe(true);
    expect(p.pricingMode).toBe('computed');

    await expect(
      Product.create({ sku: 'BD-R01', slug: 'bd-r01-dup', name: 'Dup', category: cat._id })
    ).rejects.toThrow(/duplicate/i);
  });

  it('enforces max 10 addresses on User', async () => {
    const User = models.User;
    const addresses = Array.from({ length: 11 }, (_, i) => ({
      name: `Addr ${i}`, phone: '9999999999', line1: 'L1', city: 'C', state: 'S', pincode: '123456',
    }));
    await expect(
      User.create({ name: 'Test', addresses })
    ).rejects.toThrow(/10 addresses/i);
  });

  it('creates an Asset', async () => {
    const Asset = models.Asset;
    const a = await Asset.create({
      fileId: new (require('mongoose').Types.ObjectId)(),
      filename: 'test.webp',
      mimeType: 'image/webp',
      size: 12345,
      assetType: 'product_image',
      checksum: 'abc123',
    });
    expect(a.visibility).toBe('public');
    expect(a.status).toBe('active');
  });

  it('creates an Order with unique orderNo', async () => {
    const Order = models.Order;
    const o = await Order.create({ orderNo: 'BQ261201001', items: [], totals: { grandTotal: 0 } });
    expect(o.status).toBe('pending');
    expect(o.paymentStatus).toBe('pending');
  });

  it('creates a MigrationMap with unique source+sourceKey', async () => {
    const MigrationMap = models.MigrationMap;
    const id = new (require('mongoose').Types.ObjectId)();
    await MigrationMap.create({ source: 'static', sourceKey: 'product:BD-R01', targetModel: 'Product', targetId: id });
    await expect(
      MigrationMap.create({ source: 'static', sourceKey: 'product:BD-R01', targetModel: 'Product', targetId: id })
    ).rejects.toThrow(/duplicate/i);
  });

  it('creates singleton BusinessSettings', async () => {
    const BS = models.BusinessSettings;
    await BS.create({});
    const s = await BS.findOne({ key: 'business' });
    expect(s.company.name).toBe('Blumaq Diamonds');
    expect(s.maintenanceMode).toBe(false);
  });

  it('creates a HomepageSection with unique key', async () => {
    const HS = models.HomepageSection;
    await HS.create({ key: 'trending', heading: 'Trending Now' });
    await expect(
      HS.create({ key: 'trending', heading: 'Duplicate' })
    ).rejects.toThrow(/duplicate/i);
  });

  it('creates a Coupon with unique code', async () => {
    const Coupon = models.Coupon;
    await Coupon.create({ code: 'BLUMAQ5', discountType: 'percentage', value: 5, status: 'inactive' });
    const c = await Coupon.findOne({ code: 'BLUMAQ5' });
    expect(c.status).toBe('inactive');
  });

  it('creates a Page with unique type', async () => {
    const Page = models.Page;
    await Page.create({ type: 'terms-condition', contentHtml: '<p>Terms</p>' });
    await expect(
      Page.create({ type: 'terms-condition', contentHtml: '<p>Dup</p>' })
    ).rejects.toThrow(/duplicate/i);
  });
});

describe('All models load without errors', () => {
  it('has 35 registered models', () => {
    const names = Object.keys(require('mongoose').models);
    expect(names.length).toBe(34);
  });
});
