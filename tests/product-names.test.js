import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import db from './helpers/db.js';
const require = createRequire(import.meta.url);

let applyProductNames; let loadProductNames; let Product; let tmp; let file;

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  ({ applyProductNames, loadProductNames } = require('../src/services/product-names.service.js'));
  Product = mongoose.model('Product');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'product-names-'));
  file = path.join(tmp, 'names.json');
  fs.writeFileSync(file, JSON.stringify([
    { sku: 'T-1', oldName: 'Traditional Ring', name: 'Open Star Diamond Ring' },
    { sku: 'T-2', oldName: 'Traditional Ring', name: 'Twin Tulip Diamond Ring' },
    { sku: 'T-3', oldName: 'Traditional Ring', name: 'Never Used' },
  ]));
}, 180_000);

afterAll(async () => { await db.teardownDB(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('descriptive product names', () => {
  it('ships a unique name for every listed product', () => {
    const rows = loadProductNames();
    expect(rows.length).toBe(118);
    expect(new Set(rows.map((row) => row.name)).size).toBe(rows.length);
    expect(new Set(rows.map((row) => row.sku)).size).toBe(rows.length);
    for (const row of rows) expect(row.name).not.toMatch(/Traditional/);
  });

  it('renames generic products once and keeps names staff changed', async () => {
    const category = new mongoose.Types.ObjectId();
    const asset = new mongoose.Types.ObjectId();
    const base = { category, pricePaise: 1 };
    await Product.create({ ...base, sku: 'T-1', slug: 't-1', name: 'Traditional Ring', images: [{ asset, alt: 'Traditional Ring T-1' }, { asset, alt: 'Close-up' }] });
    await Product.create({ ...base, sku: 'T-2', slug: 't-2', name: 'My Own Name' });

    const first = await applyProductNames({ file });
    expect(first).toMatchObject({ renamed: 1, keptStaffName: 1, missing: 1 });
    const one = await Product.findOne({ sku: 'T-1' }).lean();
    expect(one.name).toBe('Open Star Diamond Ring');
    expect(one.slug).toBe('t-1');
    expect(one.images.map((image) => image.alt)).toEqual(['Open Star Diamond Ring T-1', 'Close-up']);
    expect((await Product.findOne({ sku: 'T-2' }).lean()).name).toBe('My Own Name');

    // Staff rename it afterwards back to something generic: the next start leaves it alone.
    await Product.updateOne({ sku: 'T-1' }, { name: 'Traditional Ring' });
    const second = await applyProductNames({ file });
    expect(second).toMatchObject({ renamed: 0, alreadyDone: 2 });
    expect((await Product.findOne({ sku: 'T-1' }).lean()).name).toBe('Traditional Ring');
  });
});
