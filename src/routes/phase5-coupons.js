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
 * Coupons are manageable as inactive drafts only. The current schema does not
 * establish percentage units, eligible-base calculation, stacking/ordering,
 * rounding, customer-limit identity semantics, usage-count timing, or how
 * product/category applicability is combined. This router deliberately does
 * not activate coupons or calculate/apply discounts; those decisions remain
 * required before checkout or publication behavior can be implemented.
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
    .strict().refine((value) => !value.startsAt || !value.expiresAt || value.startsAt < value.expiresAt, 'startsAt must precede expiresAt'),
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
      const doc = await withAuditedMutation(req, {
        action: 'coupon.update_draft', entity: 'coupon', diff: { fields: Object.keys(fields) },
      }, (session) => Coupon.findOneAndUpdate(
        { _id: req.validated.params.id, status: 'inactive', archivedAt: null, __v: version },
        { $set: updates, $inc: { __v: 1 } },
        { returnDocument: 'after', runValidators: true, session, select: DTO_FIELDS },
      ));
      if (!doc) {
        const exists = await Coupon.exists({ _id: req.validated.params.id, archivedAt: null });
        const inactive = exists && await Coupon.exists({ _id: req.validated.params.id, status: 'inactive', archivedAt: null });
        return fail(res, !exists ? 'Coupon not found' : !inactive ? 'Only inactive coupon drafts can be edited' : 'Coupon changed; refresh and try again',
          !exists ? 404 : 409, !exists ? 'NOT_FOUND' : !inactive ? 'COUPON_NOT_EDITABLE' : 'VERSION_CONFLICT');
      }
      return success(res, dto(doc));
    } catch (error) {
      if (error.code === 11000) return fail(res, 'A coupon with this code already exists', 409, 'COUPON_CODE_CONFLICT');
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter, PAGE_SIZE, MAX_PAGE_SIZE };
