require('dotenv').config();

const mongoose = require('mongoose');
const Asset = require('../src/models/Asset');
const { loadEnv } = require('../src/config/environment');
const { connectDB, disconnectDB } = require('../src/config/database');
const { migrateAssetToCloudinary } = require('../src/services/asset.service');

async function run() {
  if (!process.argv.includes('--execute')) {
    process.stdout.write('Dry run only. Add --execute to upload assets and switch their MongoDB records.\n');
    process.exitCode = 2;
    return;
  }

  const env = loadEnv();
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new Error('CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET must be configured.');
  }
  await connectDB(env.MONGODB_URI, env.MONGODB_DB_NAME);

  const filter = { storageProvider: { $ne: 'cloudinary' }, visibility: { $ne: 'private' } };
  const total = await Asset.countDocuments(filter);
  let migrated = 0;
  let failed = 0;
  let files = 0;
  process.stdout.write(`Migrating ${total} public assets to Cloudinary.\n`);

  try {
    const cursor = Asset.find(filter).sort({ _id: 1 }).lean().cursor();
    for await (const asset of cursor) {
      try {
        const result = await migrateAssetToCloudinary(asset);
        if (result.migrated) { migrated += 1; files += result.files; }
        process.stdout.write(`Asset ${asset._id}: ${result.migrated ? 'migrated' : result.reason || 'already moved'}\n`);
      } catch (error) {
        failed += 1;
        process.stderr.write(`Asset ${asset._id}: failed (${error.code || error.name || 'ERROR'})\n`);
      }
    }
    process.stdout.write(`Complete: ${migrated} assets migrated, ${files} files uploaded, ${failed} failed.\n`);
    if (failed) process.exitCode = 1;
  } finally {
    await disconnectDB();
  }
}

run().catch(async (error) => {
  const safeMessage = String(error.message || '').replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@/gi, 'mongodb://[redacted]@').slice(0, 500);
  process.stderr.write(`Migration stopped: ${error.code || error.name || 'ERROR'}${safeMessage ? ` — ${safeMessage}` : ''}\n`);
  await disconnectDB().catch(() => {});
  process.exitCode = 1;
});
