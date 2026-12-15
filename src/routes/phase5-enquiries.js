const express = require('express');
const mongoose = require('mongoose');
const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const Enquiry = require('../models/Enquiry');
const ProductEnquiry = require('../models/ProductEnquiry');
const Product = require('../models/Product');
const { validate } = require('../middleware/validate');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');

const { getBucket } = require('../services/asset.service');
const { pipeline } = require('node:stream/promises');
const sharp = require('sharp');

async function saveSample(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 960000) return null;
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > 700 * 1024) return null;
  let image;
  try {
    image = await sharp(buffer, { limitInputPixels: 16_000_000, failOn: 'error' })
      .rotate().resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  } catch {
    return null;
  }
  // Keep customer designs out of the public asset catalogue.
  const stream = getBucket().openUploadStream('design.webp', {
    metadata: { visibility: 'private', purpose: 'customer-enquiry' },
  });
  await pipeline([image], stream);
  return stream.id;
}

const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const listSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    q: z.string().trim().max(100).optional(),
    status: z.enum(['new', 'in_progress', 'resolved']).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  }).strict(),
  params: z.object({}).strict(),
}).strict();
const statusSchema = z.object({
  body: z.object({ status: z.enum(['new', 'in_progress', 'resolved']), version: z.number().int().min(0) }).strict(),
  query: z.object({}).strict(),
  params: z.object({ type: z.enum(['general', 'product']), id: z.string() }).strict(),
}).strict();
const fields = 'name phone email location message sampleFile status resolvedBy resolvedAt createdAt updatedAt __v';
const productFields = `${fields} mobile whatsappOptIn product productSnapshot`;

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const read = [staffAuth, requirePermission('enquiry.view')];
  const write = [staffAuth, requirePermission('enquiry.resolve')];
  const csrf = createCsrf(env);

  router.get('/general/:id/sample', ...read, async (req, res, next) => {
    try {
      const enquiry = mongoose.Types.ObjectId.isValid(req.params.id)
        ? await Enquiry.findById(req.params.id).select('sampleFile').lean() : null;
      if (!enquiry?.sampleFile) return fail(res, 'Sample unavailable', 404, 'NOT_FOUND');
      res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('image/webp');
      await pipeline(getBucket().openDownloadStream(enquiry.sampleFile), res);
    } catch (error) { next(error); }
  });

  router.get('/product/:id/sample', ...read, async (req, res, next) => {
    try {
      const enquiry = mongoose.isObjectIdOrHexString(req.params.id)
        ? await ProductEnquiry.findById(req.params.id).select('sampleFile').lean() : null;
      if (!enquiry?.sampleFile) return fail(res, 'Sample unavailable', 404, 'NOT_FOUND');
      res.set('Cache-Control', 'private, no-store').type('image/webp');
      await pipeline(getBucket().openDownloadStream(enquiry.sampleFile), res);
    } catch (error) { next(error); }
  });

  for (const type of ['general', 'product']) {
    const Model = type === 'general' ? Enquiry : ProductEnquiry;
    const projection = type === 'general' ? fields : productFields;
    router.get(`/${type}`, ...read, validate(listSchema), async (req, res, next) => {
      try {
        const { q = '', status, page, limit } = req.validated.query;
        const filter = {};
        if (status) filter.status = status;
        if (q) {
          const term = safeRegex(q);
          filter.$or = [{ name: { $regex: term, $options: 'i' } }, { phone: { $regex: term, $options: 'i' } }, { email: { $regex: term, $options: 'i' } }, { message: { $regex: term, $options: 'i' } }];
          if (type === 'product') filter.$or.push({ 'productSnapshot.sku': { $regex: term, $options: 'i' } }, { 'productSnapshot.name': { $regex: term, $options: 'i' } });
        }
        const [docs, total] = await Promise.all([
          Model.find(filter).select(projection).sort({ createdAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
          Model.countDocuments(filter),
        ]);
        return paginated(res, { docs, total, page, limit });
      } catch (error) { next(error); }
    });
  }

  router.patch('/:type/:id/status', ...write, csrf.session, validate(statusSchema), async (req, res, next) => {
    try {
      const { type, id } = req.validated.params;
      if (!mongoose.Types.ObjectId.isValid(id)) return fail(res, 'Invalid enquiry ID', 400, 'INVALID_ID');
      const { status, version } = req.validated.body;
      const Model = type === 'general' ? Enquiry : ProductEnquiry;
      const current = await Model.findById(id).select('_id status __v').lean();
      if (!current) return fail(res, 'Enquiry not found', 404, 'NOT_FOUND');
      const updated = await withAuditedMutation(req, {
        action: `enquiry.${status}`, entity: `${type}_enquiry`, diff: { status },
      }, async (session) => {
        const update = { status, __v: version + 1 };
        if (status === 'resolved') { update.resolvedBy = req.staff.sub; update.resolvedAt = new Date(); }
        else { update.resolvedBy = null; update.resolvedAt = null; }
        return Model.findOneAndUpdate({ _id: id, __v: version }, { $set: update }, { returnDocument: 'after', runValidators: true, session }).select(projectionFor(type));
      });
      if (!updated) return fail(res, 'Enquiry changed; refresh and try again', 409, 'VERSION_CONFLICT');
      return success(res, updated);
    } catch (error) { next(error); }
  });
  return router;
}

function projectionFor(type) { return type === 'general' ? fields : productFields; }

function createPublicRouter(env) {
  const router = express.Router();
  const submitLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false, message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many enquiries. Please try again later.' } } });
  const contactSchema = z.object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().regex(/^\d{10}$/),
    email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
    location: z.string().trim().min(1).max(120),
    message: z.string().trim().max(2000).optional().default(''),
    sample: z.string().min(4).max(960000).base64().optional(),
  }).strict();
  const productSchema = contactSchema.extend({
    sample: z.string().min(4).max(900000).base64().optional(),
    productCode: z.string().trim().min(1).max(80),
    whatsappOptIn: z.boolean().optional().default(false),
  }).strict();
  const hashIp = (ip) => crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(String(ip || 'unknown')).digest('hex');
  const metadata = (req) => ({ ipHash: hashIp(req.ip), userAgent: String(req.get('user-agent') || '').slice(0, 300) });

  router.post('/general', submitLimit, async (req, res, next) => {
    let sampleFile;
    try {
      const input = contactSchema.parse(req.body);
      if (input.sample) {
        sampleFile = await saveSample(input.sample);
        if (!sampleFile) return fail(res, 'Invalid sample image', 400, 'INVALID_SAMPLE');
      }
      const enquiry = await Enquiry.create({ name: input.name, phone: input.phone, email: input.email, location: input.location, message: input.message || 'General website enquiry', sampleFile, ...metadata(req) });
      return created(res, { id: enquiry._id, status: enquiry.status });
    } catch (error) {
      if (sampleFile) { try { await getBucket().delete(sampleFile); } catch { /* best effort cleanup */ } }
      if (error instanceof z.ZodError) return fail(res, 'Invalid enquiry details', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });
  router.post('/product', submitLimit, async (req, res, next) => {
    try {
      const input = productSchema.parse(req.body);
      const { publicProductFilter } = require('../services/catalogue.service');
      const product = await Product.findOne({ $or: [{ sku: input.productCode.toUpperCase() }, { slug: input.productCode.toLowerCase() }], ...publicProductFilter(env) }).select('sku name slug').lean();
      if (!product) return fail(res, 'This product is no longer available for enquiry', 404, 'PRODUCT_NOT_FOUND');
      const sampleFile = input.sample ? await saveSample(input.sample) : undefined;
      if (input.sample && !sampleFile) return fail(res, 'Invalid sample image', 400, 'INVALID_SAMPLE');
      const enquiry = await ProductEnquiry.create({
        sampleFile,
        product: product._id, productSnapshot: { sku: product.sku, name: product.name }, name: input.name,
        mobile: input.phone, email: input.email, location: input.location,
        message: input.message, whatsappOptIn: input.whatsappOptIn, ...metadata(req),
      }).catch(async error => {
        if (sampleFile) await getBucket().delete(sampleFile);
        throw error;
      });
      return created(res, { id: enquiry._id, status: enquiry.status });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid product enquiry details', 400, 'VALIDATION_ERROR'); next(error); }
  });
  return router;
}

module.exports = { createRouter, createPublicRouter };
