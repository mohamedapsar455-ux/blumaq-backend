#!/usr/bin/env node

/**
 * Read-only diagnostic: prints product/category visibility stats.
 *
 * Usage:
 *   node scripts/check-catalogue.js
 *
 * Requires MONGODB_URI in .env or environment.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const mongoose = require('mongoose');

const MONGO_URI = process.env.MONGODB_URI;
if (!MONGO_URI) { console.error('MONGODB_URI is required'); process.exit(1); }

async function main() {
  await mongoose.connect(MONGO_URI, { dbName: process.env.MONGODB_DB_NAME || undefined });
  console.log('Connected to', mongoose.connection.name, '\n');

  const Product = require('../src/models/Product');
  const Category = require('../src/models/Category');

  const totalProducts = await Product.countDocuments();
  const byStatus = await Product.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);

  console.log(`Total products: ${totalProducts}`);
  console.log('By status:');
  for (const { _id, count } of byStatus.sort((a, b) => a._id.localeCompare(b._id))) {
    console.log(`  ${_id || '(empty)'}: ${count}`);
  }

  const publicFilter = {
    status: 'published',
    isActive: true,
    archivedAt: null,
    verification: 'verified',
    priceVerification: 'verified',
    pricePaise: { $gt: 0 },
  };

  const publicCount = await Product.countDocuments(publicFilter);
  console.log(`\nPublicly visible: ${publicCount}`);

  const categories = await Category.find({ archivedAt: null }).select('name slug status').lean();
  console.log(`\nCategories (${categories.length}):`);

  for (const cat of categories) {
    const visible = await Product.countDocuments({ ...publicFilter, category: cat._id });
    const total = await Product.countDocuments({ category: cat._id, archivedAt: null });
    const flag = cat.status !== 'active' ? ' [INACTIVE]' : '';
    console.log(`  ${cat.slug.padEnd(14)} ${String(visible).padStart(3)} visible / ${String(total).padStart(3)} total${flag}`);
  }

  const missingImages = await Product.countDocuments({
    ...publicFilter,
    $or: [{ images: { $size: 0 } }, { images: { $exists: false } }],
  });
  const missingThumb = await Product.countDocuments({
    ...publicFilter,
    $or: [{ thumbnail: null }, { thumbnail: { $exists: false } }],
  });
  console.log(`\nPublished products missing images: ${missingImages}`);
  console.log(`Published products missing thumbnail: ${missingThumb}`);

  const failingFields = await Product.aggregate([
    { $match: { archivedAt: null, status: 'published', isActive: true } },
    { $project: {
      sku: 1,
      issues: { $concatArrays: [
        { $cond: [{ $ne: ['$verification', 'verified'] }, ['verification!=verified'], []] },
        { $cond: [{ $ne: ['$priceVerification', 'verified'] }, ['priceVerification!=verified'], []] },
        { $cond: [{ $or: [{ $eq: ['$pricePaise', 0] }, { $eq: ['$pricePaise', null] }] }, ['pricePaise=0'], []] },
      ] },
    } },
    { $match: { 'issues.0': { $exists: true } } },
    { $limit: 20 },
  ]);
  if (failingFields.length) {
    console.log('\nPublished but not publicly visible (first 20):');
    for (const { sku, issues } of failingFields) {
      console.log(`  ${sku}: ${issues.join(', ')}`);
    }
  }

  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
