const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const Blog = require('../models/Blog');
const BlogCategory = require('../models/BlogCategory');
const Page = require('../models/Page');
const Asset = require('../models/Asset');
const { PAGE_TYPES } = require('../models/Page');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const objectId = z.string().refine((value) => mongoose.Types.ObjectId.isValid(value), 'Invalid ID');
const pageQuery = z.object({ q: z.string().trim().max(100).optional(), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20), status: z.enum(['draft', 'published']).optional() }).strict();
const categoryCreate = z.object({ name: z.string().trim().min(1).max(100), slug: z.string().trim().toLowerCase().regex(slugPattern).optional() }).strict();
const categoryUpdate = z.object({ name: z.string().trim().min(1).max(100), version: z.number().int().min(0) }).strict();
const blogCreate = z.object({
  title: z.string().trim().min(1).max(200), slug: z.string().trim().toLowerCase().regex(slugPattern).optional(),
  category: objectId.optional(), description: z.string().max(100_000).optional(), briefDescription: z.string().trim().max(500).optional(),
  image: objectId.optional(), seo: z.object({ title: z.string().trim().max(200).optional(), description: z.string().trim().max(500).optional(), image: objectId.optional() }).strict().optional(),
}).strict();
const blogUpdate = z.object({
  title: z.string().trim().min(1).max(200).optional(), slug: z.string().trim().toLowerCase().max(200).regex(slugPattern).optional(), category: objectId.nullable().optional(),
  description: z.string().max(100_000).optional(), briefDescription: z.string().trim().max(500).optional(),
  image: objectId.nullable().optional(), seo: z.object({ title: z.string().trim().max(200).optional(), description: z.string().trim().max(500).optional(), image: objectId.nullable().optional() }).strict().optional(),
  version: z.number().int().min(0),
}).strict();
const blogStatus = z.object({ status: z.enum(['draft', 'published']), version: z.number().int().min(0) }).strict();
const pageCreate = z.object({ type: z.enum(PAGE_TYPES), contentHtml: z.string().max(100_000).default('') }).strict();
const pageUpdate = z.object({ contentHtml: z.string().max(100_000), version: z.number().int().min(0) }).strict();
const pagePublish = z.object({ contentHtml: z.string().trim().min(1).max(100_000), version: z.number().int().min(0).nullable().optional() }).strict();
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// These content fields are rendered through HTML sinks in some storefronts.
// This conservative encoder preserves their text while preventing active markup.
function encodeText(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function makeSlug(value) {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90);
}

async function uniqueSlug(Model, base, session) {
  const stem = base || 'entry';
  for (let index = 0; index < 1000; index += 1) {
    const candidate = index ? `${stem}-${index + 1}` : stem;
    if (!await Model.exists({ slug: candidate }).session(session)) return candidate;
  }
  throw new AppError('A unique slug could not be generated', 409, 'SLUG_CONFLICT');
}

async function assertBlogCategory(id, session) {
  if (!id) return;
  const category = await BlogCategory.findOne({ _id: id, archivedAt: null }).session(session).select('_id').lean();
  if (!category) throw new AppError('Select an existing, non-archived blog category', 400, 'INVALID_CATEGORY');
}

async function validateBlogAssets(data, session) {
  const ids = [data.image, data.seo?.image].filter(Boolean).map(String);
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  if (unique.some((id) => !mongoose.Types.ObjectId.isValid(id))) throw new AppError('Invalid blog image reference', 400, 'INVALID_ASSET');
  const assets = await Asset.find({ _id: { $in: unique }, assetType: { $in: ['blog', 'seo'] }, status: 'active', visibility: 'public', mimeType: /^image\// })
    .session(session).select('_id').lean();
  if (assets.length !== unique.length) throw new AppError('Select active public blog images', 400, 'INVALID_ASSET');
}

async function syncBlogAssets(previous, next, blogId, session) {
  const refs = (doc) => ({ image: doc.image, 'seo.image': doc.seo?.image });
  const oldRefs = refs(previous || {});
  const newRefs = refs(next || {});
  for (const field of Object.keys(oldRefs)) {
    const previousId = oldRefs[field] ? String(oldRefs[field]) : '';
    const nextId = newRefs[field] ? String(newRefs[field]) : '';
    if (previousId && previousId !== nextId) await Asset.updateOne({ _id: previousId }, { $pull: { usage: { model: 'Blog', docId: blogId, field } } }, { session });
    if (nextId && previousId !== nextId) await Asset.updateOne({ _id: nextId }, { $addToSet: { usage: { model: 'Blog', docId: blogId, field } } }, { session });
  }
}

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);

  router.get('/blog-categories', staffAuth, requirePermission('blog.view'), async (req, res, next) => {
    try {
      const query = pageQuery.parse(req.query);
      const filter = {};
      if (query.q) filter.$or = [{ name: { $regex: safeRegex(query.q), $options: 'i' } }, { slug: { $regex: safeRegex(query.q), $options: 'i' } }];
      const [docs, total] = await Promise.all([
        BlogCategory.find(filter).select('name slug published archivedAt __v createdAt updatedAt').sort({ name: 1, _id: 1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
        BlogCategory.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page: query.page, limit: query.limit });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid blog category query', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.post('/blog-categories', staffAuth, requirePermission('blog.create'), csrf.session, async (req, res, next) => {
    try {
      const data = categoryCreate.parse(req.body);
      const doc = await withAuditedMutation(req, { action: 'blog_category.create', entity: 'blog_category', diff: { fields: ['name', 'slug'] } }, async (session) => {
        const slug = data.slug || await uniqueSlug(BlogCategory, makeSlug(data.name), session);
        const [createdCategory] = await BlogCategory.create([{ name: data.name, slug, published: false }], { session });
        return createdCategory;
      });
      return created(res, doc);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid blog category data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'A blog category with that name or slug already exists', 409, 'DUPLICATE_CATEGORY');
      next(error);
    }
  });

  router.put('/blog-categories/:id', staffAuth, requirePermission('blog.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid blog category ID', 400, 'INVALID_ID');
      const data = categoryUpdate.parse(req.body);
      const updated = await withAuditedMutation(req, { action: 'blog_category.update', entity: 'blog_category', entityId: req.params.id, diff: { fields: ['name'] } }, async (session) => {
        const doc = await BlogCategory.findOne({ _id: req.params.id, __v: data.version }).session(session);
        if (!doc) {
          if (!await BlogCategory.exists({ _id: req.params.id }).session(session)) throw new AppError('Blog category not found', 404, 'NOT_FOUND');
          throw new AppError('Blog category changed; reload before saving', 409, 'VERSION_CONFLICT');
        }
        if (doc.published) throw new AppError('Published blog categories are read-only until a safe publishing workflow exists', 409, 'PUBLISHED_CONTENT_READ_ONLY');
        doc.name = data.name;
        doc.__v += 1;
        await doc.save({ session });
        return doc;
      });
      return success(res, updated);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid blog category data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'A blog category with that name already exists', 409, 'DUPLICATE_CATEGORY');
      next(error);
    }
  });

  router.get('/blogs', staffAuth, requirePermission('blog.view'), async (req, res, next) => {
    try {
      const query = pageQuery.parse(req.query);
      const filter = { archivedAt: null };
      if (query.status) filter.status = query.status;
      if (query.q) filter.$or = [{ title: { $regex: safeRegex(query.q), $options: 'i' } }, { slug: { $regex: safeRegex(query.q), $options: 'i' } }, { briefDescription: { $regex: safeRegex(query.q), $options: 'i' } }];
      const [docs, total] = await Promise.all([
        Blog.find(filter).select('title slug category briefDescription image seo status publishedAt author archivedAt __v createdAt updatedAt')
          .populate('category', 'name slug').populate('image seo.image', 'filename mimeType variants').sort({ updatedAt: -1, publishedAt: -1, _id: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
        Blog.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page: query.page, limit: query.limit });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid blog query', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.get('/blogs/:id', staffAuth, requirePermission('blog.view'), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid blog ID', 400, 'INVALID_ID');
      const doc = await Blog.findOne({ _id: req.params.id, archivedAt: null })
        .select('title slug category description briefDescription image seo status publishedAt author __v createdAt updatedAt')
        .populate('category', 'name slug').populate('image seo.image', 'filename mimeType variants width height').lean();
      if (!doc) return fail(res, 'Blog not found', 404, 'NOT_FOUND');
      return success(res, doc);
    } catch (error) { next(error); }
  });

  router.post('/blogs', staffAuth, requirePermission('blog.create'), csrf.session, async (req, res, next) => {
    try {
      const data = blogCreate.parse(req.body);
      const doc = await withAuditedMutation(req, { action: 'blog.create', entity: 'blog', diff: { fields: Object.keys(data) } }, async (session) => {
        await assertBlogCategory(data.category, session);
        await validateBlogAssets(data, session);
        const slug = data.slug || await uniqueSlug(Blog, makeSlug(data.title), session);
        const values = {
          ...data, slug, author: req.staffRecord._id, status: 'draft',
          description: data.description === undefined ? undefined : encodeText(data.description),
        };
        if (data.seo) values.seo = { ...data.seo, ...(data.seo.description ? { description: encodeText(data.seo.description) } : {}) };
        const [createdBlog] = await Blog.create([values], { session });
        await syncBlogAssets(null, createdBlog, createdBlog._id, session);
        return createdBlog;
      });
      return created(res, doc);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid blog data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'A blog with that slug already exists', 409, 'DUPLICATE_SLUG');
      next(error);
    }
  });

  router.put('/blogs/:id', staffAuth, requirePermission('blog.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid blog ID', 400, 'INVALID_ID');
      const { version, ...data } = blogUpdate.parse(req.body);
      if (!Object.keys(data).length) throw new AppError('No blog fields supplied', 400, 'VALIDATION_ERROR');
      const updated = await withAuditedMutation(req, { action: 'blog.update', entity: 'blog', entityId: req.params.id, diff: { fields: Object.keys(data) } }, async (session) => {
        const current = await Blog.findOne({ _id: req.params.id, __v: version, archivedAt: null }).session(session);
        if (!current) {
          const exists = await Blog.exists({ _id: req.params.id }).session(session);
          if (!exists) throw new AppError('Blog not found', 404, 'NOT_FOUND');
          throw new AppError('Blog changed or is not editable; reload before saving', 409, 'VERSION_CONFLICT');
        }
        if (data.slug && data.slug !== current.slug && await Blog.exists({ slug: data.slug, _id: { $ne: current._id } }).session(session)) {
          throw new AppError('Another blog already uses that web address', 409, 'DUPLICATE_SLUG');
        }
        const previous = current.toObject();
        await assertBlogCategory(data.category === null ? null : data.category ?? current.category, session);
        const merged = { ...previous, ...data, seo: data.seo ? { ...previous.seo, ...data.seo } : previous.seo };
        await validateBlogAssets(merged, session);
        if (data.description !== undefined) data.description = encodeText(data.description);
        if (data.seo?.description !== undefined) data.seo.description = encodeText(data.seo.description);
        current.set(data);
        if (data.seo) current.seo = merged.seo;
        current.__v += 1;
        await current.save({ session });
        await syncBlogAssets(previous, current, current._id, session);
        return current;
      });
      return success(res, updated);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid blog data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'Another blog already uses that web address', 409, 'DUPLICATE_SLUG');
      next(error);
    }
  });

  // Show on or hide from the website. The first publish sets the publish date.
  router.put('/blogs/:id/status', staffAuth, requirePermission('blog.publish'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid blog ID', 400, 'INVALID_ID');
      const { status, version } = blogStatus.parse(req.body);
      const updated = await withAuditedMutation(req, { action: status === 'published' ? 'blog.publish' : 'blog.unpublish', entity: 'blog', entityId: req.params.id, diff: { fields: ['status'] } }, async (session) => {
        const current = await Blog.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!current) throw new AppError('Blog not found', 404, 'NOT_FOUND');
        if (current.__v !== version) throw new AppError('Blog changed; reload before saving', 409, 'VERSION_CONFLICT');
        current.status = status;
        if (status === 'published' && !current.publishedAt) current.publishedAt = new Date();
        current.__v += 1;
        await current.save({ session });
        return current;
      });
      return success(res, updated);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid blog status', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  // Delete removes the post from the admin list and the website (kept archived for the audit trail).
  router.delete('/blogs/:id', staffAuth, requirePermission('blog.delete'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid blog ID', 400, 'INVALID_ID');
      await withAuditedMutation(req, { action: 'blog.delete', entity: 'blog', entityId: req.params.id, diff: { fields: ['archivedAt'] } }, async (session) => {
        const current = await Blog.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!current) throw new AppError('Blog not found', 404, 'NOT_FOUND');
        const previous = current.toObject();
        current.archivedAt = new Date();
        current.status = 'draft';
        current.slug = `${current.slug}-deleted-${String(current._id).slice(-6)}`.slice(0, 220); // frees the address for reuse
        current.image = null;
        current.seo = { ...(previous.seo || {}), image: null };
        await current.save({ session });
        await syncBlogAssets(previous, current, current._id, session);
      });
      return success(res, { deleted: true });
    } catch (error) { next(error); }
  });

  router.get('/pages', staffAuth, requirePermission('page.view'), async (_req, res, next) => {
    try {
      const docs = await Page.find({}).select('type status approved updatedAt __v versions.savedAt versions.savedBy').sort({ type: 1 }).lean();
      return success(res, docs);
    } catch (error) { next(error); }
  });

  router.get('/pages/:type', staffAuth, requirePermission('page.view'), async (req, res, next) => {
    try {
      if (!PAGE_TYPES.includes(req.params.type)) throw new AppError('Invalid policy page type', 400, 'INVALID_PAGE_TYPE');
      const doc = await Page.findOne({ type: req.params.type }).lean();
      if (!doc) return fail(res, 'Policy page not found', 404, 'NOT_FOUND');
      return success(res, doc);
    } catch (error) { next(error); }
  });

  router.post('/pages', staffAuth, requirePermission('page.update'), csrf.session, async (req, res, next) => {
    try {
      const data = pageCreate.parse(req.body);
      const doc = await withAuditedMutation(req, { action: 'page.create_draft', entity: 'page', diff: { fields: ['type', 'contentHtml'] } }, async (session) => {
        if (await Page.exists({ type: data.type }).session(session)) throw new AppError('A page record already exists for this type; published-page revisions are not yet supported', 409, 'PAGE_EXISTS');
        const [page] = await Page.create([{ type: data.type, contentHtml: encodeText(data.contentHtml), status: 'draft', approved: false }], { session });
        return page;
      });
      return created(res, doc);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid policy page data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'A page record already exists for this type', 409, 'PAGE_EXISTS');
      next(error);
    }
  });

  router.put('/pages/:type', staffAuth, requirePermission('page.update'), csrf.session, async (req, res, next) => {
    try {
      if (!PAGE_TYPES.includes(req.params.type)) throw new AppError('Invalid policy page type', 400, 'INVALID_PAGE_TYPE');
      const data = pageUpdate.parse(req.body);
      const updated = await withAuditedMutation(req, { action: 'page.update_draft', entity: 'page', diff: { fields: ['contentHtml'] } }, async (session) => {
        const current = await Page.findOne({ type: req.params.type, __v: data.version }).session(session);
        if (!current) {
          const exists = await Page.exists({ type: req.params.type }).session(session);
          if (!exists) throw new AppError('Policy page not found', 404, 'NOT_FOUND');
          throw new AppError('Policy page changed; reload before saving', 409, 'VERSION_CONFLICT');
        }
        if (current.status !== 'draft' || current.approved) throw new AppError('Published or approved policy pages are read-only until a revision workflow exists', 409, 'PUBLISHED_CONTENT_READ_ONLY');
        current.versions.push({ contentHtml: current.contentHtml || '', savedAt: new Date(), savedBy: req.staffRecord._id });
        if (current.versions.length > 30) current.versions.splice(0, current.versions.length - 30);
        current.contentHtml = encodeText(data.contentHtml);
        current.__v += 1;
        await current.save({ session });
        return current;
      });
      return success(res, updated);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid policy page data', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  // One-step publish: saves the text (creating the page if needed) and makes it live on the website.
  router.put('/pages/:type/publish', staffAuth, requirePermission('page.publish'), csrf.session, async (req, res, next) => {
    try {
      if (!PAGE_TYPES.includes(req.params.type)) throw new AppError('Invalid policy page type', 400, 'INVALID_PAGE_TYPE');
      const data = pagePublish.parse(req.body);
      const published = await withAuditedMutation(req, { action: 'page.publish', entity: 'page', diff: { fields: ['contentHtml', 'status'] } }, async (session) => {
        let current = await Page.findOne({ type: req.params.type }).session(session);
        if (current && data.version != null && current.__v !== data.version) throw new AppError('Policy page changed; reload before publishing', 409, 'VERSION_CONFLICT');
        if (!current) current = new Page({ type: req.params.type, versions: [] });
        else {
          current.versions.push({ contentHtml: current.contentHtml || '', savedAt: new Date(), savedBy: req.staffRecord._id });
          if (current.versions.length > 30) current.versions.splice(0, current.versions.length - 30);
          current.__v += 1;
        }
        current.contentHtml = encodeText(data.contentHtml);
        current.status = 'published';
        current.approved = true;
        current.publishedAt = new Date();
        await current.save({ session });
        return current;
      });
      return success(res, published);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Write the policy text before publishing (up to 100,000 characters)', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  return router;
}

const decodeText = (value) => String(value || '').replace(/&(amp|lt|gt|quot|#39);/g, (_, code) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[code]);

// Policy pages the website shows (the CSR policy was removed from the site).
const WEBSITE_PAGE_TYPES = ['terms-condition', 'privacy-policy', 'shipping-and-return'];

// Public, read-only: the published text of one policy page for the website.
function createPublicPagesRouter() {
  const router = express.Router();
  router.get('/:type', async (req, res, next) => {
    try {
      if (!WEBSITE_PAGE_TYPES.includes(req.params.type)) return fail(res, 'Policy page not found', 404, 'NOT_FOUND');
      const doc = await Page.findOne({ type: req.params.type, status: 'published' }).select('type contentHtml publishedAt updatedAt').lean();
      if (!doc) return fail(res, 'Policy page not published', 404, 'NOT_FOUND');
      res.set('Cache-Control', 'public, max-age=60');
      return success(res, { type: doc.type, content: decodeText(doc.contentHtml), updatedAt: doc.publishedAt || doc.updatedAt });
    } catch (error) { next(error); }
  });
  return router;
}

module.exports = { createRouter, createPublicPagesRouter, makeSlug, encodeText };
