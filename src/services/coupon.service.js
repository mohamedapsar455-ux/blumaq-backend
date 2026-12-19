const Coupon = require('../models/Coupon');
const Order = require('../models/Order');

/*
 * Coupon rules (one coupon per order, never stacked):
 * - flat: `value` is the discount in paise; percentage: `value` is a percent (0–100).
 * - The discount applies to the eligible lines' GST-inclusive total. When the coupon lists products or
 *   categories, a line is eligible if its product OR its category is listed; otherwise every line is.
 * - `minOrderPaise` is checked against the whole cart; the discount is capped by `maxDiscountPaise`
 *   and by the eligible total, and rounded down to whole rupees.
 * - `usageLimit` counts placed orders; `perCustomerLimit` counts placed (not cancelled) orders per mobile number.
 */
const rupeesFloor = (paise) => Math.max(0, Math.floor(paise / 100) * 100);
const normalizeCode = (code) => String(code || '').trim().toUpperCase();

function liveFilter(now = new Date()) {
  return {
    status: 'active',
    archivedAt: null,
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
    ],
  };
}

const formatRupees = (paise) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;

function describe(coupon) {
  const off = coupon.discountType === 'percentage'
    ? `${coupon.value}% off${coupon.maxDiscountPaise ? ` (up to ${formatRupees(coupon.maxDiscountPaise)})` : ''}`
    : `${formatRupees(coupon.value)} off`;
  return coupon.minOrderPaise > 0 ? `${off} on orders above ${formatRupees(coupon.minOrderPaise)}` : off;
}

function publicCoupon(coupon) {
  return {
    code: coupon.code, title: coupon.title || '', description: describe(coupon),
    discountType: coupon.discountType, value: coupon.value, minOrderPaise: coupon.minOrderPaise || 0,
    maxDiscountPaise: coupon.maxDiscountPaise ?? null, expiresAt: coupon.expiresAt || null,
  };
}

async function listLiveCoupons() {
  const coupons = await Coupon.find(liveFilter()).sort({ createdAt: -1 }).limit(20).lean();
  return coupons.filter((coupon) => !coupon.usageLimit || (coupon.usedCount || 0) < coupon.usageLimit).map(publicCoupon);
}

/**
 * lines: [{ product: { _id, category }, lineTotalPaise }]. Returns { coupon, discountPaise } or { error }.
 * Pass `phone` to enforce the per-customer limit (known only when the order is placed).
 */
async function evaluateCoupon(code, lines, { phone } = {}) {
  const normalized = normalizeCode(code);
  if (!normalized) return { error: 'Enter a coupon code' };
  const coupon = await Coupon.findOne({ code: normalized, ...liveFilter() }).lean();
  if (!coupon) return { error: 'This coupon code is not valid or has expired' };
  if (coupon.usageLimit && (coupon.usedCount || 0) >= coupon.usageLimit) return { error: 'This coupon has been fully redeemed' };

  const subtotal = lines.reduce((sum, line) => sum + line.lineTotalPaise, 0);
  if (subtotal < (coupon.minOrderPaise || 0)) return { error: `Add items worth ${formatRupees(coupon.minOrderPaise - subtotal)} more to use this coupon` };

  const products = new Set((coupon.applicableProducts || []).map(String));
  const categories = new Set((coupon.applicableCategories || []).map(String));
  const restricted = products.size > 0 || categories.size > 0;
  const eligible = restricted
    ? lines.filter((line) => products.has(String(line.product._id)) || categories.has(String(line.product.category?._id || line.product.category || '')))
    : lines;
  const base = eligible.reduce((sum, line) => sum + line.lineTotalPaise, 0);
  if (base <= 0) return { error: 'This coupon does not apply to the items in your cart' };

  let discount = coupon.discountType === 'percentage' ? Math.floor((base * coupon.value) / 100) : coupon.value;
  if (coupon.maxDiscountPaise > 0) discount = Math.min(discount, coupon.maxDiscountPaise);
  discount = rupeesFloor(Math.min(discount, base));
  if (discount <= 0) return { error: 'This coupon does not reduce the price of your cart' };

  if (phone && coupon.perCustomerLimit) {
    const used = await Order.countDocuments({ 'coupon.code': coupon.code, 'customerSnapshot.phone': phone, status: { $ne: 'cancelled' } });
    if (used >= coupon.perCustomerLimit) return { error: 'You have already used this coupon' };
  }
  return { coupon, discountPaise: discount };
}

/** Counts one use; false if the usage limit was reached in the meantime. */
async function redeemCoupon(coupon) {
  const filter = { _id: coupon._id, status: 'active', archivedAt: null };
  if (coupon.usageLimit) filter.usedCount = { $lt: coupon.usageLimit };
  const result = await Coupon.updateOne(filter, { $inc: { usedCount: 1 } });
  return result.modifiedCount === 1;
}

async function releaseCoupon(coupon) {
  await Coupon.updateOne({ _id: coupon._id, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
}

module.exports = { evaluateCoupon, redeemCoupon, releaseCoupon, listLiveCoupons, normalizeCode, describe };
