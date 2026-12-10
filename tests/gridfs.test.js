import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

let db, assetService, Asset;

beforeAll(async () => {
  db = await import('./helpers/db.js');
  await db.setupDB();
  assetService = await import('../src/services/asset.service.js');
  const models = await import('../src/models/index.js');
  Asset = models.Asset;
}, 60000);

afterAll(async () => {
  await db.teardownDB();
});

beforeEach(async () => {
  await db.clearDB();
});

function createTestImage(width = 800, height = 600) {
  const { default: sharp } = require('sharp') ? { default: require('sharp') } : {};
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 150, b: 100 } },
  }).webp().toBuffer();
}

describe('GridFS Asset Service', () => {
  it('uploads an image and generates variants', async () => {
    const buffer = await createTestImage(1500, 1000);
    const asset = await assetService.uploadAsset({
      buffer,
      originalFilename: 'test-ring.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
      alt: 'Test ring',
      visibility: 'public',
      uploadedBy: 'test',
    });

    expect(asset).toBeTruthy();
    expect(asset.filename).toBe('test-ring.webp');
    expect(asset.mimeType).toBe('image/webp');
    expect(asset.checksum).toBeTruthy();
    expect(asset.width).toBe(1500);
    expect(asset.height).toBe(1000);

    const variantNames = asset.variants.map((v) => v.name).sort();
    expect(variantNames).toContain('original');
    expect(variantNames).toContain('s');
    expect(variantNames).toContain('m');
    expect(variantNames).toContain('l');

    const sVariant = asset.variants.find((v) => v.name === 's');
    expect(sVariant.width).toBe(560);
  });

  it('detects duplicate uploads by checksum', async () => {
    const buffer = await createTestImage(400, 400);
    const first = await assetService.uploadAsset({
      buffer,
      originalFilename: 'ring-1.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
    });
    const second = await assetService.uploadAsset({
      buffer,
      originalFilename: 'ring-1-copy.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
    });

    expect(first._id.toString()).toBe(second._id.toString());
  });

  it('retrieves an asset stream', async () => {
    const buffer = await createTestImage(300, 300);
    const asset = await assetService.uploadAsset({
      buffer,
      originalFilename: 'small.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
    });

    const { stream, contentType } = await assetService.getAssetStream(asset._id, 'original');
    expect(contentType).toMatch(/image/);

    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(Buffer.concat(chunks).length).toBeGreaterThan(0);
  });

  it('retrieves a variant stream', async () => {
    const buffer = await createTestImage(1500, 1000);
    const asset = await assetService.uploadAsset({
      buffer,
      originalFilename: 'big.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
    });

    const { stream } = await assetService.getAssetStream(asset._id, 's');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const retrieved = Buffer.concat(chunks);
    expect(retrieved.length).toBeGreaterThan(0);
    expect(retrieved.length).toBeLessThan(buffer.length);
  });

  it.each(['m', 'l'])('serves original bytes when the %s variant is missing', async (variant) => {
    const buffer = await createTestImage(700, 500);
    const asset = await assetService.uploadAsset({
      buffer,
      originalFilename: 'small-only.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
    });
    expect(asset.variants.map((entry) => entry.name).sort()).toEqual(['original', 's']);

    const result = await assetService.getAssetStream(asset._id, variant);
    const chunks = [];
    for await (const chunk of result.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(buffer);
    expect(result.contentType).toBe('image/webp');
    expect(result.size).toBe(buffer.length);
  });

  it('deletes an asset and all its GridFS files', async () => {
    const buffer = await createTestImage(800, 600);
    const asset = await assetService.uploadAsset({
      buffer,
      originalFilename: 'deleteme.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
    });

    const result = await assetService.deleteAsset(asset._id);
    expect(result.deleted).toBe(true);

    const found = await Asset.findById(asset._id);
    expect(found).toBeNull();
  });

  it('blocks deletion of in-use assets', async () => {
    const buffer = await createTestImage(300, 300);
    const asset = await assetService.uploadAsset({
      buffer,
      originalFilename: 'inuse.webp',
      mimeType: 'image/webp',
      assetType: 'product_image',
    });

    await assetService.linkUsage(asset._id, 'Product', asset._id, 'images');

    await expect(assetService.deleteAsset(asset._id)).rejects.toThrow(/in use/i);
  });

  it('rejects unsupported MIME types', async () => {
    const buffer = Buffer.from('not an image');
    await expect(
      assetService.uploadAsset({
        buffer,
        originalFilename: 'bad.exe',
        mimeType: 'application/octet-stream',
        assetType: 'other',
      })
    ).rejects.toThrow(/not allowed/i);
  });
});
