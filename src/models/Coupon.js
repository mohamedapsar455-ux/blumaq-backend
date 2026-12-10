const mongoose = require('mongoose');

const couponSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, uppercase: true, trim: true },
    title: String,
    discountType: { type: String, enum: ['flat', 'percentage'], required: true },
    value: { type: Number, required: true, min: 0 },
    minOrderPaise: { type: Number, default: 0 },
    maxDiscountPaise: Number,
    startsAt: Date,
    expiresAt: Date,
    usageLimit: Number,
    perCustomerLimit: { type: Number, default: 1 },
    usedCount: { type: Number, default: 0 },
    applicableProducts: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Product' }],
    applicableCategories: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Category' }],
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    archivedAt: Date,
  },
  { timestamps: true, collection: 'coupons' },
);

couponSchema.index({ code: 1 }, { unique: true });

module.exports = mongoose.model('Coupon', couponSchema);
