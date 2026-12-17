const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const Tag = require('../models/Tag');
const Product = require('../models/Product');
const Asset = require('../models/Asset');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { activeProductFilter } = require('../services/catalogue.service');
const { NAME_COLLATION, tagSlug, ensureDefaultTags } = require('../services/tag.service');
const { success, created, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');

const IMAGE_FIELDS = ['bannerImage', 'homeImage'];
const imagePopulate = 'filename mimeType variants checksum';
const objectId = z.string().regex(/^[a-f0-9]{24}$/i);
const cleanName = (value) => value.normalize('NFC').trim().replace(/\s+/g, ' ');
const tagFields = {
  name: z.string().transform(cleanName).pipe(z.string().min(1).max(60)),
  description: z.string().trim().max(300),
  bannerImage: objectId.nullable(),
  homeImage: objectId.nullable(),
  showOnHome: z.boolean(),
  showInNav: z.boolean(),
  displayOrder: z.number().int().min(0).max(100000),
  status: z.enum(['active', 'inactive']),
};
const createBody = z.object(tagFields).partial().required({ name: true }).strict();
const updateBody = z.object({ ...tagFields, version: z.number().int().min(0) }).partial().required({ version: true }).strict();

function parse(schema, body, res) {
  const result = schema.safeParse(body);
  if (!result.success) {
    fail(res, 'Enter a tag name (up to 60 characters) and valid images and settings', 400, 'VALIDATION_ERROR');
    return null;
  }
  return result.data;
}

async function isDuplicateName(name, exceptId, session) {
  const filter = { name, archivedAt: null };
  if (exceptId) filter._id = { $ne: exceptId };
  return Tag.findOne(filter).collation(NAME_COLLATION).session(session || null).select('_id').lean();
}

async function nextSlug(name, session) {
  const base = tagSlug(name);
  for (let suffix = 1; suffix <= 100; suffix++) {
    const slug = suffix === 1 ? base : `${base}-${suffix}`;
    if (!await Tag.exists({ slug }).session(session || null)) return slug;
  }
  throw new AppError('A unique tag URL could not be generated', 409, 'SLUG_CONFLICT');
}

// Tag images are ordinary public banner uploads (POST /assets/admin/upload with X-Asset-Type: banner).
async function assertImages(values, session) {
  for (const field of IMAGE_FIELDS) {
    if (!values[field]) continue;
    const valid = await Asset.exists({ _id: values[field], assetType: 'banner', status: 'active', visibility: 'public', mimeType: /^image\// }).session(session);
    if (!valid) throw new AppError('Choose an uploaded image for the tag', 400, 'INVALID_ASSET');
  }
}

async function syncImageUsage(before, after, tagId, session) {
  for (const field of IMAGE_FIELDS) {
    const previous = before?.[field] ? String(before[field]) : null;
    const next = after?.[field] ? String(after[field]) : null;
    if (previous === next) continue;
    const usage = { model: 'Tag', docId: tagId, field };
    if (previous) await Asset.updateOne({ _id: previous }, { $pull: { usage } }, { session });
    if (next) await Asset.updateOne({ _id: next }, { $addToSet: { usage } }, { session });
  }
}

// Bridal also covers legacy products flagged isBridal, matching the shop filter.
const tagMatch = (name) => (name === 'Bridal' ? { $or: [{ tags: name }, { isBridal: true }] } : { tags: name });

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);
  // Tags sit beside categories in Product Management and use the same permissions.
  const read = [staffAuth, requirePermission('category.view')];
  const write = (permission) => [staffAuth, requirePermission(permission), csrf.session];

  // ---- Public: active tags with images and visible product counts ----
  router.get('/', async (_req, res, next) => {
    try {
      await ensureDefaultTags();
      const tags = await Tag.find({ status: 'active', archivedAt: null })
        .select('name slug description bannerImage homeImage showOnHome showInNav displayOrder')
        .populate('bannerImage', imagePopulate).populate('homeImage', imagePopulate)
        .sort({ displayOrder: 1, name: 1, _id: 1 }).lean();
      const visible = await activeProductFilter(env);
      const counts = await Promise.all(tags.map(({ name }) => Product.countDocuments({ ...visible, ...tagMatch(name) })));
      return success(res, tags.map((tag, index) => ({ ...tag, productCount: counts[index] })));
    } catch (err) { next(err); }
  });

  // ---- Admin: every non-archived tag with how many products use it ----
  router.get('/admin/list', ...read, async (_req, res, next) => {
    try {
      await ensureDefaultTags();
      const tags = await Tag.find({ archivedAt: null })
        .select('name slug description bannerImage homeImage showOnHome showInNav displayOrder status __v')
        .populate('bannerImage', imagePopulate).populate('homeImage', imagePopulate)
        .sort({ displayOrder: 1, name: 1, _id: 1 }).lean();
      const counts = await Promise.all(tags.map(({ name }) => Product.countDocuments({ archivedAt: null, ...tagMatch(name) })));
      return success(res, tags.map((tag, index) => ({ ...tag, productCount: counts[index] })));
    } catch (err) { next(err); }
  });

  router.post('/', ...write('category.create'), async (req, res, next) => {
    try {
      const data = parse(createBody, req.body, res);
      if (!data) return;
      if (await isDuplicateName(data.name)) return fail(res, 'A tag with this name already exists', 409, 'TAG_NAME_CONFLICT');
      const doc = await withAuditedMutation(req, { action: 'tag.create', entity: 'tag', diff: { fields: Object.keys(data) } }, async (session) => {
        if (await isDuplicateName(data.name, null, session)) throw new AppError('A tag with this name already exists', 409, 'TAG_NAME_CONFLICT');
        await assertImages(data, session);
        const last = await Tag.findOne({ archivedAt: null }).sort({ displayOrder: -1 }).select('displayOrder').session(session).lean();
        const values = { ...data };
        for (const field of IMAGE_FIELDS) if (values[field] === null) delete values[field];
        const [tag] = await Tag.create([{
          ...values, slug: await nextSlug(data.name, session), displayOrder: data.displayOrder ?? (last ? last.displayOrder + 1 : 0),
        }], { session });
        await syncImageUsage(null, tag, tag._id, session);
        return tag;
      });
      return created(res, doc);
    } catch (err) {
      if (err.code === 11000) return fail(res, 'A tag with this name already exists', 409, 'TAG_NAME_CONFLICT');
      next(err);
    }
  });

  // Renaming a tag renames it on every product that carries it, in the same transaction.
  router.put('/:id', ...write('category.update'), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid tag ID', 400, 'INVALID_ID');
      const parsed = parse(updateBody, req.body, res);
      if (!parsed) return;
      const { version, ...updates } = parsed;
      if (updates.name !== undefined && await isDuplicateName(updates.name, req.params.id)) return fail(res, 'A tag with this name already exists', 409, 'TAG_NAME_CONFLICT');
      const doc = await withAuditedMutation(req, { action: 'tag.update', entity: 'tag', diff: { fields: Object.keys(updates) } }, async (session) => {
        const current = await Tag.findOne({ _id: req.params.id, archivedAt: null, __v: version }).session(session).lean();
        if (!current) return null;
        await assertImages(updates, session);
        const set = { ...updates };
        const unset = {};
        for (const field of IMAGE_FIELDS) if (updates[field] === null) { delete set[field]; unset[field] = 1; }
        const updated = await Tag.findOneAndUpdate({ _id: current._id, __v: version },
          { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}), $inc: { __v: 1 } },
          { returnDocument: 'after', runValidators: true, session });
        if (!updated) return null;
        if (updates.name && updates.name !== current.name) {
          await Product.updateMany({ tags: current.name }, { $set: { 'tags.$': updates.name } }, { session });
        }
        await syncImageUsage(current, updated, updated._id, session);
        return updated;
      });
      if (!doc) {
        const exists = await Tag.exists({ _id: req.params.id, archivedAt: null });
        return fail(res, exists ? 'Tag changed; refresh and try again' : 'Tag not found', exists ? 409 : 404, exists ? 'VERSION_CONFLICT' : 'NOT_FOUND');
      }
      return success(res, doc);
    } catch (err) {
      if (err.code === 11000) return fail(res, 'A tag with this name already exists', 409, 'TAG_NAME_CONFLICT');
      next(err);
    }
  });

  // Archiving removes the tag from every product; products themselves are untouched otherwise.
  router.delete('/:id', ...write('category.delete'), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid tag ID', 400, 'INVALID_ID');
      let removedFrom = 0;
      const doc = await withAuditedMutation(req, { action: 'tag.archive', entity: 'tag', diff: { fields: ['archivedAt', 'status'] } }, async (session) => {
        const tag = await Tag.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!tag) return null;
        const result = await Product.updateMany({ tags: tag.name }, { $pull: { tags: tag.name } }, { session });
        removedFrom = result.modifiedCount;
        await syncImageUsage(tag, null, tag._id, session);
        tag.set({ archivedAt: new Date(), archivedBy: req.staff.sub, status: 'inactive', slug: `${tag.slug}-archived-${tag._id}`, name: `${tag.name} (archived ${tag._id})` });
        await tag.save({ session });
        return tag;
      });
      if (!doc) return fail(res, 'Tag not found', 404, 'NOT_FOUND');
      return success(res, { archived: true, removedFrom });
    } catch (err) { next(err); }
  });

  return router;
}

module.exports = { createRouter };
