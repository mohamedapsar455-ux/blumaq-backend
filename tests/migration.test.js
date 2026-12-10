import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';

let db, report;

beforeAll(async () => {
  db = await import('./helpers/db.js');
  await db.setupDB();
  const { runMigration } = await import('../scripts/migrate-static.js');
  report = await runMigration({ log: () => {} });
}, 300000);

afterAll(async () => {
  await db.teardownDB();
});

function model(name) {
  return mongoose.model(name);
}

describe('Static data migration', () => {
  it('creates 8 categories', async () => {
    const count = await model('Category').countDocuments();
    expect(count).toBe(8);
    expect(report.categories.created).toBe(8);
  });

  it('creates 123 products', async () => {
    const count = await model('Product').countDocuments();
    expect(count).toBe(123);
    expect(report.products.created).toBe(123);
  });

  it('marks all products as draft with pending verification', async () => {
    const drafts = await model('Product').countDocuments({ status: 'draft' });
    expect(drafts).toBe(123);
    const pending = await model('Product').countDocuments({ priceVerification: 'pending' });
    expect(pending).toBe(122);
  });

  it('marks 22NP3276 price as verified', async () => {
    const p = await model('Product').findOne({ sku: '22NP3276' });
    expect(p).toBeTruthy();
    expect(p.priceVerification).toBe('verified');
    expect(p.status).toBe('draft');
    expect(p.pricePaise).toBe(45832 * 100);
  });

  it('stores prices in integer paise', async () => {
    const p = await model('Product').findOne({ sku: 'BD-R01' });
    expect(p.pricePaise).toBe(45224 * 100);
    expect(p.priceOverridePaise).toBe(45224 * 100);
  });

  it('preserves product-image relationships', async () => {
    const p = await model('Product').findOne({ sku: 'BD-R01' });
    expect(p.images).toHaveLength(2);
    expect(p.images[0].order).toBe(0);
    expect(p.images[1].order).toBe(1);
    expect(p.thumbnail).toBeTruthy();

    const asset = await model('Asset').findById(p.images[0].asset);
    expect(asset).toBeTruthy();
    expect(asset.assetType).toBe('product_image');
    expect(asset.variants.length).toBeGreaterThan(0);
  });

  it('uploads product image assets with variants', async () => {
    const count = await model('Asset').countDocuments({ assetType: 'product_image', status: 'active' });
    expect(count).toBeGreaterThanOrEqual(190);
  });

  it('imports brand/lifestyle images', async () => {
    const count = await model('Asset').countDocuments({ assetType: 'lifestyle' });
    expect(count).toBeGreaterThanOrEqual(21);
  });

  it('imports video reels', async () => {
    const videos = await model('Asset').countDocuments({ assetType: 'video' });
    const thumbs = await model('Asset').countDocuments({ assetType: 'video_thumbnail' });
    expect(videos).toBe(6);
    expect(thumbs).toBe(6);
  });

  it('imports logos', async () => {
    expect(await model('Asset').findOne({ assetType: 'logo_header' })).toBeTruthy();
    expect(await model('Asset').findOne({ assetType: 'logo_footer' })).toBeTruthy();
    expect(await model('Asset').findOne({ assetType: 'favicon' })).toBeTruthy();
  });

  it('marks unreferenced assets as unmapped (21 unique from 22 files — dosham/guide are byte-identical)', async () => {
    const unmapped = await model('Asset').countDocuments({ status: 'unmapped' });
    expect(unmapped).toBe(21);
  });

  it('creates migration map entries for idempotency', async () => {
    const MM = model('MigrationMap');
    const assetEntries = await MM.countDocuments({ source: 'static', sourceKey: /^asset:/ });
    expect(assetEntries).toBeGreaterThanOrEqual(250);

    expect(await MM.countDocuments({ source: 'static', sourceKey: /^cat:/ })).toBe(8);
    expect(await MM.countDocuments({ source: 'static', sourceKey: /^prod:/ })).toBe(123);
  });

  it('creates 4 metal rates', async () => {
    const count = await model('MetalRate').countDocuments();
    expect(count).toBe(4);
    expect(report.metalRates.created).toBe(4);

    const gold22 = await model('MetalRate').findOne({ metal: 'gold', karat: 22 });
    expect(gold22).toBeTruthy();
    expect(parseFloat(gold22.ratePerG.toString())).toBe(12540);
  });

  it('creates business settings with logo refs', async () => {
    const bs = await model('BusinessSettings').findOne({ key: 'business' });
    expect(bs).toBeTruthy();
    expect(bs.company.name).toBe('Blumaq Diamonds');
    expect(bs.branding.headerLogo).toBeTruthy();
    expect(bs.branding.footerLogo).toBeTruthy();
  });

  it('creates homepage sections', async () => {
    const reels = await model('HomepageSection').findOne({ key: 'reels' });
    expect(reels).toBeTruthy();
    expect(reels.videos).toHaveLength(6);

    const bento = await model('HomepageSection').findOne({ key: 'bento' });
    expect(bento).toBeTruthy();
  });

  it('creates hero banners', async () => {
    const count = await model('Banner').countDocuments({ type: 'hero' });
    expect(count).toBe(3);
  });

  it('creates announcement', async () => {
    const ann = await model('Announcement').findOne({});
    expect(ann).toBeTruthy();
    expect(ann.status).toBe('active');
  });

  it('assigns categories to products correctly', async () => {
    const ring = await model('Product').findOne({ sku: 'BD-R01' }).populate('category');
    expect(ring.category.slug).toBe('rings');

    const nosepin = await model('Product').findOne({ sku: 'BD-NP01' }).populate('category');
    expect(nosepin.category.slug).toBe('nosepins');
  });

  it('sets correct metal metadata on products', async () => {
    const roseGold = await model('Product').findOne({ sku: 'BD-R22' });
    expect(roseGold.metalColour).toBe('rose');
    expect(roseGold.goldKarat).toBe(18);
    expect(roseGold.metalLabel).toBe('18K Rose Gold');

    const gold22 = await model('Product').findOne({ sku: '22NP3276' });
    expect(gold22.goldKarat).toBe(22);
    expect(gold22.metalColour).toBe('yellow');
  });

  it('links category asset references', async () => {
    const rings = await model('Category').findOne({ slug: 'rings' });
    expect(rings.bannerImage).toBeTruthy();
    expect(rings.thumbImage).toBeTruthy();
    expect(rings.lifestyleImage).toBeTruthy();
    expect(rings.homeTileSize).toBe('big');

    const earrings = await model('Category').findOne({ slug: 'earrings' });
    expect(earrings.homeTileSize).toBe('tall');
  });

  it('is idempotent — re-run creates no duplicates', async () => {
    const { runMigration } = await import('../scripts/migrate-static.js');
    const r2 = await runMigration({ log: () => {} });

    expect(r2.categories.created).toBe(0);
    expect(r2.categories.skipped).toBe(8);
    expect(r2.products.created).toBe(0);
    expect(r2.products.skipped).toBe(123);
    expect(r2.metalRates.created).toBe(0);
    expect(r2.metalRates.skipped).toBe(4);

    const count = await model('Product').countDocuments();
    expect(count).toBe(123);
  }, 120000);

  it('reports zero asset errors', () => {
    expect(report.assets.errors).toHaveLength(0);
  });
});
