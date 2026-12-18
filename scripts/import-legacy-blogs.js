#!/usr/bin/env node
/**
 * Import the blog posts from the previous Blumaq website (data/legacy-blogs) into MongoDB.
 * The server also runs this automatically after it connects to the database, so this script is only
 * needed to check or repeat the import by hand.
 *
 * Usage:
 *   node scripts/import-legacy-blogs.js --dry-run   # report what would be imported
 *   node scripts/import-legacy-blogs.js             # import posts not imported yet
 *
 * Requires MONGODB_URI in .env or environment.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
const { connectDB } = require('../src/config/database');
const mongoose = require('mongoose');
const { importLegacyBlogs } = require('../src/services/legacy-blogs.service');

(async () => {
  if (!process.env.MONGODB_URI) { console.error('MONGODB_URI is required'); process.exit(1); }
  await connectDB(process.env.MONGODB_URI, process.env.MONGODB_DB_NAME);
  const result = await importLegacyBlogs({ dryRun: process.argv.includes('--dry-run') });
  console.log(JSON.stringify(result, null, 2));
  await mongoose.disconnect();
  process.exit(result.failed.length ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
