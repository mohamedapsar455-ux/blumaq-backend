// Public, read-only blog feed for the website: published posts only, newest first.
const express = require('express');
const { z } = require('zod');
const Blog = require('../models/Blog');
const { success, fail, paginated } = require('../utils/response');

const listQuery = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
});
const decodeText = (value) => String(value || '').replace(/&(amp|lt|gt|quot|#39);/g, (_, code) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[code]);
const visible = () => ({ status: 'published', archivedAt: null, publishedAt: { $lte: new Date() } });
const IMAGE = { path: 'image', select: 'checksum', match: { status: 'active', visibility: 'public' } };

function createRouter() {
  const router = express.Router();

  router.get('/', async (req, res, next) => {
    try {
      const parsed = listQuery.safeParse(req.query);
      if (!parsed.success) return fail(res, 'Invalid blog query', 400, 'VALIDATION_ERROR');
      const { page, limit } = parsed.data;
      const [rows, total] = await Promise.all([
        Blog.find(visible()).select('title slug briefDescription image publishedAt').populate(IMAGE)
          .sort({ publishedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        Blog.countDocuments(visible()),
      ]);
      res.set('Cache-Control', 'public, max-age=60');
      return paginated(res, { docs: rows, total, page, limit });
    } catch (error) { next(error); }
  });

  router.get('/:slug', async (req, res, next) => {
    try {
      const slug = String(req.params.slug).toLowerCase();
      if (!/^[a-z0-9-]{1,200}$/.test(slug)) return fail(res, 'Blog post not found', 404, 'NOT_FOUND');
      const post = await Blog.findOne({ slug, ...visible() })
        .select('title slug briefDescription description image seo.title seo.description publishedAt').populate(IMAGE).lean();
      if (!post) return fail(res, 'Blog post not found', 404, 'NOT_FOUND');
      const [newer, older] = await Promise.all([
        Blog.findOne({ ...visible(), publishedAt: { $gt: post.publishedAt, $lte: new Date() } }).sort({ publishedAt: 1 }).select('title slug').lean(),
        Blog.findOne({ ...visible(), publishedAt: { $lt: post.publishedAt } }).sort({ publishedAt: -1 }).select('title slug').lean(),
      ]);
      res.set('Cache-Control', 'public, max-age=60');
      // The article is stored escaped; the website renders it through an allow-list of safe tags.
      return success(res, {
        title: post.title, slug: post.slug, briefDescription: post.briefDescription || '', image: post.image || null,
        publishedAt: post.publishedAt, html: decodeText(post.description),
        seo: { title: post.seo?.title || post.title, description: decodeText(post.seo?.description || post.briefDescription || '') },
        newer: newer || null, older: older || null,
      });
    } catch (error) { next(error); }
  });

  return router;
}

module.exports = { createRouter };
