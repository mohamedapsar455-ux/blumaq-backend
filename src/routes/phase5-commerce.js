const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const User = require('../models/User');
const Order = require('../models/Order');
const Wishlist = require('../models/Wishlist');
const DealOfDay = require('../models/DealOfDay');
const Product = require('../models/Product');
const { validate } = require('../middleware/validate');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { AppError } = require('../utils/AppError');
const { success, paginated, created, fail } = require('../utils/response');
const Payment = require('../models/Payment');
const { notifyOrderStatus, notifyShipment } = require('../services/customer-notifications.service');

const PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pageQuery = z.object({
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(PAGE_SIZE),
});
const EMPTY_BODY = z.any().optional();
const objectId = z.string().regex(/^[a-f\d]{24}$/i);
const wishlistQuery = pageQuery.extend({ sort: z.enum(['popular', 'recent']).default('popular') }).strict();
const dealCreate = z.object({ product: objectId, displayOrder: z.number().int().min(0).max(100).default(0) }).strict();
const dealUpdate = z.object({
  product: objectId.optional(), displayOrder: z.number().int().min(0).max(100).optional(), __v: z.number().int().min(0),
}).strict();

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const customerRead = [staffAuth, requirePermission('customer.view')];
  const orderRead = [staffAuth, requirePermission('order.view')];
  const wishlistRead = [staffAuth, requirePermission('wishlist.view')];
  const dealManage = [staffAuth, requirePermission('promotion.deal_manage')];
  const csrf = createCsrf(env);

  router.get('/wishlists', ...wishlistRead, async (req, res, next) => {
    try {
      const { q = '', page, limit, sort } = wishlistQuery.parse(req.query);
      const productFilter = {
        'product.status': 'published', 'product.isActive': true, 'product.archivedAt': null,
        'product.verification': 'verified', 'product.priceVerification': 'verified', 'product.pricePaise': { $gt: 0 },
      };
      if (q) {
        const term = safeRegex(q);
        productFilter.$or = [{ 'product.name': { $regex: term, $options: 'i' } }, { 'product.sku': { $regex: term, $options: 'i' } }];
      }
      const direction = -1;
      const rows = await Wishlist.aggregate([
        // Signed-in customers' wishlists plus anonymous visitors' (guest_wishlists), one count per person.
        { $project: { owner: { $concat: ['user:', { $toString: '$user' }] }, items: 1 } },
        { $unionWith: { coll: 'guest_wishlists', pipeline: [{ $project: { owner: { $concat: ['guest:', '$guestId'] }, items: 1 } }] } },
        { $unwind: '$items' },
        { $group: { _id: { product: '$items.product', user: '$owner' }, lastSavedAt: { $max: '$items.addedAt' } } },
        { $group: { _id: '$_id.product', wishlistCount: { $sum: 1 }, lastSavedAt: { $max: '$lastSavedAt' } } },
        { $lookup: { from: 'products', localField: '_id', foreignField: '_id', as: 'product' } },
        { $unwind: '$product' },
        { $match: productFilter },
        { $lookup: { from: 'categories', localField: 'product.category', foreignField: '_id', as: 'category' } },
        { $unwind: '$category' },
        { $match: { 'category.status': 'active', 'category.archivedAt': null } },
        { $project: {
          _id: 0,
          product: { _id: '$product._id', sku: '$product.sku', slug: '$product.slug', name: '$product.name', pricePaise: '$product.pricePaise', thumbnail: '$product.thumbnail' },
          wishlistCount: 1, lastSavedAt: 1,
        } },
        { $facet: {
          docs: [{ $sort: sort === 'recent' ? { lastSavedAt: direction, 'product._id': 1 } : { wishlistCount: direction, 'product._id': 1 } }, { $skip: (page - 1) * limit }, { $limit: limit }],
          count: [{ $count: 'total' }],
        } },
      ]);
      const result = rows[0] || { docs: [], count: [] };
      return paginated(res, { docs: result.docs, total: result.count[0]?.total || 0, page, limit });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid wishlist query', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.get('/deals', ...dealManage, async (_req, res, next) => {
    try {
      const docs = await DealOfDay.find({}).select('product status displayOrder __v createdAt updatedAt')
        .populate({ path: 'product', select: 'sku slug name status verification priceVerification pricePaise thumbnail', populate: { path: 'thumbnail', select: 'filename mimeType variants' } })
        .sort({ displayOrder: 1, _id: 1 }).lean();
      return success(res, docs);
    } catch (error) { next(error); }
  });

  async function requireVerifiedPublicProduct(productId, session) {
    const product = await Product.findOne({
      _id: productId, status: 'published', isActive: true, archivedAt: null,
      verification: 'verified', priceVerification: 'verified', pricePaise: { $gt: 0 },
    }).select('_id category').populate({ path: 'category', match: { status: 'active', archivedAt: null }, select: '_id' }).session(session).lean();
    if (!product?.category) throw new AppError('Select an active, published product with verified information and price', 400, 'INVALID_PRODUCT');
    return product;
  }

  // Deal records are editable as inactive drafts only. This route set provides
  // no activation or deletion path and never changes a currently active deal.
  router.post('/deals', ...dealManage, csrf.session, async (req, res, next) => {
    try {
      const input = dealCreate.parse(req.body);
      const deal = await withAuditedMutation(req, { action: 'deal_draft.create', entity: 'deal_of_day', diff: { status: 'inactive' } }, async (session) => {
        await requireVerifiedPublicProduct(input.product, session);
        const [createdDeal] = await DealOfDay.create([{ product: input.product, displayOrder: input.displayOrder, status: 'inactive' }], { session });
        return createdDeal;
      });
      return created(res, deal);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid Deal of the Day draft', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'A Deal of the Day record already exists for this product', 409, 'DUPLICATE_DEAL');
      next(error);
    }
  });

  router.put('/deals/:id', ...dealManage, csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Invalid deal ID', 400, 'INVALID_ID');
      const input = dealUpdate.parse(req.body);
      const { __v, ...patch } = input;
      if (!Object.keys(patch).length) return fail(res, 'Provide a product or display order', 400, 'VALIDATION_ERROR');
      const deal = await withAuditedMutation(req, { action: 'deal_draft.update', entity: 'deal_of_day', entityId: req.params.id, diff: { fields: Object.keys(patch) } }, async (session) => {
        const current = await DealOfDay.findOne({ _id: req.params.id, __v }).session(session);
        if (!current) throw new AppError('Deal changed or was removed; reload before saving', 409, 'VERSION_CONFLICT');
        if (current.status !== 'inactive') throw new AppError('Active deals cannot be edited through draft management', 409, 'ACTIVE_DEAL_READ_ONLY');
        if (patch.product) await requireVerifiedPublicProduct(patch.product, session);
        current.set(patch);
        current.__v += 1;
        await current.save({ session });
        return current;
      });
      return success(res, deal);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid Deal of the Day draft', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'A Deal of the Day record already exists for this product', 409, 'DUPLICATE_DEAL');
      next(error);
    }
  });

  router.get('/customers', ...customerRead, validate(z.object({
    body: EMPTY_BODY,
    query: pageQuery.extend({ status: z.enum(['active', 'blocked', 'deleted']).optional() }).strict(),
    params: z.object({}).strict(),
  }).strict()), async (req, res, next) => {
    try {
      const { q = '', status, page, limit } = req.validated.query;
      const filter = {};
      if (status) filter.status = status;
      if (q) {
        const term = safeRegex(q);
        filter.$or = [
          { name: { $regex: term, $options: 'i' } },
          { email: { $regex: term, $options: 'i' } },
          { phone: { $regex: term, $options: 'i' } },
        ];
      }
      const [docs, total] = await Promise.all([
        User.find(filter).select('name email phone status createdAt updatedAt').sort({ createdAt: -1, _id: 1 })
          .skip((page - 1) * limit).limit(limit).lean(),
        User.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page, limit });
    } catch (error) { next(error); }
  });

  router.get('/customers/:id', ...customerRead, validate(z.object({
    body: EMPTY_BODY, query: z.object({}).strict(), params: z.object({ id: z.string() }).strict(),
  }).strict()), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.validated.params.id)) return fail(res, 'Invalid customer ID', 400, 'INVALID_ID');
      const customer = await User.findById(req.validated.params.id)
        .select('name email phone status addresses createdAt updatedAt').lean();
      if (!customer) return fail(res, 'Customer not found', 404, 'NOT_FOUND');
      return success(res, customer);
    } catch (error) { next(error); }
  });

  router.get('/orders', ...orderRead, validate(z.object({
    body: EMPTY_BODY,
    query: pageQuery.extend({
      status: z.enum(['pending', 'confirmed', 'processing', 'out_for_delivery', 'delivered', 'cancelled', 'returned']).optional(),
      paymentStatus: z.enum(['pending', 'paid', 'failed', 'cancelled', 'refunded', 'partially_refunded']).optional(),
    }).strict(),
    params: z.object({}).strict(),
  }).strict()), async (req, res, next) => {
    try {
      const { q = '', status, paymentStatus, page, limit } = req.validated.query;
      const filter = {};
      if (status) filter.status = status;
      if (paymentStatus) filter.paymentStatus = paymentStatus;
      if (q) {
        const term = safeRegex(q);
        filter.$or = [
          { orderNo: { $regex: term, $options: 'i' } },
          { 'customerSnapshot.name': { $regex: term, $options: 'i' } },
          { 'customerSnapshot.email': { $regex: term, $options: 'i' } },
          { 'customerSnapshot.phone': { $regex: term, $options: 'i' } },
        ];
      }
      const [docs, total] = await Promise.all([
        Order.find(filter).select('orderNo user customerSnapshot.name customerSnapshot.email customerSnapshot.phone storePickup status paymentStatus paymentMethod totals.grandTotal currency createdAt updatedAt')
          .sort({ createdAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
        Order.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page, limit });
    } catch (error) { next(error); }
  });

  router.get('/orders/:id', ...orderRead, validate(z.object({
    body: EMPTY_BODY, query: z.object({}).strict(), params: z.object({ id: z.string() }).strict(),
  }).strict()), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.validated.params.id)) return fail(res, 'Invalid order ID', 400, 'INVALID_ID');
      const order = await Order.findById(req.validated.params.id).select(
        'orderNo user customerSnapshot shippingAddress billingAddress storePickup items.product items.sku items.name items.image items.purity items.colour items.diamondQuality items.size items.qty items.unitPricePaise items.discountPaise items.taxPercent items.taxPaise items.shippingPaise items.lineTotalPaise coupon.code coupon.discountPaise giftMessage.to giftMessage.message giftMessage.from totals currency paymentMethod paymentStatus status statusHistory.status statusHistory.at statusHistory.note shipment.carrier shipment.trackingNo shipment.trackingUrl shipment.shippedAt shipment.deliveredAt invoice.number invoice.assetId invoice.issuedAt createdAt updatedAt __v',
      ).lean();
      if (!order) return fail(res, 'Order not found', 404, 'NOT_FOUND');
      // Payment attempts for this order (provider references and outcome only; no card data is stored).
      const payments = await Payment.find({ order: order._id }).select('provider providerOrderId providerPaymentId amountPaise status signatureVerified failureReason createdAt updatedAt').sort({ createdAt: -1 }).lean();
      return success(res, { ...order, payments });
    } catch (error) { next(error); }
  });

  const TRANSITION_MAP = {
    pending: ['confirmed', 'cancelled'],
    confirmed: ['processing', 'cancelled'],
    processing: ['out_for_delivery', 'cancelled'],
    out_for_delivery: ['delivered'],
    delivered: ['returned'],
  };
  const orderStatusSchema = z.object({
    status: z.enum(['pending', 'confirmed', 'processing', 'out_for_delivery', 'delivered', 'cancelled', 'returned']),
    note: z.string().trim().max(500).optional(),
    __v: z.number().int().min(0),
  }).strict();
  const orderStatusPerm = [staffAuth, requirePermission('order.update_status')];
  const orderShipmentPerm = [staffAuth, requirePermission('order.update_shipment')];

  router.put('/orders/:id/status', ...orderStatusPerm, csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid order ID', 400, 'INVALID_ID');
      const input = orderStatusSchema.parse(req.body);
      const updated = await withAuditedMutation(req, {
        action: 'order.status.update', entity: 'order', entityId: req.params.id,
        diff: { targetStatus: input.status },
      }, async (session) => {
        const order = await Order.findOne({ _id: req.params.id, __v: input.__v }).session(session);
        if (!order) return null;
        const allowed = TRANSITION_MAP[order.status];
        if (!allowed || !allowed.includes(input.status)) throw new AppError(`Cannot transition from ${order.status} to ${input.status}`, 400, 'INVALID_TRANSITION');
        order.status = input.status;
        order.statusHistory.push({ status: input.status, at: new Date(), by: req.staff.sub, note: input.note || undefined });
        if (input.status === 'delivered' && order.shipment) order.shipment.deliveredAt = new Date();
        order.__v += 1;
        await order.save({ session, validateModifiedOnly: true });
        return order;
      });
      if (!updated) return fail(res, 'Order changed; reload before updating', 409, 'VERSION_CONFLICT');
      // Customer email after the change is committed; a mail failure is logged and never fails the update.
      notifyOrderStatus(env, updated._id).catch(() => {});
      return success(res, { _id: updated._id, status: updated.status, statusHistory: updated.statusHistory, __v: updated.__v });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid order status input', 400, 'VALIDATION_ERROR');
      if (error.code === 'INVALID_TRANSITION') return fail(res, error.message, 400, 'INVALID_TRANSITION');
      next(error);
    }
  });

  const shipmentSchema = z.object({
    carrier: z.string().trim().max(120).optional(),
    trackingNo: z.string().trim().max(120).optional(),
    trackingUrl: z.string().url().max(500).optional().or(z.literal('')),
    __v: z.number().int().min(0),
  }).strict();

  router.put('/orders/:id/shipment', ...orderShipmentPerm, csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid order ID', 400, 'INVALID_ID');
      const input = shipmentSchema.parse(req.body);
      let trackingAdded = false;
      const updated = await withAuditedMutation(req, {
        action: 'order.shipment.update', entity: 'order', entityId: req.params.id,
        diff: { fields: Object.keys(input).filter((key) => key !== '__v') },
      }, async (session) => {
        const order = await Order.findOne({ _id: req.params.id, __v: input.__v }).session(session);
        if (!order) return null;
        if (!order.shipment) order.shipment = {};
        trackingAdded = Boolean(input.trackingNo) && input.trackingNo !== order.shipment.trackingNo;
        if (trackingAdded && !order.shipment.shippedAt) order.shipment.shippedAt = new Date();
        if (input.carrier !== undefined) order.shipment.carrier = input.carrier;
        if (input.trackingNo !== undefined) order.shipment.trackingNo = input.trackingNo;
        if (input.trackingUrl !== undefined) order.shipment.trackingUrl = input.trackingUrl || undefined;
        order.markModified('shipment');
        order.__v += 1;
        await order.save({ session, validateModifiedOnly: true });
        return order;
      });
      if (!updated) return fail(res, 'Order changed; reload before updating', 409, 'VERSION_CONFLICT');
      if (trackingAdded) notifyShipment(env, updated._id).catch(() => {});
      return success(res, { _id: updated._id, shipment: updated.shipment, __v: updated.__v });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid shipment details', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter, PAGE_SIZE, MAX_PAGE_SIZE };
