const mongoose = require('mongoose');

const assetId = { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' };
const bannerSlideSchema = new mongoose.Schema({
  enabled: { type: Boolean, default: true },
  displayOrder: { type: Number, min: 0, default: 0 },
  startsAt: Date,
  endsAt: Date,
  desktopImage: assetId,
  tabletImage: assetId,
  mobileImage: assetId,
  popupImage: assetId,
  focalPosition: { type: String, maxlength: 80, default: 'center' },
}, { _id: true, strict: 'throw' });

const trustPointSchema = new mongoose.Schema({
  text: { type: String, required: true, trim: true, maxlength: 80 },
  icon: { type: String, enum: ['certificate', 'sparkles', 'shield', 'design'], required: true },
  displayOrder: { type: Number, min: 0, required: true },
}, { _id: false, strict: 'throw' });

const fieldSchema = new mongoose.Schema({
  key: { type: String, required: true, enum: [
    'productCategory', 'goldPurity', 'goldColour', 'productSize', 'typeGauge', 'diamondSize',
    'sampleDesign', 'budget', 'customerName', 'customerPhone', 'customerEmail', 'requirements',
    'consent', 'payment',
  ] },
  enabled: { type: Boolean, default: true },
  label: { type: String, trim: true, maxlength: 120, default: '' },
  placeholder: { type: String, trim: true, maxlength: 180, default: '' },
  helperText: { type: String, trim: true, maxlength: 400, default: '' },
  required: { type: Boolean, default: false },
  displayOrder: { type: Number, min: 0, default: 0 },
  step: { type: Number, min: 1, max: 9, default: 1 },
  applicableCategorySlugs: [{ type: String, trim: true, lowercase: true, maxlength: 100 }],
  visibleWhen: {
    field: { type: String, enum: ['productCategory', 'diamondType'] },
    values: [{ type: String, trim: true, maxlength: 100 }],
  },
}, { _id: false, strict: 'throw' });

const choiceSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true, maxlength: 80 },
  label: { type: String, required: true, trim: true, maxlength: 100 },
  enabled: { type: Boolean, default: true },
  displayOrder: { type: Number, min: 0, default: 0 },
}, { _id: false, strict: 'throw' });

const sizeRuleSchema = new mongoose.Schema({
  categorySlug: { type: String, required: true, trim: true, lowercase: true, maxlength: 100 },
  field: { type: String, required: true, enum: ['ringSize', 'bangleSize', 'braceletLength'] },
  label: { type: String, required: true, trim: true, maxlength: 100 },
  options: { type: [choiceSchema], default: [] },
}, { _id: false, strict: 'throw' });

const solitaireSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true, maxlength: 40 },
  label: { type: String, required: true, trim: true, maxlength: 80 },
  carat: { type: Number, required: true, min: 0.01, max: 100 },
  approximateMm: { type: Number, required: true, min: 0.1, max: 100 },
  enabled: { type: Boolean, default: true },
  displayOrder: { type: Number, min: 0, default: 0 },
}, { _id: false, strict: 'throw' });

const settingsSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: 'custom_jewellery' },
  tickerConfigured: { type: Boolean, default: false },
  banner: {
    enabled: { type: Boolean, default: false },
    eyebrow: { type: String, trim: true, maxlength: 80, default: '' },
    heading: { type: String, trim: true, maxlength: 160, default: '' },
    highlightWord: { type: String, trim: true, maxlength: 40, default: '' },
    tagline: { type: String, trim: true, maxlength: 200, default: '' },
    description: { type: String, trim: true, maxlength: 600, default: '' },
    ctaText: { type: String, trim: true, maxlength: 80, default: '' },
    ctaColor: { type: String, default: '#c39a5c' },
    backgroundStart: { type: String, default: '#0c1b2f' },
    backgroundEnd: { type: String, default: '#f7efe1' },
    textColor: { type: String, default: '#ffffff' },
    overlayOpacity: { type: Number, min: 0, max: 1, default: 0.12 },
    animationEnabled: { type: Boolean, default: true },
    trustPoints: { type: [trustPointSchema], default: [] },
    slides: { type: [bannerSlideSchema], default: [] },
  },
  form: {
    popupHeading: { type: String, trim: true, maxlength: 160, default: '' },
    subtitle: { type: String, trim: true, maxlength: 400, default: '' },
    steps: [{ key: String, label: String, displayOrder: Number }],
    backText: { type: String, trim: true, maxlength: 60, default: 'Back' },
    nextText: { type: String, trim: true, maxlength: 60, default: 'Next' },
    submitText: { type: String, trim: true, maxlength: 80, default: '' },
    consentText: { type: String, trim: true, maxlength: 1000, default: '' },
    successMessage: { type: String, trim: true, maxlength: 500, default: '' },
    fields: { type: [fieldSchema], default: [] },
  },
  options: {
    purities: { type: [choiceSchema], default: [] },
    goldColours: { type: [choiceSchema], default: [] },
    sizeRules: { type: [sizeRuleSchema], default: [] },
    typeGauge: { type: [choiceSchema], default: [] },
    diamondTypes: { type: [choiceSchema], default: [] },
    solitaireSizes: { type: [solitaireSchema], default: [] },
    budget: {
      enabled: { type: Boolean, default: false },
      minPaise: { type: Number, min: 0, default: 0 },
      maxPaise: { type: Number, min: 0, default: 0 },
      defaultPaise: { type: Number, min: 0, default: 0 },
      stepPaise: { type: Number, min: 0, default: 0 },
    },
    advance: {
      enabled: { type: Boolean, default: false },
      type: { type: String, enum: ['percentage', 'fixed'], default: 'percentage' },
      percentage: { type: Number, min: 0, max: 100, default: 0 },
      amountPaise: { type: Number, min: 0, default: 0 },
    },
    maxUploadBytes: { type: Number, min: 1, max: 10 * 1024 * 1024, default: 5 * 1024 * 1024 },
    maxFileCount: { type: Number, min: 1, max: 10, default: 5 },
    draftExpiryHours: { type: Number, min: 1, max: 720, default: 24 },
  },
  guide: {
    enabled: { type: Boolean, default: false },
    buttonText: { type: String, trim: true, maxlength: 60, default: 'Guide' },
    images: [{ image: assetId, caption: { type: String, trim: true, maxlength: 160, default: '' }, displayOrder: { type: Number, min: 0, default: 0 } }],
  },
  ticker: {
    enabled: { type: Boolean, default: false },
    intervalMs: { type: Number, min: 2000, max: 15000, default: 4000 },
    messages: [{ text: { type: String, trim: true, required: true, maxlength: 180 }, enabled: { type: Boolean, default: true }, displayOrder: { type: Number, min: 0, default: 0 } }],
  },
}, { timestamps: true, collection: 'custom_order_settings', optimisticConcurrency: true, strict: 'throw' });

module.exports = mongoose.model('CustomOrderSettings', settingsSchema);
