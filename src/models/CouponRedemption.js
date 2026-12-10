const mongoose = require('mongoose');

const couponRedemptionSchema = new mongoose.Schema(
  {
    coupon: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon', required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    at: { type: Date, default: Date.now },
  },
  { collection: 'coupon_redemptions' },
);

couponRedemptionSchema.index({ coupon: 1, user: 1 });

module.exports = mongoose.model('CouponRedemption', couponRedemptionSchema);
