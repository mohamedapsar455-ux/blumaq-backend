#!/usr/bin/env node

/**
 * Creates or updates the initial super-admin staff account.
 * Usage: node scripts/create-super-admin.js
 * Reads MONGODB_URI, MONGODB_DB_NAME, SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD from .env.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const mongoose = require('mongoose');
const bcrypt = require('bcrypt');

const MONGO_URI = process.env.MONGODB_URI;
const MONGO_DB = process.env.MONGODB_DB_NAME;
const EMAIL = process.env.SUPER_ADMIN_EMAIL;
const PASSWORD = process.env.SUPER_ADMIN_PASSWORD;

if (!MONGO_URI) { console.error('MONGODB_URI is required in .env'); process.exit(1); }
if (!EMAIL) { console.error('SUPER_ADMIN_EMAIL is required in .env'); process.exit(1); }
if (!PASSWORD) { console.error('SUPER_ADMIN_PASSWORD is required in .env'); process.exit(1); }

async function main() {
  await mongoose.connect(MONGO_URI, MONGO_DB ? { dbName: MONGO_DB } : undefined);
  console.log(`Connected to MongoDB database: ${mongoose.connection.name}`);
  const Staff = require('../src/models/Staff');

  const passwordHash = await bcrypt.hash(PASSWORD, 12);
  const existing = await Staff.findOne({ email: EMAIL.toLowerCase().trim() });

  if (existing) {
    existing.passwordHash = passwordHash;
    existing.isSuperAdmin = true;
    existing.status = 'active';
    existing.mustChangePassword = false;
    await existing.save();
    console.log(`Super-admin updated: ${EMAIL}`);
  } else {
    await Staff.create({
      name: 'Super Admin',
      email: EMAIL.toLowerCase().trim(),
      passwordHash,
      isSuperAdmin: true,
      status: 'active',
      mustChangePassword: false,
    });
    console.log(`Super-admin created: ${EMAIL}`);
  }

  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
