#!/usr/bin/env node

/**
 * Import products from blumaq-store data.js into MongoDB.
 *
 * Usage:
 *   node scripts/import-products.js                 # upsert all products
 *   node scripts/import-products.js --dry-run       # print summary only
 *   node scripts/import-products.js --reset          # delete all imported products first
 *   node scripts/import-products.js --with-images    # also upload images to GridFS
 *
 * Requires MONGODB_URI in .env or environment.
 */

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const mongoose = require('mongoose');

const MONGO_URI = process.env.MONGODB_URI;
const MONGO_DB = process.env.MONGODB_DB_NAME;
if (!MONGO_URI) { console.error('MONGODB_URI is required'); process.exit(1); }

const DRY_RUN = process.argv.includes('--dry-run');
const RESET = process.argv.includes('--reset');
const WITH_IMAGES = process.argv.includes('--with-images');

const STORE_DIR = path.resolve(__dirname, '..', '..', 'blumaq-store');
const USER_SITE_ASSETS = path.resolve(__dirname, '..', '..', 'User-site', 'public', 'assets', 'p');

const CAT_SLUG_MAP = {
  rings: 'rings',
  earrings: 'earrings',
  jhumkas: 'jhumkas',
  necklaces: 'necklaces',
  pendants: 'pendants',
  bangles: 'bangles',
  bracelets: 'bracelets',
  nosepins: 'nosepins',
};

const CAT_DISPLAY = [
  { slug: 'rings', name: 'Rings', order: 0 },
  { slug: 'earrings', name: 'Earrings', order: 1 },
  { slug: 'jhumkas', name: 'Jhumkas', order: 2 },
  { slug: 'necklaces', name: 'Necklaces', order: 3 },
  { slug: 'pendants', name: 'Pendants', order: 4 },
  { slug: 'bangles', name: 'Bangles', order: 5 },
  { slug: 'bracelets', name: 'Bracelets', order: 6 },
  { slug: 'nosepins', name: 'Nose Pins', order: 7 },
];

function parseDataJs() {
  const content = fs.readFileSync(path.join(STORE_DIR, 'assets', 'js', 'data.js'), 'utf8');

  const catMatch = content.match(/BQ\.CATS\s*=\s*(\[[\s\S]*?\]);/);
  const prodMatch = content.match(/BQ\.PRODUCTS\s*=\s*(\[[\s\S]*?\]);/);
  if (!catMatch || !prodMatch) throw new Error('Could not parse data.js — expected BQ.CATS and BQ.PRODUCTS');

  const cats = JSON.parse(catMatch[1]);
  const products = JSON.parse(prodMatch[1]);
  return { cats, products };
}

function metalColour(metalLabel) {
  const lower = (metalLabel || '').toLowerCase();
  if (lower.includes('rose')) return 'rose';
  if (lower.includes('white')) return 'white';
  return 'yellow';
}

function goldKarat(metalLabel) {
  const match = (metalLabel || '').match(/(\d+)K/i);
  return match ? parseInt(match[1], 10) : 18;
}

function parseTags(tag, isBridal) {
  const tags = [];
  if (tag && ['Bestseller', 'New', 'Bridal', 'Signature', 'Gift', 'For Him'].includes(tag)) {
    tags.push(tag);
  }
  if (isBridal && !tags.includes('Bridal')) tags.push('Bridal');
  return tags;
}

function productSlug(code) {
  return code.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

async function main() {
  console.log(`Connecting to MongoDB...`);
  await mongoose.connect(MONGO_URI, MONGO_DB ? { dbName: MONGO_DB } : undefined);
  console.log(`Connected to ${mongoose.connection.name}.`);

  const Category = require('../src/models/Category');
  const Product = require('../src/models/Product');
  const Asset = require('../src/models/Asset');

  const { cats, products } = parseDataJs();
  console.log(`Parsed ${products.length} products in ${cats.length} categories from data.js\n`);

  if (RESET && !DRY_RUN) {
    console.log('--reset: Deleting all products with sourceRef=blumaq-store-import...');
    const deleted = await Product.deleteMany({ sourceRef: 'blumaq-store-import' });
    console.log(`  Deleted ${deleted.deletedCount} products.\n`);
  }

  // Ensure categories exist
  const categoryMap = new Map();
  for (const catDef of CAT_DISPLAY) {
    let cat = await Category.findOne({ slug: catDef.slug });
    if (!cat) {
      if (DRY_RUN) {
        console.log(`  [DRY RUN] Would create category: ${catDef.name} (${catDef.slug})`);
        categoryMap.set(catDef.slug, { _id: new mongoose.Types.ObjectId(), slug: catDef.slug, name: catDef.name });
        continue;
      }
      cat = await Category.create({
        name: catDef.name,
        slug: catDef.slug,
        status: 'active',
        showOnHome: true,
        displayOrder: catDef.order,
        sourceRef: 'blumaq-store-import',
      });
      console.log(`  Created category: ${catDef.name} (${catDef.slug})`);
    } else {
      console.log(`  Category exists: ${cat.name} (${cat.slug})`);
    }
    categoryMap.set(catDef.slug, cat);
  }
  console.log('');

  // Upload images to GridFS if requested
  const assetMap = new Map(); // imageCode -> Asset doc
  if (WITH_IMAGES && !DRY_RUN) {
    const assetService = require('../src/services/asset.service');
    console.log('Uploading images to GridFS...');

    const allImageCodes = new Set();
    for (const p of products) {
      for (const im of p.im) allImageCodes.add(im);
    }

    for (const code of allImageCodes) {
      const largePath = path.join(USER_SITE_ASSETS, `${code}-l.webp`);
      if (!fs.existsSync(largePath)) {
        console.log(`  SKIP: ${code}-l.webp not found`);
        continue;
      }

      const existing = await Asset.findOne({ originalPath: `p/${code}-l.webp`, status: 'active' });
      if (existing) {
        assetMap.set(code, existing);
        continue;
      }

      const buffer = fs.readFileSync(largePath);
      try {
        const asset = await assetService.uploadAsset({
          buffer,
          originalFilename: `${code}-l.webp`,
          mimeType: 'image/webp',
          assetType: 'product_image',
          alt: code,
          visibility: 'public',
          uploadedBy: 'import',
        });
        asset.originalPath = `p/${code}-l.webp`;
        await asset.save();
        assetMap.set(code, asset);
        process.stdout.write('.');
      } catch (err) {
        console.log(`  ERROR uploading ${code}: ${err.message}`);
      }
    }
    console.log(`\n  Uploaded/found ${assetMap.size} images.\n`);
  }

  // Import products
  const stats = { total: 0, created: 0, updated: 0, skipped: 0, errors: 0, byCat: {} };

  for (const p of products) {
    const catSlug = CAT_SLUG_MAP[p.cat] || p.cat;
    const cat = categoryMap.get(catSlug);
    if (!cat) {
      console.log(`  SKIP ${p.c}: unknown category "${p.cat}"`);
      stats.skipped++;
      continue;
    }

    stats.total++;
    if (!stats.byCat[catSlug]) stats.byCat[catSlug] = { found: 0, created: 0, updated: 0 };
    stats.byCat[catSlug].found++;

    const sku = p.c.toUpperCase();
    const slug = productSlug(p.c);
    const tags = parseTags(p.t, p.br);
    const colour = metalColour(p.m);
    const karat = goldKarat(p.m);

    const images = [];
    let thumbnailId = null;
    for (let i = 0; i < p.im.length; i++) {
      const asset = assetMap.get(p.im[i]);
      if (asset) {
        images.push({ asset: asset._id, order: i, alt: p.n });
        if (i === 0) thumbnailId = asset._id;
      }
    }

    const productData = {
      sku,
      slug,
      name: p.n,
      descriptionHtml: `<p>${p.d}</p>`,
      shortDescription: p.d,
      category: cat._id,
      tags,
      isBridal: Boolean(p.br),
      metalLabel: p.m,
      metalColour: colour,
      goldKarat: karat,
      pricePaise: p.p * 100,
      pricingMode: 'override',
      priceOverridePaise: p.p * 100,
      status: 'published',
      isActive: true,
      verification: 'verified',
      priceVerification: 'verified',
      publishedAt: new Date(),
      sourceRef: 'blumaq-store-import',
      legacyId: p.c,
    };

    if (images.length) productData.images = images;
    if (thumbnailId) productData.thumbnail = thumbnailId;

    if (DRY_RUN) {
      console.log(`  [DRY RUN] ${sku} "${p.n}" → ${catSlug} ₹${(p.p).toLocaleString('en-IN')}`);
      stats.byCat[catSlug].created++;
      continue;
    }

    try {
      const existing = await Product.findOne({ $or: [{ sku }, { legacyId: p.c }] });
      if (existing) {
        await Product.updateOne({ _id: existing._id }, { $set: productData });
        stats.updated++;
        stats.byCat[catSlug].updated++;
      } else {
        await Product.create(productData);
        stats.created++;
        stats.byCat[catSlug].created++;
      }
    } catch (err) {
      console.error(`  ERROR ${sku}: ${err.message}`);
      stats.errors++;
    }
  }

  // Print report
  console.log('\n╔══════════════════════════════════════════╗');
  console.log('║        IMPORT REPORT                     ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║  Products in HTML:  ${String(stats.total).padStart(4)}                  ║`);
  console.log(`║  Created:           ${String(stats.created).padStart(4)}                  ║`);
  console.log(`║  Updated:           ${String(stats.updated).padStart(4)}                  ║`);
  console.log(`║  Skipped:           ${String(stats.skipped).padStart(4)}                  ║`);
  console.log(`║  Errors:            ${String(stats.errors).padStart(4)}                  ║`);
  console.log('╠══════════════════════════════════════════╣');
  console.log('║  By category:                            ║');
  for (const [slug, s] of Object.entries(stats.byCat).sort((a, b) => a[0].localeCompare(b[0]))) {
    const line = `  ${slug.padEnd(14)} found:${String(s.found).padStart(3)}  new:${String(s.created).padStart(3)}  upd:${String(s.updated).padStart(3)}`;
    console.log(`║${line.padEnd(42)}║`);
  }
  console.log('╚══════════════════════════════════════════╝');

  if (DRY_RUN) {
    console.log('\n[DRY RUN] No changes made.');
  }

  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
