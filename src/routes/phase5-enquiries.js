const express = require('express');
const mongoose = require('mongoose');
const crypto = require('node:crypto');
const { isValidIndianMobile } = require('../utils/phone');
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

const GENERAL_SOURCES = ['contact', 'enquiry', 'custom_jewellery', 'appointment', 'general'];
const PRODUCT_SOURCES = ['product_enquiry', 'customization'];
const APPOINTMENT_TIMES = ['11:00 AM', '12:30 PM', '3:00 PM', '4:30 PM', '6:00 PM', '7:30 PM'];
// Records saved before `source` existed: infer it from the message the storefront wrote.
function withSource(doc, type) {
  if (doc.source && doc.source !== 'general') return doc;
  const message = String(doc.message || '');
  if (type === 'product') return { ...doc, source: doc.source || (message.startsWith('Customization request') ? 'customization' : 'product_enquiry') };
  if (message.startsWith('Custom jewellery request')) return { ...doc, source: 'custom_jewellery' };
  if (message === 'General website enquiry') return { ...doc, source: 'enquiry' };
  return { ...doc, source: doc.source || 'general' };
}
function sourceFilter(source, type) {
  if (type === 'product') return source === 'customization' ? { source } : { source: { $ne: 'customization' }, message: { $not: /^Customization request/ } };
  if (source === 'custom_jewellery') return { $or: [{ source }, { source: { $in: [null, 'general'] }, message: /^Custom jewellery request/ }] };
  if (source === 'enquiry') return { $or: [{ source }, { source: { $in: [null, 'general'] }, message: 'General website enquiry' }] };
  if (source === 'general') return { source: { $in: [null, 'general'] }, message: { $nin: ['General website enquiry', /^Custom jewellery request/] } };
  return { source };
}
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const listSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    q: z.string().trim().max(100).optional(),
    status: z.enum(['new', 'in_progress', 'resolved']).optional(),
    source: z.enum([...GENERAL_SOURCES, ...PRODUCT_SOURCES]).optional(),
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
const fields = 'name phone email location message source appointment sampleFile status resolvedBy resolvedAt createdAt updatedAt __v';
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

  // Counts per form, for the admin's filter tabs.
  router.get('/summary', ...read, async (_req, res, next) => {
    try {
      const [general, product] = await Promise.all([
        Enquiry.find({}).select('source message status').lean(),
        ProductEnquiry.find({}).select('source message status').lean(),
      ]);
      const tally = (docs, type) => docs.reduce((counts, doc) => {
        const { source } = withSource(doc, type);
        counts[source] = counts[source] || { total: 0, new: 0 };
        counts[source].total += 1;
        if (doc.status === 'new') counts[source].new += 1;
        return counts;
      }, {});
      return success(res, { general: tally(general, 'general'), product: tally(product, 'product') });
    } catch (error) { next(error); }
  });

  // Every website form in one list (general + product enquiries), newest first. Each row has `type`
  // so the admin can update its status through /:type/:id/status.
  router.get('/all', ...read, validate(listSchema), async (req, res, next) => {
    try {
      const { q = '', status, page, limit } = req.validated.query;
      const match = {};
      if (status) match.status = status;
      if (q) {
        const term = safeRegex(q);
        match.$or = ['name', 'phone', 'email', 'message', 'productSnapshot.sku', 'productSnapshot.name'].map((field) => ({ [field]: { $regex: term, $options: 'i' } }));
      }
      const project = (projection) => Object.fromEntries(projection.split(' ').map((field) => [field, 1]));
      const [result] = await Enquiry.aggregate([
        { $project: project(fields) },
        { $addFields: { type: 'general' } },
        { $unionWith: { coll: ProductEnquiry.collection.name, pipeline: [
          { $project: project(productFields) },
          { $addFields: { type: 'product', phone: { $ifNull: ['$phone', '$mobile'] } } },
        ] } },
        { $match: match },
        { $facet: {
          docs: [{ $sort: { createdAt: -1, _id: 1 } }, { $skip: (page - 1) * limit }, { $limit: limit }],
          count: [{ $count: 'total' }],
        } },
      ]);
      const docs = (result?.docs || []).map((doc) => withSource(doc, doc.type));
      return paginated(res, { docs, total: result?.count?.[0]?.total || 0, page, limit });
    } catch (error) { next(error); }
  });

  for (const type of ['general', 'product']) {
    const Model = type === 'general' ? Enquiry : ProductEnquiry;
    const projection = type === 'general' ? fields : productFields;
    router.get(`/${type}`, ...read, validate(listSchema), async (req, res, next) => {
      try {
        const { q = '', status, source, page, limit } = req.validated.query;
        const filter = {};
        if (status) filter.status = status;
        if (source) {
          if (!(type === 'general' ? GENERAL_SOURCES : PRODUCT_SOURCES).includes(source)) return fail(res, 'Unknown form type', 400, 'VALIDATION_ERROR');
          filter.$and = [sourceFilter(source, type)];
        }
        if (q) {
          const term = safeRegex(q);
          filter.$or = [{ name: { $regex: term, $options: 'i' } }, { phone: { $regex: term, $options: 'i' } }, { email: { $regex: term, $options: 'i' } }, { message: { $regex: term, $options: 'i' } }];
          if (type === 'product') filter.$or.push({ 'productSnapshot.sku': { $regex: term, $options: 'i' } }, { 'productSnapshot.name': { $regex: term, $options: 'i' } });
        }
        const [docs, total] = await Promise.all([
          Model.find(filter).select(projection).sort({ createdAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
          Model.countDocuments(filter),
        ]);
        return paginated(res, { docs: docs.map((doc) => withSource(doc, type)), total, page, limit });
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
    phone: z.string().trim().refine(isValidIndianMobile, 'Enter a valid 10-digit Indian mobile number'),
    email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
    location: z.string().trim().min(1).max(120),
    message: z.string().trim().max(2000).optional().default(''),
    sample: z.string().min(4).max(960000).base64().optional(),
    source: z.enum(['contact', 'enquiry', 'custom_jewellery']).optional(),
  }).strict();
  const productSchema = contactSchema.extend({
    sample: z.string().min(4).max(900000).base64().optional(),
    productCode: z.string().trim().min(1).max(80),
    whatsappOptIn: z.boolean().optional().default(false),
    source: z.enum(PRODUCT_SOURCES).optional(),
  }).strict();
  const appointmentSchema = z.object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().refine(isValidIndianMobile, 'Enter a valid 10-digit Indian mobile number'),
    email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()).optional(),
    mode: z.enum(['in_store', 'virtual']),
    channel: z.enum(['WhatsApp video', 'Google Meet']).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    time: z.enum(APPOINTMENT_TIMES),
    productCode: z.string().trim().max(80).optional(),
    message: z.string().trim().max(1000).optional().default(''),
  }).strict();
  const hashIp = (ip) => crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(String(ip || 'unknown')).digest('hex');
  // req.customerOwner is set only when this router is mounted under /api/customer (where the session cookie is sent).
  const metadata = (req) => ({ ipHash: hashIp(req.ip), userAgent: String(req.get('user-agent') || '').slice(0, 300), ...(req.customerOwner?.user ? { user: req.customerOwner.user } : {}) });

  router.post('/general', submitLimit, async (req, res, next) => {
    let sampleFile;
    try {
      const input = contactSchema.parse(req.body);
      if (input.sample) {
        sampleFile = await saveSample(input.sample);
        if (!sampleFile) return fail(res, 'Invalid sample image', 400, 'INVALID_SAMPLE');
      }
      const enquiry = await Enquiry.create({ name: input.name, phone: input.phone, email: input.email, location: input.location, message: input.message || 'General website enquiry', source: input.source || 'general', sampleFile, ...metadata(req) });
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
        message: input.message, whatsappOptIn: input.whatsappOptIn, source: input.source || 'product_enquiry', ...metadata(req),
      }).catch(async error => {
        if (sampleFile) await getBucket().delete(sampleFile);
        throw error;
      });
      return created(res, { id: enquiry._id, status: enquiry.status });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid product enquiry details', 400, 'VALIDATION_ERROR'); next(error); }
  });
  router.post('/appointment', submitLimit, async (req, res, next) => {
    try {
      const input = appointmentSchema.parse(req.body);
      // Date must be today or within the next 30 days (store time, IST).
      const today = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
      const latest = new Date(Date.now() + (330 + 30 * 24 * 60) * 60 * 1000).toISOString().slice(0, 10);
      if (input.date < today || input.date > latest || Number.isNaN(Date.parse(input.date))) return fail(res, 'Choose an appointment date within the next 30 days', 400, 'VALIDATION_ERROR');
      let product = null;
      if (input.productCode) {
        const { publicProductFilter } = require('../services/catalogue.service');
        product = await Product.findOne({ $or: [{ sku: input.productCode.toUpperCase() }, { slug: input.productCode.toLowerCase() }], ...publicProductFilter(env) }).select('sku name').lean();
      }
      const how = input.mode === 'virtual' ? `Virtual (${input.channel || 'WhatsApp video'})` : 'In store';
      const message = [`Appointment request: ${how}, ${input.date} at ${input.time} IST`, product && `Product: ${product.name} (${product.sku})`, input.message].filter(Boolean).join('\n');
      const enquiry = await Enquiry.create({
        name: input.name, phone: input.phone, email: input.email, message, source: 'appointment',
        appointment: { mode: input.mode, channel: input.mode === 'virtual' ? input.channel || 'WhatsApp video' : undefined, date: input.date, time: input.time, productCode: product?.sku, productName: product?.name },
        ...metadata(req),
      });
      return created(res, { id: enquiry._id, status: enquiry.status });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid appointment details', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });
  return router;
}

module.exports = { createRouter, createPublicRouter };
