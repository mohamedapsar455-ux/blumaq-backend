#!/usr/bin/env node
/**
 * Import the photoshoot catalogue ("New Photoshoot Excell Updated.xlsx") into MongoDB.
 *
 * Product data comes from scripts/data/photoshoot-products.json, built from the spreadsheet
 * (one row per product code). Images are downloaded from the product's page on the old
 * Hostinger site and stored as assets, exactly like an admin upload.
 *
 * Products are formula-priced: the price is calculated from the weights below and the current
 * gold / diamond rates in Admin → Rates (wastage 15%, making ₹1,500/g, GST 3%).
 *
 * Usage:
 *   node scripts/import-photoshoot.js --dry-run     # check everything, write nothing
 *   node scripts/import-photoshoot.js               # create/update products as drafts
 *   node scripts/import-photoshoot.js --publish     # create/update and publish (verified)
 *
 * Re-running is safe: products are matched by SKU (the product code) and images by checksum.
 * Requires MONGODB_URI (and optionally MONGODB_DB_NAME) in .env or the environment.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
const mongoose = require('mongoose');

const DRY_RUN = process.argv.includes('--dry-run');
const PUBLISH = process.argv.includes('--publish');
const SOURCE_REF = 'photoshoot-xlsx';
const DATA = require('./data/photoshoot-products.json');
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

async function download(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (catalogue import)' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 3) throw new Error(`${url}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) { console.error('MONGODB_URI is required'); process.exit(1); }
  await mongoose.connect(uri, process.env.MONGODB_DB_NAME ? { dbName: process.env.MONGODB_DB_NAME } : undefined);
  console.log(`Connected to database "${mongoose.connection.name}"${DRY_RUN ? ' (dry run)' : ''}`);

  const Category = require('../src/models/Category');
  const Product = require('../src/models/Product');
  const Asset = require('../src/models/Asset');
  const { uploadAsset } = require('../src/services/asset.service');
  const { formulaPricePaise } = require('../src/services/product-pricing.service');

  const categories = new Map();
  for (const slug of new Set(DATA.map((row) => row.category))) {
    const category = await Category.findOne({ slug, archivedAt: null }).select('_id name status').lean();
    if (!category) throw new Error(`Category "${slug}" does not exist; create it in Admin first`);
    if (category.status !== 'active') console.warn(`  ! Category "${category.name}" is not active`);
    categories.set(slug, category._id);
  }

  const stats = { created: 0, updated: 0, images: 0, noImages: [], priceFallback: [], errors: [] };
  for (const row of DATA) {
    try {
      const net = Number(row.grossWeightG) - Number(row.diamondWeightCt) / 5;
      const netWeightG = Number(net.toFixed(6)).toString();
      const values = {
        sku: row.code, slug: row.code.toLowerCase(), name: row.name,
        category: categories.get(row.category),
        metalLabel: `${row.goldKarat}K Gold`, metalColour: 'yellow', metalPurity: row.metalPurity,
        goldKarat: row.goldKarat, purityOptions: [{ karat: row.goldKarat, enabled: true }],
        grossWeightG: row.grossWeightG, netWeightG, goldWeightG: netWeightG,
        diamondWeightCt: row.diamondWeightCt, diamondPcs: row.diamondPcs, diamondRatePerCt: String(row.diamondRatePerCt),
        clarity: row.clarity, color: row.color,
        wastagePercent: 15, makingChargePerG: '1500', taxPercent: row.taxPercent,
        pricingMode: 'computed', sourceRef: SOURCE_REF, legacyId: row.code, isActive: true, archivedAt: null,
      };

      // Formula price from the current admin rates; the spreadsheet total is only a fallback when no rate is set.
      try {
        values.pricePaise = await formulaPricePaise(values);
      } catch {
        values.pricePaise = row.sheetTotalPaise;
        stats.priceFallback.push(row.code);
      }
      values.priceComputedAt = new Date();

      if (!row.images.length) stats.noImages.push(row.code);
      const images = [];
      if (!DRY_RUN) {
        for (const [index, url] of row.images.entries()) {
          const extension = url.split('.').pop().toLowerCase();
          const asset = await uploadAsset({
            buffer: await download(url), originalFilename: `${row.code}-${index + 1}.${extension}`,
            mimeType: MIME[extension] || 'image/png', assetType: 'product_image',
            alt: `${row.name} ${row.code}`, visibility: 'public', uploadedBy: 'import',
          });
          images.push({ asset: asset._id, order: index, alt: `${row.name} ${row.code}` });
          stats.images += 1;
        }
      }

      if (PUBLISH) Object.assign(values, { status: 'published', verification: 'verified', priceVerification: 'verified' });

      if (DRY_RUN) {
        console.log(`  ${row.code}  ${row.name.padEnd(22)} ${row.category.padEnd(9)} ${row.goldKarat}K  ${row.images.length} img  ₹${(values.pricePaise / 100).toLocaleString('en-IN')}`);
        continue;
      }

      const existing = await Product.findOne({ sku: row.code });
      if (images.length) { values.images = images; values.thumbnail = images[0].asset; }
      let product;
      if (existing) {
        existing.set(values);
        if (PUBLISH && !existing.publishedAt) existing.publishedAt = new Date();
        product = await existing.save();
        stats.updated += 1;
      } else {
        product = await Product.create({
          status: 'draft', verification: 'pending', priceVerification: 'pending',
          ...values, ...(PUBLISH ? { publishedAt: new Date() } : {}),
        });
        stats.created += 1;
      }
      for (const image of images) await Asset.updateOne({ _id: image.asset }, { $addToSet: { usage: { model: 'Product', docId: product._id, field: 'images' } } });
      if (product.thumbnail) await Asset.updateOne({ _id: product.thumbnail }, { $addToSet: { usage: { model: 'Product', docId: product._id, field: 'thumbnail' } } });
      process.stdout.write(`  ${row.code} ${existing ? 'updated' : 'created'} (${images.length} images)\n`);
    } catch (error) {
      stats.errors.push(`${row.code}: ${error.message}`);
      console.error(`  ✗ ${row.code}: ${error.message}`);
    }
  }

  console.log(`\nRows: ${DATA.length}  created: ${stats.created}  updated: ${stats.updated}  images stored: ${stats.images}`);
  if (stats.noImages.length) console.log(`No image on the old site: ${stats.noImages.join(', ')}`);
  if (stats.priceFallback.length) console.log(`No current gold/diamond rate, used spreadsheet total: ${stats.priceFallback.join(', ')}`);
  if (stats.errors.length) { console.log(`Errors (${stats.errors.length}):\n  ${stats.errors.join('\n  ')}`); process.exitCode = 1; }
  if (DRY_RUN) console.log('Dry run: nothing was written.');
  await mongoose.disconnect();
}

main().catch((error) => { console.error(error); process.exit(1); });
