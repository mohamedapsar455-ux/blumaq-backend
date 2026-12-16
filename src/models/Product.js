const mongoose = require('mongoose');

const imageSchema = new mongoose.Schema(
  {
    asset: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset', required: true },
    order: { type: Number, default: 0 },
    alt: String,
  },
  { _id: false },
);

const purityOptionSchema = new mongoose.Schema(
  { karat: { type: Number, required: true }, enabled: { type: Boolean, default: true } },
  { _id: false },
);

const extraChargeSchema = new mongoose.Schema(
  {
    label: { type: String, required: true },
    amountPaise: { type: Number, required: true },
    approved: { type: Boolean, default: false },
  },
  { _id: false },
);

const priceChartRowSchema = new mongoose.Schema(
  {
    component: { type: String, required: true, trim: true, maxlength: 100 },
    kind: { type: String, enum: ['gold', 'charge', 'discount'], required: true },
    weightG: mongoose.Schema.Types.Decimal128,
    valuePaise: { type: Number, min: 0 },
  },
  { _id: false },
);

const TAGS = ['Bestseller', 'New', 'Bridal', 'Signature', 'Gift', 'For Him'];
const METAL_COLOURS = ['yellow', 'rose', 'white'];
const KARATS = [14, 18, 22, 24];
const DIAMOND_QUALITIES = ['GH-SI', 'EF-VVS'];
const STATUS = ['draft', 'published', 'archived'];
const VERIFICATION = ['pending', 'verified'];

const productSchema = new mongoose.Schema(
  {
    sku: { type: String, required: true, uppercase: true, trim: true },
    slug: { type: String, required: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    descriptionHtml: String,
    shortDescription: String,
    category: { type: mongoose.Schema.Types.ObjectId, ref: 'Category', required: true, index: true },
    brand: { type: mongoose.Schema.Types.ObjectId, ref: 'Brand' },
    // Names of admin-managed tags (see models/Tag.js); validated against active tags on save.
    tags: [{ type: String, trim: true, maxlength: 60 }],
    isBridal: { type: Boolean, default: false },
    metalLabel: String,
    metalColour: { type: String, enum: METAL_COLOURS },

    goldKarat: { type: Number, enum: KARATS },
    grossWeightG: mongoose.Schema.Types.Decimal128,
    goldWeightG: mongoose.Schema.Types.Decimal128,
    wastagePercent: { type: Number, min: 0, max: 100 },
    makingChargePerG: mongoose.Schema.Types.Decimal128,
    goldRatePerG: mongoose.Schema.Types.Decimal128,
    goldPricePaise: Number,
    totalGramWeight: mongoose.Schema.Types.Decimal128,

    diamondCarat: mongoose.Schema.Types.Decimal128,
    diamondRatePerCt: mongoose.Schema.Types.Decimal128,
    diamondWeightCt: mongoose.Schema.Types.Decimal128,
    diamondPricePaise: Number,
    diamondPcs: Number,
    clarity: String,
    color: String,

    metalPurity: String,
    vaCharges: {
      type: { type: String, enum: ['flat', 'percent'] },
      value: Number,
    },
    huidChargesPaise: Number,
    certificationChargesPaise: Number,
    netWeightG: mongoose.Schema.Types.Decimal128,
    extraCharges: [extraChargeSchema],
    priceChart: { type: [priceChartRowSchema], default: [] },

    taxPercent: { type: Number, default: 3 },
    discount: {
      type: { type: String, enum: ['flat', 'percentage'] },
      value: Number,
    },
    minOrderQty: { type: Number, default: 1, min: 1 },
    shippingCostPaise: { type: Number, default: 0 },
    shippingMultiplyQty: { type: Boolean, default: false },

    pricingMode: { type: String, enum: ['computed', 'override'], default: 'computed' },
    priceOverridePaise: Number,
    compareAtPaise: Number,
    pricePaise: { type: Number, default: 0 },
    priceComputedAt: Date,

    purityOptions: [purityOptionSchema],
    diamondQualityOptions: [{ type: String, enum: DIAMOND_QUALITIES }],
    metalColourOptions: [{ type: String, enum: METAL_COLOURS }],
    sizeOptions: [String],

    images: [imageSchema],
    thumbnail: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    youtubeUrl: String,
    videoAsset: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },

    metaTitle: String,
    metaDescription: String,
    metaImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },

    status: { type: String, enum: STATUS, default: 'draft' },
    isActive: { type: Boolean, default: true },
    verification: { type: String, enum: VERIFICATION, default: 'pending' },
    priceVerification: { type: String, enum: VERIFICATION, default: 'pending' },
    stock: {
      mode: { type: String, enum: ['made_to_order', 'tracked'], default: 'made_to_order' },
      qty: { type: Number, default: 0 },
    },
    availableInStore: { type: Boolean, default: false },
    publishedAt: Date,

    sourceRef: String,
    legacyId: String,
    archivedAt: Date,
    archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  },
  { timestamps: true, collection: 'products' },
);

productSchema.index({ sku: 1 }, { unique: true });
productSchema.index({ slug: 1 }, { unique: true });
productSchema.index({ category: 1, status: 1, isActive: 1 });
productSchema.index({ tags: 1 });
productSchema.index({ pricePaise: 1 });
productSchema.index(
  { name: 'text', sku: 'text', metalLabel: 'text', tags: 'text' },
  { weights: { name: 10, sku: 8, metalLabel: 2, tags: 2 }, name: 'product_text' },
);

module.exports = mongoose.model('Product', productSchema);
module.exports.TAGS = TAGS;
module.exports.METAL_COLOURS = METAL_COLOURS;
module.exports.KARATS = KARATS;
module.exports.DIAMOND_QUALITIES = DIAMOND_QUALITIES;
