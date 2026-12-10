const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const fs = require('node:fs/promises');
const path = require('node:path');

let replSet;
let fixtureDirectory;
let fixtureRoot;

async function setupDB() {
  if (process.env.BQ_MONGO_FIXTURE_ROOT) {
    fixtureRoot = await fs.realpath(process.env.BQ_MONGO_FIXTURE_ROOT);
    fixtureDirectory = await fs.mkdtemp(path.join(fixtureRoot, 'blumaq-mongo-'));
  }
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ launchTimeout: 120000, dbPath: fixtureDirectory }],
  });
  const uri = replSet.getUri();
  const parsed = new URL(uri);
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname) || parsed.username || parsed.password) {
    throw new Error('Backend tests may connect only to the generated local MongoDB memory replica set');
  }
  await mongoose.connect(uri);
  return uri;
}

async function teardownDB() {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
  if (fixtureDirectory && path.dirname(fixtureDirectory) === fixtureRoot) {
    await fs.rm(fixtureDirectory, { recursive: true, force: true });
  }
}

async function clearDB() {
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
}

module.exports = { setupDB, teardownDB, clearDB };
