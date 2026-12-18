import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { createRequire } from 'node:module';
import db from './helpers/db.js';
const require = createRequire(import.meta.url);

let app;
beforeAll(async () => {
  await db.setupDB();
  require('../src/models/index.js');
  app = express();
  app.use('/api/blogs', require('../src/routes/blogs.js').createRouter());
  app.use(require('../src/middleware/errorHandler.js').errorHandler);
  const Blog = mongoose.model('Blog');
  const day = (n) => new Date(Date.UTC(2026, 0, n));
  await Blog.create([
    { title: 'Oldest', slug: 'oldest', status: 'published', publishedAt: day(1), description: '&lt;p&gt;One&lt;/p&gt;' },
    { title: 'Middle', slug: 'middle', status: 'published', publishedAt: day(2), briefDescription: 'Short', description: '&lt;h2&gt;Care&lt;/h2&gt;&lt;p&gt;Clean &amp;amp; store&lt;/p&gt;', seo: { title: 'SEO middle', description: 'Meta &amp; more' } },
    { title: 'Newest', slug: 'newest', status: 'published', publishedAt: day(3) },
    { title: 'Draft', slug: 'draft', status: 'draft', publishedAt: day(4) },
    { title: 'Archived', slug: 'archived', status: 'published', publishedAt: day(4), archivedAt: day(5) },
    { title: 'Scheduled', slug: 'scheduled', status: 'published', publishedAt: new Date(Date.now() + 86_400_000) },
  ]);
}, 120_000);
afterAll(async () => { await db.teardownDB(); });

describe('public blog feed', () => {
  it('lists published posts newest first, with paging', async () => {
    const all = await request(app).get('/api/blogs').expect(200);
    expect(all.body.data.map(({ slug }) => slug)).toEqual(['newest', 'middle', 'oldest']);
    expect(all.body.data[0]).not.toHaveProperty('description');
    const second = await request(app).get('/api/blogs?limit=2&page=2').expect(200);
    expect(second.body.data.map(({ slug }) => slug)).toEqual(['oldest']);
    expect(second.body.pagination).toMatchObject({ total: 3, page: 2 });
  });

  it('serves one post with its article, SEO text and neighbours', async () => {
    const { body } = await request(app).get('/api/blogs/middle').expect(200);
    expect(body.data).toMatchObject({ title: 'Middle', html: '<h2>Care</h2><p>Clean &amp; store</p>', seo: { title: 'SEO middle', description: 'Meta & more' } });
    expect(body.data.newer.slug).toBe('newest');
    expect(body.data.older.slug).toBe('oldest');
  });

  it('hides drafts, archived and scheduled posts', async () => {
    for (const slug of ['draft', 'archived', 'scheduled', 'no-such-post', 'Bad Slug!']) {
      expect((await request(app).get(`/api/blogs/${encodeURIComponent(slug)}`)).status).toBe(404);
    }
  });
});
