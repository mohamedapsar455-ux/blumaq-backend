const mongoose = require('mongoose');

const orderItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    sku: String,
    name: String,
    image: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    purity: String,
    colour: String,
    diamondQuality: String,
    size: String,
    qty: { type: Number, min: 1 },
    unitPricePaise: Number,
    priceBreakdown: {
      gold: Number,
      diamond: Number,
      va: Number,
      huid: Number,
      cert: Number,
      extras: Number,
    },
    discountPaise: { type: Number, default: 0 },
    taxPercent: Number,
    taxPaise: Number,
    shippingPaise: { type: Number, default: 0 },
    lineTotalPaise: Number,
  },
  { _id: false },
);

const ORDER_STATUSES = [
  'pending',
  'confirmed',
  'processing',
  'out_for_delivery',
  'delivered',
  'cancelled',
  'returned',
];

const orderSchema = new mongoose.Schema(
  {
    orderNo: { type: String, required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    customerSnapshot: {
      name: String,
      email: String,
      phone: String,
    },
    // Guest checkout PAN is retained only as an HMAC, matching customer account storage.
    panHash: { type: String, select: false },
    shippingAddress: { type: mongoose.Schema.Types.Mixed },
    billingAddress: { type: mongoose.Schema.Types.Mixed },
    storePickup: { type: Boolean, default: false },
    items: [orderItemSchema],
    coupon: {
      code: String,
      discountPaise: Number,
    },
    giftMessage: {
      to: String,
      message: String,
      from: String,
    },
    totals: {
      subtotal: Number,
      discount: Number,
      tax: Number,
      shipping: Number,
      grandTotal: Number,
    },
    currency: { type: String, default: 'INR' },
    paymentMethod: String,
    paymentStatus: {
      type: String,
      // pending: saved before payment · cancelled: customer closed checkout without paying (order kept for admins).
      enum: ['pending', 'paid', 'failed', 'cancelled', 'refunded', 'partially_refunded'],
      default: 'pending',
    },
    status: { type: String, enum: ORDER_STATUSES, default: 'pending' },
    statusHistory: [
      {
        status: { type: String, enum: ORDER_STATUSES },
        at: { type: Date, default: Date.now },
        by: { type: mongoose.Schema.Types.ObjectId },
        note: String,
      },
    ],
    shipment: {
      carrier: String,
      trackingNo: String,
      trackingUrl: String,
      shippedAt: Date,
      deliveredAt: Date,
    },
    invoice: {
      number: String,
      assetId: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
      issuedAt: Date,
    },
    idempotencyKey: String,
    legacyId: String,
  },
  { timestamps: true, collection: 'orders' },
);

orderSchema.index({ orderNo: 1 }, { unique: true });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ user: 1, createdAt: -1 });
orderSchema.index({ status: 1 });
orderSchema.index({ paymentStatus: 1 });
orderSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('Order', orderSchema);
module.exports.ORDER_STATUSES = ORDER_STATUSES;
