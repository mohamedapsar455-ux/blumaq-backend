const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const MetalRate = require('../models/MetalRate');
const DiamondRate = require('../models/DiamondRate');
const { validate } = require('../middleware/validate');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');
const { repriceFormulaProducts } = require('../services/product-pricing.service');
const { logger } = require('../utils/logger');

// Formula-priced products follow the admin gold and diamond rates; re-price them whenever a rate changes.
async function repriceAfterRateChange() {
  try { return await repriceFormulaProducts(); } catch (error) {
    logger?.error?.({ err: error.message }, 'Re-pricing after a rate change failed');
    return null;
  }
}

const serializeRate = (doc, field) => ({ ...doc, [field]: doc[field]?.toString() });

const decimalString = z.string().trim().max(40).regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,12})?$/, 'Must be a positive decimal amount')
  .refine((value) => Number(value) > 0, 'Must be greater than zero');
const effectiveDate = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const listSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);
  const read = [staffAuth, requirePermission('pricing.view')];
  const write = [staffAuth, requirePermission('pricing.update'), csrf.session];

  router.get('/metals', ...read, validate(z.object({ body: z.any().optional(), query: listSchema, params: z.object({}).strict() }).strict()), async (req, res, next) => {
    try {
      const { page, limit } = req.validated.query;
      const [docs, total] = await Promise.all([
        MetalRate.find({ metal: 'gold' }).select('metal karat ratePerG effectiveFrom setBy source createdAt updatedAt')
          .populate('setBy', 'name').sort({ metal: 1, karat: 1, effectiveFrom: -1, _id: -1 })
          .skip((page - 1) * limit).limit(limit).lean(),
        MetalRate.countDocuments({ metal: 'gold' }),
      ]);
      return paginated(res, { docs: docs.map((doc) => serializeRate(doc, 'ratePerG')), total, page, limit });
    } catch (error) { next(error); }
  });

  router.get('/diamonds', ...read, validate(z.object({ body: z.any().optional(), query: listSchema, params: z.object({}).strict() }).strict()), async (req, res, next) => {
    try {
      const { page, limit } = req.validated.query;
      const [docs, total] = await Promise.all([
        DiamondRate.find({}).select('quality ratePerCt effectiveFrom setBy createdAt updatedAt')
          .populate('setBy', 'name').sort({ quality: 1, effectiveFrom: -1, _id: -1 })
          .skip((page - 1) * limit).limit(limit).lean(),
        DiamondRate.countDocuments({}),
      ]);
      return paginated(res, { docs: docs.map((doc) => serializeRate(doc, 'ratePerCt')), total, page, limit });
    } catch (error) { next(error); }
  });

  const metalSchema = z.object({
    body: z.object({
      metal: z.literal('gold'),
      karat: z.union([z.literal(14), z.literal(18), z.literal(22), z.literal(24)]),
      ratePerG: decimalString,
      effectiveFrom: effectiveDate,
    }).strict(),
    query: z.object({}).strict(), params: z.object({}).strict(),
  }).strict();
  router.post('/metals', ...write, validate(metalSchema), async (req, res, next) => {
    try {
      const value = req.validated.body;
      const doc = await withAuditedMutation(req, {
        action: 'pricing.metal_rate.create', entity: 'metal_rate', diff: { fields: ['metal', 'karat', 'ratePerG', 'effectiveFrom'] },
      }, async (session) => {
        const identity = { metal: value.metal, karat: value.karat, effectiveFrom: value.effectiveFrom };
        if (await MetalRate.exists(identity).session(session)) throw new AppError('A rate already exists for this metal, karat and effective time', 409, 'RATE_CONFLICT');
        const [record] = await MetalRate.create([{
          ...value, ratePerG: mongoose.Types.Decimal128.fromString(value.ratePerG), setBy: req.staff?.sub, source: 'manual',
        }], { session });
        return record;
      });
      await repriceAfterRateChange();
      return created(res, serializeRate(doc.toObject(), 'ratePerG'));
    } catch (error) {
      if (error.code === 11000) return fail(res, 'A rate already exists for this metal, karat and effective time', 409, 'RATE_CONFLICT');
      next(error);
    }
  });

  const diamondSchema = z.object({
    body: z.object({
      quality: z.string().trim().min(1).max(100),
      ratePerCt: decimalString,
      effectiveFrom: effectiveDate,
    }).strict(),
    query: z.object({}).strict(), params: z.object({}).strict(),
  }).strict();
  router.post('/diamonds', ...write, validate(diamondSchema), async (req, res, next) => {
    try {
      const value = req.validated.body;
      const doc = await withAuditedMutation(req, {
        action: 'pricing.diamond_rate.create', entity: 'diamond_rate', diff: { fields: ['quality', 'ratePerCt', 'effectiveFrom'] },
      }, async (session) => {
        const identity = { quality: value.quality, effectiveFrom: value.effectiveFrom };
        if (await DiamondRate.exists(identity).session(session)) throw new AppError('A rate already exists for this quality and effective time', 409, 'RATE_CONFLICT');
        const [record] = await DiamondRate.create([{
          ...value, ratePerCt: mongoose.Types.Decimal128.fromString(value.ratePerCt), setBy: req.staff?.sub,
        }], { session });
        return record;
      });
      await repriceAfterRateChange();
      return created(res, serializeRate(doc.toObject(), 'ratePerCt'));
    } catch (error) {
      if (error.code === 11000) return fail(res, 'A rate already exists for this quality and effective time', 409, 'RATE_CONFLICT');
      next(error);
    }
  });

  const idParams = z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid rate ID') }).strict();
  const metalUpdateSchema = z.object({
    body: z.object({ metal: z.literal('gold'), karat: z.union([z.literal(14), z.literal(18), z.literal(22), z.literal(24)]), ratePerG: decimalString, effectiveFrom: effectiveDate }).strict(),
    query: z.object({}).strict(), params: idParams,
  }).strict();
  router.put('/metals/:id', ...write, validate(metalUpdateSchema), async (req, res, next) => {
    try {
      const value = req.validated.body;
      const updated = await withAuditedMutation(req, { action: 'pricing.metal_rate.update', entity: 'metal_rate', diff: { fields: ['karat', 'ratePerG', 'effectiveFrom'] } }, async session => {
        const record = await MetalRate.findById(req.params.id).session(session);
        if (!record || record.metal !== 'gold') return null;
        record.karat = value.karat; record.ratePerG = mongoose.Types.Decimal128.fromString(value.ratePerG);
        record.effectiveFrom = value.effectiveFrom; record.setBy = req.staff?.sub;
        await record.save({ session }); return record;
      });
      if (!updated) return fail(res, 'Gold rate not found', 404, 'NOT_FOUND');
      await repriceAfterRateChange();
      return success(res, serializeRate(updated.toObject(), 'ratePerG'));
    } catch (error) {
      if (error.code === 11000) return fail(res, 'A rate already exists for this karat and effective time', 409, 'RATE_CONFLICT');
      next(error);
    }
  });
  const diamondUpdateSchema = z.object({
    body: z.object({ quality: z.string().trim().min(1).max(100), ratePerCt: decimalString, effectiveFrom: effectiveDate }).strict(),
    query: z.object({}).strict(), params: idParams,
  }).strict();
  router.put('/diamonds/:id', ...write, validate(diamondUpdateSchema), async (req, res, next) => {
    try {
      const value = req.validated.body;
      const updated = await withAuditedMutation(req, { action: 'pricing.diamond_rate.update', entity: 'diamond_rate', diff: { fields: ['quality', 'ratePerCt', 'effectiveFrom'] } }, async session => {
        const record = await DiamondRate.findById(req.params.id).session(session);
        if (!record) return null;
        record.quality = value.quality; record.ratePerCt = mongoose.Types.Decimal128.fromString(value.ratePerCt);
        record.effectiveFrom = value.effectiveFrom; record.setBy = req.staff?.sub;
        await record.save({ session }); return record;
      });
      if (!updated) return fail(res, 'Diamond rate not found', 404, 'NOT_FOUND');
      await repriceAfterRateChange();
      return success(res, serializeRate(updated.toObject(), 'ratePerCt'));
    } catch (error) {
      if (error.code === 11000) return fail(res, 'A rate already exists for this quality and effective time', 409, 'RATE_CONFLICT');
      next(error);
    }
  });
  const deleteRate = (model, route, metalOnly = false) => router.delete(`/${route}/:id`, ...write,
    validate(z.object({ body: z.object({}).strict().optional().default({}), query: z.object({}).strict(), params: idParams }).strict()), async (req, res, next) => {
      try {
        const removed = await withAuditedMutation(req, {
          action: `pricing.${metalOnly ? 'metal' : 'diamond'}_rate.delete`, entity: metalOnly ? 'metal_rate' : 'diamond_rate', diff: { fields: ['deleted'] },
        }, async session => {
          const record = await model.findById(req.params.id).session(session);
          if (!record || (metalOnly && record.metal !== 'gold')) return null;
          await record.deleteOne({ session }); return record;
        });
        if (!removed) return fail(res, 'Rate not found', 404, 'NOT_FOUND');
        await repriceAfterRateChange();
        return success(res, { id: removed._id, deleted: true });
      } catch (error) { next(error); }
    });
  deleteRate(MetalRate, 'metals', true);
  deleteRate(DiamondRate, 'diamonds');

  return router;
}

module.exports = { createRouter };
