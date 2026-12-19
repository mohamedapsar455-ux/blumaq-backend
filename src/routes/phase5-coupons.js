const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const Coupon = require('../models/Coupon');
const { validate } = require('../middleware/validate');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');

/*
 * Admin coupon management. New coupons start inactive; staff activate them when ready.
 * Units: flat `value` is paise, percentage `value` is a percent (0–100). How a discount is
 * calculated and redeemed is documented in services/coupon.service.js.
 */
const PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const codeValue = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).transform((value) => value.toUpperCase());
const idList = z.array(z.string().refine((value) => mongoose.Types.ObjectId.isValid(value), 'Invalid identifier')).max(500)
  .refine((values) => new Set(values).size === values.length, 'Identifiers must be unique');
const dateValue = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const pageQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(PAGE_SIZE),
});
const couponFields = {
  code: codeValue.optional(),
  title: z.string().trim().max(160).optional(),
  discountType: z.enum(['flat', 'percentage']).optional(),
  value: z.number().finite().min(0).max(1_000_000_000).optional(),
  minOrderPaise: z.number().int().min(0).max(2_000_000_000).optional(),
  maxDiscountPaise: z.number().int().min(0).max(2_000_000_000).optional(),
  startsAt: dateValue.optional(),
  expiresAt: dateValue.optional(),
  usageLimit: z.number().int().min(1).max(100_000_000).optional(),
  perCustomerLimit: z.number().int().min(1).max(100_000).optional(),
  applicableProducts: idList.optional(),
  applicableCategories: idList.optional(),
};
const createSchema = z.object({
  body: z.object({ ...couponFields, code: codeValue, discountType: z.enum(['flat', 'percentage']), value: couponFields.value.unwrap() })
    .strict().refine((value) => !value.startsAt || !value.expiresAt || value.startsAt < value.expiresAt, 'startsAt must precede expiresAt')
    .refine((value) => value.discountType !== 'percentage' || value.value <= 100, 'A percentage discount must be between 0 and 100')
    .refine((value) => value.discountType !== 'flat' || Number.isInteger(value.value), 'A flat discount must be a whole number of paise'),
  query: z.object({}).strict(), params: z.object({}).strict(),
}).strict();
const updateSchema = z.object({
  body: z.object({ ...couponFields, version: z.number().int().min(0) }).strict()
    .refine(({ version, ...fields }) => Object.values(fields).some((value) => value !== undefined), 'At least one coupon field is required')
    .refine((value) => !value.startsAt || !value.expiresAt || value.startsAt < value.expiresAt, 'startsAt must precede expiresAt'),
  query: z.object({}).strict(), params: z.object({ id: z.string() }).strict(),
}).strict();
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DTO_FIELDS = 'code title discountType value minOrderPaise maxDiscountPaise startsAt expiresAt usageLimit perCustomerLimit applicableProducts applicableCategories status usedCount createdAt updatedAt __v';
const dto = (document) => {
  const value = document?.toObject ? document.toObject() : document;
  return Object.fromEntries(['_id', ...DTO_FIELDS.split(' ')].filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));
};

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);
  const read = [staffAuth, requirePermission('coupon.view')];
  const write = (permission) => [staffAuth, requirePermission(permission), csrf.session];

  router.get('/', ...read, validate(z.object({
    body: z.any().optional(), query: pageQuery.strict(), params: z.object({}).strict(),
  }).strict()), async (req, res, next) => {
    try {
      const { q = '', status, page, limit } = req.validated.query;
      const filter = { archivedAt: null };
      if (status) filter.status = status;
      if (q) {
        const term = safeRegex(q);
        filter.$or = [{ code: { $regex: term, $options: 'i' } }, { title: { $regex: term, $options: 'i' } }];
      }
      const [docs, total] = await Promise.all([
        Coupon.find(filter).select(DTO_FIELDS).sort({ createdAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
        Coupon.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page, limit });
    } catch (error) { next(error); }
  });

  router.post('/', ...write('coupon.create'), validate(createSchema), async (req, res, next) => {
    try {
      const fields = req.validated.body;
      const doc = await withAuditedMutation(req, {
        action: 'coupon.create_draft', entity: 'coupon', diff: { fields: Object.keys(fields), status: 'inactive' },
      }, async (session) => {
        const [createdCoupon] = await Coupon.create([{
          ...fields, status: 'inactive', usedCount: 0,
          applicableProducts: fields.applicableProducts?.map((id) => new mongoose.Types.ObjectId(id)),
          applicableCategories: fields.applicableCategories?.map((id) => new mongoose.Types.ObjectId(id)),
        }], { session });
        return createdCoupon;
      });
      return created(res, dto(doc));
    } catch (error) {
      if (error.code === 11000) return fail(res, 'A coupon with this code already exists', 409, 'COUPON_CODE_CONFLICT');
      next(error);
    }
  });

  router.put('/:id', ...write('coupon.update'), validate(updateSchema), async (req, res, next) => {
    try {
      const { version, ...supplied } = req.validated.body;
      if (!mongoose.Types.ObjectId.isValid(req.validated.params.id)) return fail(res, 'Invalid coupon ID', 400, 'INVALID_ID');
      const fields = Object.fromEntries(Object.entries(supplied).filter(([, value]) => value !== undefined));
      const updates = {
        ...fields,
        ...(fields.applicableProducts ? { applicableProducts: fields.applicableProducts.map((id) => new mongoose.Types.ObjectId(id)) } : {}),
        ...(fields.applicableCategories ? { applicableCategories: fields.applicableCategories.map((id) => new mongoose.Types.ObjectId(id)) } : {}),
      };
      const current = await Coupon.findOne({ _id: req.validated.params.id, archivedAt: null }).select('discountType value startsAt expiresAt').lean();
      if (!current) return fail(res, 'Coupon not found', 404, 'NOT_FOUND');
      const type = fields.discountType || current.discountType;
      const value = fields.value ?? current.value;
      if (type === 'percentage' && value > 100) return fail(res, 'A percentage discount must be between 0 and 100', 400, 'VALIDATION_ERROR');
      if (type === 'flat' && !Number.isInteger(value)) return fail(res, 'A flat discount must be a whole number of paise', 400, 'VALIDATION_ERROR');
      const startsAt = fields.startsAt || current.startsAt; const expiresAt = fields.expiresAt || current.expiresAt;
      if (startsAt && expiresAt && startsAt >= expiresAt) return fail(res, 'startsAt must precede expiresAt', 400, 'VALIDATION_ERROR');
      const doc = await withAuditedMutation(req, {
        action: 'coupon.update', entity: 'coupon', diff: { fields: Object.keys(fields) },
      }, (session) => Coupon.findOneAndUpdate(
        { _id: req.validated.params.id, archivedAt: null, __v: version },
        { $set: updates, $inc: { __v: 1 } },
        { returnDocument: 'after', runValidators: true, session, select: DTO_FIELDS },
      ));
      if (!doc) return fail(res, 'Coupon changed; refresh and try again', 409, 'VERSION_CONFLICT');
      return success(res, dto(doc));
    } catch (error) {
      if (error.code === 11000) return fail(res, 'A coupon with this code already exists', 409, 'COUPON_CODE_CONFLICT');
      next(error);
    }
  });

  const idParams = z.object({ id: z.string().refine((value) => mongoose.Types.ObjectId.isValid(value), 'Invalid coupon ID') }).strict();

  router.put('/:id/status', ...write('coupon.update'), validate(z.object({
    body: z.object({ status: z.enum(['active', 'inactive']), version: z.number().int().min(0) }).strict(),
    query: z.object({}).strict(), params: idParams,
  }).strict()), async (req, res, next) => {
    try {
      const { status, version } = req.validated.body;
      const doc = await withAuditedMutation(req, {
        action: status === 'active' ? 'coupon.activate' : 'coupon.deactivate', entity: 'coupon', diff: { status },
      }, (session) => Coupon.findOneAndUpdate(
        { _id: req.validated.params.id, archivedAt: null, __v: version },
        { $set: { status }, $inc: { __v: 1 } },
        { returnDocument: 'after', session, select: DTO_FIELDS },
      ));
      if (!doc) {
        const exists = await Coupon.exists({ _id: req.validated.params.id, archivedAt: null });
        return fail(res, exists ? 'Coupon changed; refresh and try again' : 'Coupon not found', exists ? 409 : 404, exists ? 'VERSION_CONFLICT' : 'NOT_FOUND');
      }
      return success(res, dto(doc));
    } catch (error) { next(error); }
  });

  // Archived, not erased, so past orders keep a valid reference.
  router.delete('/:id', ...write('coupon.delete'), validate(z.object({
    body: z.any().optional(), query: z.object({}).strict(), params: idParams,
  }).strict()), async (req, res, next) => {
    try {
      const current = await Coupon.findOne({ _id: req.validated.params.id, archivedAt: null }).select('code').lean();
      if (!current) return fail(res, 'Coupon not found', 404, 'NOT_FOUND');
      // Free the code for reuse; orders keep their own copy of the code they used.
      const archivedCode = `${current.code}-DELETED-${String(current._id).slice(-6).toUpperCase()}`;
      const doc = await withAuditedMutation(req, { action: 'coupon.delete', entity: 'coupon', diff: { archived: true, code: current.code } },
        (session) => Coupon.findOneAndUpdate({ _id: current._id, archivedAt: null }, { $set: { archivedAt: new Date(), status: 'inactive', code: archivedCode } }, { returnDocument: 'after', session }));
      if (!doc) return fail(res, 'Coupon not found', 404, 'NOT_FOUND');
      return success(res, { deleted: true });
    } catch (error) { next(error); }
  });

  return router;
}

module.exports = { createRouter, PAGE_SIZE, MAX_PAGE_SIZE };
