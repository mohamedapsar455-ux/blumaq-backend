const express = require('express');
const { publicProductFilter, applyPublicCategoryStats } = require('../services/catalogue.service');
const mongoose = require('mongoose');
const { z } = require('zod');
const Category = require('../models/Category');
const Product = require('../models/Product');
const Asset = require('../models/Asset');
const { validate } = require('../middleware/validate');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const assetService = require('../services/asset.service');
const { success, created, paginated, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');

const NAME_COLLATION = { locale: 'en', strength: 2 };
const PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function categorySlug(name) {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

async function isDuplicateName(name, exceptId, session) {
  const filter = { name };
  if (exceptId) filter._id = { $ne: exceptId };
  return Category.findOne(filter).collation(NAME_COLLATION).session(session || null).select('_id').lean();
}

async function nextSlug(name, session) {
  const base = categorySlug(name) || 'category';
  for (let suffix = 1; suffix <= 100; suffix++) {
    const slug = suffix === 1 ? base : `${base}-${suffix}`;
    const exists = await Category.exists({ slug }).session(session || null);
    if (!exists) return slug;
  }
  throw new AppError('A unique category URL could not be generated', 409, 'SLUG_CONFLICT');
}

function safeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanName(value) {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ');
}

function parseImageName(req) {
  const encoded = req.get('x-category-name');
  if (!encoded || encoded.length > 400) throw new AppError('Category name is required', 400, 'VALIDATION_ERROR');
  let name;
  try { name = cleanName(decodeURIComponent(encoded)); }
  catch { throw new AppError('Category name is invalid', 400, 'VALIDATION_ERROR'); }
  if (!name || name.length > 100) throw new AppError('Category name must be 1 to 100 characters', 400, 'VALIDATION_ERROR');
  return name;
}

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);
  const visibleProducts = publicProductFilter(env);
  const read = [staffAuth, requirePermission('category.view')];
  const write = (permission) => [staffAuth, requirePermission(permission), csrf.session];
  const imageBody = express.raw({ type: 'application/octet-stream', limit: MAX_IMAGE_BYTES });

  async function findEligibleImage(assetId, session) {
    if (!mongoose.Types.ObjectId.isValid(assetId)) throw new AppError('Invalid category image', 400, 'INVALID_ASSET');
    const asset = await Asset.findOne({
      _id: assetId,
      assetType: 'category_image',
      status: 'active',
      visibility: 'public',
      mimeType: { $in: ['image/jpeg', 'image/png', 'image/webp'] },
    }).session(session);
    if (!asset || !asset.width || asset.width !== asset.height || asset.width * asset.height > 40_000_000) {
      throw new AppError('Category image is missing or not an eligible square public image', 400, 'INVALID_ASSET');
    }
    return asset;
  }

  async function attachImage(asset, categoryId, session) {
    await Asset.updateOne({ _id: asset._id }, {
      $addToSet: { usage: { model: 'Category', docId: categoryId, field: 'thumbImage' } },
    }, { session });
  }

  async function replaceImageUsage(previousId, nextId, categoryId, session) {
    if (previousId && String(previousId) !== String(nextId)) {
      await Asset.updateOne({ _id: previousId }, {
        $pull: { usage: { model: 'Category', docId: categoryId, field: 'thumbImage' } },
      }, { session });
    }
    if (nextId && String(previousId) !== String(nextId)) await attachImage({ _id: nextId }, categoryId, session);
  }

  async function createCategory(req, name, preparedImage) {
    if (await isDuplicateName(name)) throw new AppError('A category with this name already exists', 409, 'CATEGORY_NAME_CONFLICT');
    let lastError;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await withAuditedMutation(req, {
          action: 'category.create', entity: 'category', diff: { fields: ['name', 'slug', ...(preparedImage ? ['thumbImage'] : [])] },
        }, async (session) => {
          if (await isDuplicateName(name, null, session)) throw new AppError('A category with this name already exists', 409, 'CATEGORY_NAME_CONFLICT');
          const slug = await nextSlug(name, session);
          const image = preparedImage?.asset || null;
          const previous = await Category.findOne({ archivedAt: null }).sort({ displayOrder: -1, _id: -1 }).select('displayOrder').session(session).lean();
          const [doc] = await Category.create([{
            name,
            slug,
            ...(image ? { thumbImage: image._id } : {}),
            displayOrder: previous ? previous.displayOrder + 1 : 0,
          }], { session });
          if (image) {
            if (preparedImage.created) await Asset.create([{ ...image.toObject?.() || image, _id: image._id }], { session });
            await attachImage(image, doc._id, session);
          }
          return doc;
        });
      } catch (error) {
        lastError = error;
        if (error.code === 11000 && (error.keyPattern?.slug || error.message?.includes('slug'))) continue;
        if (error.code === 11000 && error.keyPattern?.name) throw new AppError('A category with this name already exists', 409, 'CATEGORY_NAME_CONFLICT');
        throw error;
      }
    }
    throw new AppError('A unique category URL could not be generated', 409, 'SLUG_CONFLICT', { cause: lastError });
  }

  // ---- Public: list categories ----
  router.get('/', async (_req, res, next) => {
    try {
      const docs = await Category.find({ status: 'active', archivedAt: null })
        .select('name slug thumbImage bannerImage homeImage lifestyleImage reelVideo homeTileSize displayOrder showOnHome stats featuredProducts')
        .populate({ path: 'featuredProducts', match: visibleProducts, select: 'name slug thumbnail',
          populate: { path: 'thumbnail', select: 'filename checksum' } })
        .populate('thumbImage', 'filename mimeType variants checksum')
        .populate('bannerImage', 'filename mimeType variants checksum')
        .populate('homeImage', 'filename mimeType variants checksum')
        .populate('lifestyleImage', 'filename mimeType variants checksum')
        .sort({ displayOrder: 1, name: 1, _id: 1 })
        .lean();
      // Header hover panels show featured products. When Admin has not picked any for a category,
      // show its newest visible products (with an image) so the panel is never empty.
      await Promise.all(docs.map(async (doc) => {
        doc.featuredProducts = (doc.featuredProducts || []).filter(Boolean);
        if (doc.featuredProducts.length) return;
        doc.featuredProducts = await Product.find({ ...visibleProducts, category: doc._id, thumbnail: { $ne: null } })
          .select('name slug thumbnail').populate('thumbnail', 'filename checksum')
          .sort({ createdAt: -1, _id: -1 }).limit(4).lean();
      }));
      await applyPublicCategoryStats(docs, env);
      return success(res, docs);
    } catch (err) { next(err); }
  });

  // ---- Public: single category with paginated products ----
  router.get('/:slug', async (req, res, next) => {
    try {
      const category = await Category.findOne({ slug: req.params.slug, status: 'active', archivedAt: null })
        .select('-featuredProducts')
        .populate('bannerImage', 'filename mimeType variants checksum')
        .populate('lifestyleImage', 'filename mimeType variants checksum')
        .lean();
      if (!category) return fail(res, 'Category not found', 404, 'NOT_FOUND');
      const page = Math.max(1, parseInt(req.query.page) || 1);
      const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, parseInt(req.query.limit) || PAGE_LIMIT));
      const pFilter = { ...visibleProducts, category: category._id };
      const [products, total] = await Promise.all([
        Product.find(pFilter).select('sku slug name pricePaise compareAtPaise metalLabel tags isBridal thumbnail')
          .populate('thumbnail', 'filename mimeType variants checksum').sort({ createdAt: -1, _id: 1 })
          .skip((page - 1) * limit).limit(limit).lean(),
        Product.countDocuments(pFilter),
      ]);
      await applyPublicCategoryStats([category], env);
      return success(res, { category, products: { docs: products, total, page, limit, pages: Math.ceil(total / limit) } });
    } catch (err) { next(err); }
  });

  // ---- Admin: bounded category list and safe edit projection ----
  const listQuery = z.object({
    q: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(PAGE_LIMIT),
  }).strict();
  router.get('/admin/list', ...read, async (req, res, next) => {
    try {
      const { q = '', page, limit } = listQuery.parse(req.query);
      const filter = { archivedAt: null };
      if (q) filter.$or = [{ name: { $regex: safeRegex(q), $options: 'i' } }, { slug: { $regex: safeRegex(q), $options: 'i' } }];
      const [docs, total] = await Promise.all([
        Category.find(filter).select('name slug thumbImage homeImage bannerImage lifestyleImage showOnHome displayOrder status __v')
          .populate('thumbImage', 'filename mimeType variants').sort({ displayOrder: 1, name: 1, _id: 1 })
          .skip((page - 1) * limit).limit(limit).lean(),
        Category.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page, limit });
    } catch (err) {
      if (err instanceof z.ZodError) return fail(res, 'Invalid category list query', 400, 'VALIDATION_ERROR');
      next(err);
    }
  });

  router.get('/admin/:id', ...read, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid category ID', 400, 'INVALID_ID');
      const doc = await Category.findOne({ _id: req.params.id, archivedAt: null })
        .select('name slug thumbImage homeImage bannerImage lifestyleImage showOnHome displayOrder status __v')
        .populate('thumbImage', 'filename mimeType variants width height').lean();
      if (!doc) return fail(res, 'Category not found', 404, 'NOT_FOUND');
      return success(res, doc);
    } catch (err) { next(err); }
  });

  const createSchema = z.object({
    body: z.object({ name: z.string().transform(cleanName).pipe(z.string().min(1).max(100)), thumbImage: z.string() }).strict(),
    query: z.object({}).strict(), params: z.object({}).strict(),
  }).strict();
  router.post('/', ...write('category.create'), validate(createSchema), async (req, res, next) => {
    try {
      const { name, thumbImage } = req.validated.body;
      const prepared = { asset: await findEligibleImage(thumbImage), created: false, fileIds: [] };
      const doc = await createCategory(req, name, prepared);
      return created(res, doc);
    } catch (err) { next(err); }
  });

  router.post('/admin/create-with-logo', ...write('category.create'), imageBody, async (req, res, next) => {
    let prepared;
    try {
      const name = parseImageName(req);
      if (!Buffer.isBuffer(req.body)) throw new AppError('A category image is required', 400, 'VALIDATION_ERROR');
      if (await isDuplicateName(name)) throw new AppError('A category with this name already exists', 409, 'CATEGORY_NAME_CONFLICT');
      prepared = await assetService.prepareCategoryImage(req.body, { maxBytes: MAX_IMAGE_BYTES });
      const doc = await createCategory(req, name, prepared);
      return created(res, doc);
    } catch (err) {
      await assetService.discardPreparedCategoryImage(prepared);
      next(err);
    }
  });

  // ---- Admin: safe category update with optimistic concurrency ----
  const updateSchema = z.object({
    body: z.object({
      name: z.string().transform(cleanName).pipe(z.string().min(1).max(100)).optional(),
      status: z.enum(['active', 'inactive']).optional(),
      homeImage: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
      bannerImage: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
      lifestyleImage: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
      showOnHome: z.boolean().optional(),
      displayOrder: z.number().int().min(0).max(100000).optional(),
      version: z.number().int().min(0),
    }).strict().refine((body) => Object.keys(body).length > 1, 'At least one category field is required'),
    query: z.object({}).strict(), params: z.object({ id: z.string() }).strict(),
  }).strict();
  router.put('/:id', ...write('category.update'), validate(updateSchema), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid category ID', 400, 'INVALID_ID');
      const { version, ...updates } = req.validated.body;
      const { name, showOnHome } = updates;
      const fields = Object.keys(updates);
      const imageFields = fields.filter(field => ['homeImage', 'bannerImage', 'lifestyleImage'].includes(field));
      const action = showOnHome !== undefined && fields.length === 1 ? 'category.home_visibility.update' : 'category.update';
      if (name !== undefined && await isDuplicateName(name, req.params.id)) return fail(res, 'A category with this name already exists', 409, 'CATEGORY_NAME_CONFLICT');
      const doc = await withAuditedMutation(req, { action, entity: 'category', diff: { fields } }, async session => {
        const match = { _id: req.params.id, archivedAt: null, __v: version };
        const prior = imageFields.length ? await Category.findOne(match).session(session).lean() : null;
        for (const field of imageFields) {
          const valid = await Asset.exists({
            _id: updates[field], assetType: 'banner', status: 'active', visibility: 'public', mimeType: /^image\//,
          }).session(session);
          if (!valid) throw new AppError('Invalid category image', 400, 'INVALID_ASSET');
        }
        const updated = await Category.findOneAndUpdate(match, { $set: updates, $inc: { __v: 1 } },
          { returnDocument: 'after', runValidators: true, session });
        if (updated) for (const field of imageFields) {
          const usage = { model: 'Category', docId: updated._id, field };
          if (prior?.[field]) await Asset.updateOne({ _id: prior[field] }, { $pull: { usage } }, { session });
          await Asset.updateOne({ _id: updates[field] }, { $addToSet: { usage } }, { session });
        }
        return updated;
      });
      if (!doc) {
        const exists = await Category.exists({ _id: req.params.id, archivedAt: null });
        return fail(res, exists ? 'Category changed; refresh and try again' : 'Category not found', exists ? 409 : 404, exists ? 'VERSION_CONFLICT' : 'NOT_FOUND');
      }
      return success(res, doc);
    } catch (err) { next(err); }
  });

  router.put('/:id/edit-with-logo', ...write('category.update'), imageBody, async (req, res, next) => {
    let prepared;
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid category ID', 400, 'INVALID_ID');
      if (!Buffer.isBuffer(req.body)) throw new AppError('A category image is required', 400, 'VALIDATION_ERROR');
      const name = parseImageName(req);
      const versionHeader = req.get('x-category-version');
      if (!versionHeader || !/^\d+$/.test(versionHeader)) throw new AppError('Category version is required', 400, 'VALIDATION_ERROR');
      const version = Number(versionHeader);
      if (!Number.isSafeInteger(version)) throw new AppError('Category version is invalid', 400, 'VALIDATION_ERROR');
      if (await isDuplicateName(name, req.params.id)) return fail(res, 'A category with this name already exists', 409, 'CATEGORY_NAME_CONFLICT');
      prepared = await assetService.prepareCategoryImage(req.body, { maxBytes: MAX_IMAGE_BYTES });
      const doc = await withAuditedMutation(req, {
        action: 'category.update', entity: 'category', diff: { fields: ['name', 'thumbImage'] },
      }, async (session) => {
        if (await isDuplicateName(name, req.params.id, session)) throw new AppError('A category with this name already exists', 409, 'CATEGORY_NAME_CONFLICT');
        const category = await Category.findOne({ _id: req.params.id, archivedAt: null, __v: version }).session(session);
        if (!category) return null;
        const image = prepared.asset;
        if (prepared.created) await Asset.create([{ ...image, _id: image._id }], { session });
        await replaceImageUsage(category.thumbImage, image._id, category._id, session);
        category.name = name;
        category.thumbImage = image._id;
        category.__v += 1;
        await category.save({ session });
        return category;
      });
      if (!doc) {
        const exists = await Category.exists({ _id: req.params.id, archivedAt: null });
        return fail(res, exists ? 'Category changed; refresh and try again' : 'Category not found', exists ? 409 : 404, exists ? 'VERSION_CONFLICT' : 'NOT_FOUND');
      }
      return success(res, doc);
    } catch (err) {
      await assetService.discardPreparedCategoryImage(prepared);
      next(err);
    }
  });

  // ---- Admin: soft archive, blocked while any non-archived product references it ----
  router.delete('/:id', ...write('category.delete'), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid category ID', 400, 'INVALID_ID');
      let dependencyCount = 0;
      const doc = await withAuditedMutation(req, {
        action: 'category.archive', entity: 'category', diff: { fields: ['archivedAt', 'status'] },
      }, async (session) => {
        const category = await Category.findOne({ _id: req.params.id, archivedAt: null }).select('+relationshipVersion').session(session);
        if (!category) return null;
        dependencyCount = await Product.countDocuments({ category: category._id, archivedAt: null }).session(session);
        if (dependencyCount) return null;
        category.archivedAt = new Date();
        category.archivedBy = req.staff.sub;
        category.status = 'inactive';
        category.relationshipVersion += 1;
        await category.save({ session });
        return category;
      });
      if (!doc && dependencyCount) return fail(res, `Cannot archive this category while ${dependencyCount} non-archived product(s) reference it. Reassign or archive those products first.`, 409, 'CATEGORY_IN_USE');
      if (!doc) return fail(res, 'Category not found', 404, 'NOT_FOUND');
      return success(res, { archived: true, slug: doc.slug });
    } catch (err) { next(err); }
  });

  return router;
}

module.exports = { createRouter, categorySlug, safeRegex, MAX_IMAGE_BYTES, PAGE_LIMIT, MAX_PAGE_LIMIT };
