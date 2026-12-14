#!/usr/bin/env node

/**
 * Creates or updates the initial super-admin staff account.
 * Usage: node scripts/create-super-admin.js
 * Reads MONGODB_URI, SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD from .env.
 */

const path = require('path');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const { z } = require('zod');

const seedConfig = z.object({
  mongoUri: z.string().min(1),
  dbName: z.string().trim().min(1).optional(),
  email: z.string().trim().email().max(200).transform((email) => email.toLowerCase()),
  password: z.string().min(12)
    .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be at most 72 UTF-8 bytes')
    .refine((value) => /[a-z]/.test(value), 'Password must include a lowercase letter')
    .refine((value) => /[A-Z]/.test(value), 'Password must include an uppercase letter')
    .refine((value) => /\d/.test(value), 'Password must include a number'),
}).strict();

async function createSuperAdmin(input) {
  const config = seedConfig.parse(input);
  await mongoose.connect(config.mongoUri, config.dbName ? { dbName: config.dbName } : undefined);
  const Staff = require('../src/models/Staff');

  const passwordHash = await bcrypt.hash(config.password, 12);
  const existing = await Staff.findOne({ email: config.email });

  if (existing) {
    existing.passwordHash = passwordHash;
    existing.isSuperAdmin = true;
    existing.status = 'active';
    existing.mustChangePassword = false;
    await existing.save();
    return { created: false };
  } else {
    await Staff.create({
      name: 'Super Admin',
      email: config.email,
      passwordHash,
      isSuperAdmin: true,
      status: 'active',
      mustChangePassword: false,
    });
    return { created: true };
  }
}

async function main() {
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
  try {
    const result = await createSuperAdmin({
      mongoUri: process.env.MONGODB_URI,
      dbName: process.env.MONGODB_DB_NAME || undefined,
      email: process.env.SUPER_ADMIN_EMAIL,
      password: process.env.SUPER_ADMIN_PASSWORD,
    });
    console.log(result.created ? 'Super-admin created.' : 'Super-admin updated.');
  } catch (error) {
    if (error.name === 'ZodError') {
      const issues = error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
      console.error(`Invalid super-admin configuration: ${issues}`);
    } else {
      console.error('Super-admin bootstrap failed:', error.name, error.code || 'unknown');
    }
    process.exitCode = 1;
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  }
}

if (require.main === module) main();

module.exports = { createSuperAdmin };
