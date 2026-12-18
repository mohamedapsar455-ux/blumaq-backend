import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import db from './helpers/db.js';
const require = createRequire(import.meta.url);

const DATA = path.resolve(__dirname, '..', 'data', 'legacy-blogs');
let importLegacyBlogs; let loadLegacyBlogs; let tmp;

beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  ({ importLegacyBlogs, loadLegacyBlogs } = require('../src/services/legacy-blogs.service.js'));
  // Two real posts in a scratch folder keep the test quick.
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-blogs-'));
  fs.mkdirSync(path.join(tmp, 'images'));
  const posts = loadLegacyBlogs().slice(0, 3);
  for (const post of posts) fs.copyFileSync(path.join(DATA, 'images', post.image), path.join(tmp, 'images', post.image));
  fs.writeFileSync(path.join(tmp, 'blogs.json'), JSON.stringify(posts));
}, 180_000);

afterAll(async () => { await db.teardownDB(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('previous website blog posts', () => {
  it('ships 39 complete posts, each with its picture', () => {
    const posts = loadLegacyBlogs();
    expect(posts).toHaveLength(39);
    expect(new Set(posts.map(({ slug }) => slug)).size).toBe(39);
    for (const post of posts) {
      expect(post.title && post.descriptionHtml && post.briefDescription).toBeTruthy();
      expect(post.briefDescription.length).toBeLessThanOrEqual(500);
      expect(fs.existsSync(path.join(DATA, 'images', post.image))).toBe(true);
      expect(Number.isNaN(Date.parse(post.publishedAt))).toBe(false);
      expect(post.descriptionHtml).not.toMatch(/hostingersite|<script|shop-detail|contact-us|natural-diamond-jewellery-shop/);
    }
  });

  it('imports once, keeps staff-made blogs, and never brings back a deleted post', async () => {
    const Blog = mongoose.model('Blog');
    const [first, second, third] = JSON.parse(fs.readFileSync(path.join(tmp, 'blogs.json'), 'utf8'));
    const own = await Blog.create({ title: 'Staff version', slug: third.slug, status: 'draft' });

    expect(await importLegacyBlogs({ dataDir: tmp, dryRun: true })).toMatchObject({ imported: 2, existingSlug: 1 });
    expect(await Blog.countDocuments()).toBe(1);

    const run = await importLegacyBlogs({ dataDir: tmp });
    expect(run).toMatchObject({ total: 3, imported: 2, existingSlug: 1, failed: [] });
    const saved = await Blog.findOne({ slug: first.slug }).populate('image').lean();
    expect(saved).toMatchObject({ title: first.title, status: 'published', briefDescription: first.briefDescription });
    expect(saved.publishedAt.toISOString()).toBe(new Date(first.publishedAt).toISOString());
    expect(saved.description).toContain('&lt;h2&gt;');
    expect(saved.image).toMatchObject({ assetType: 'blog', status: 'active', visibility: 'public' });
    expect(saved.image.usage.map(({ field }) => field).sort()).toEqual(['image', 'seo.image']);
    expect((await Blog.findById(own._id).lean()).title).toBe('Staff version');

    await Blog.deleteOne({ slug: second.slug });
    expect(await importLegacyBlogs({ dataDir: tmp })).toMatchObject({ imported: 0, alreadyDone: 3 });
    expect(await Blog.exists({ slug: second.slug })).toBeNull();
  }, 120_000);
});
