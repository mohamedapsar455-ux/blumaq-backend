#!/usr/bin/env node
/**
 * Dev server: starts an in-memory MongoDB replica set, runs the full
 * static migration, then starts the Express API on PORT (default 5000).
 *
 * Usage:  node scripts/dev-server.js
 *
 * This provides a fully functional API with all 123 products, 8 categories,
 * 264 assets in GridFS, rates, settings, banners, etc. — identical to Atlas.
 */
require('dotenv').config();
process.env.DEV_PREVIEW_DRAFTS = 'true';

const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { loadEnv } = require('../src/config/environment');
const { createApp } = require('../src/app');
const { logger } = require('../src/utils/logger');
const { runMigration } = require('./migrate-static');

async function start() {
  const env = loadEnv();
  const port = env.PORT || 5000;

  logger.info('Starting in-memory MongoDB replica set…');
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();

  await mongoose.connect(uri, { dbName: 'blumaq_dev' });
  logger.info('In-memory MongoDB connected');

  logger.info('Running static data migration…');
  const report = await runMigration({ connection: mongoose.connection });
  logger.info(
    `Migration complete: ${report.products?.created ?? '?'} products, ${report.categories?.created ?? '?'} categories, ${report.assets?.uploaded ?? '?'} assets`,
  );

  const app = createApp(env);
  const onListen = () => {
    logger.info(`Blumaq Diamonds API (dev) listening on port ${port} [memory-server]`);
  };
  if (env.LOCAL_ADMIN_AUTH_BYPASS === 'true') app.listen(port, '127.0.0.1', onListen);
  else app.listen(port, onListen);

  process.on('SIGINT', async () => {
    await mongoose.disconnect();
    await replSet.stop();
    process.exit(0);
  });
}

start().catch((err) => {
  logger.fatal({ err }, 'Failed to start dev server');
  process.exit(1);
});
