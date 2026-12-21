const mongoose = require('mongoose');

const ASSET_TYPES = [
  'product_image',
  'product_thumbnail',
  'category_image',
  'banner',
  'collection',
  'lifestyle',
  'promo',
  'blog',
  'employee',
  'customer_avatar',
  'seo',
  'logo_header',
  'logo_footer',
  'favicon',
  'loading_gif',
  'app_logo',
  'video',
  'video_thumbnail',
  'decorative',
  'other',
];

const variantSchema = new mongoose.Schema(
  {
    name: { type: String, enum: ['s', 'm', 'l', 'original'], required: true },
    fileId: { type: mongoose.Schema.Types.ObjectId, required: true },
    width: Number,
    height: Number,
    size: Number,
    format: String,
    cloudinaryUrl: String,
  },
  { _id: false },
);

const usageSchema = new mongoose.Schema(
  {
    model: { type: String, required: true },
    docId: { type: mongoose.Schema.Types.ObjectId, required: true },
    field: { type: String, required: true },
  },
  { _id: false },
);

const assetSchema = new mongoose.Schema(
  {
    fileId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    storageProvider: { type: String, enum: ['gridfs', 'cloudinary'], default: 'gridfs' },
    cloudinaryPublicId: String,
    cloudinaryResourceType: { type: String, enum: ['image', 'video', 'raw'] },
    cloudinaryUrl: String,
    filename: { type: String, required: true },
    originalFilename: { type: String },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    width: Number,
    height: Number,
    durationSec: Number,
    assetType: { type: String, enum: ASSET_TYPES, required: true },
    variants: [variantSchema],
    originalPath: String,
    alt: { type: String, trim: true },
    checksum: { type: String, required: true },
    visibility: { type: String, enum: ['public', 'private'], default: 'public' },
    status: {
      type: String,
      enum: ['active', 'unmapped', 'pending_delete'],
      default: 'active',
    },
    usage: [usageSchema],
    uploadedBy: { type: String },
  },
  { timestamps: true, collection: 'assets' },
);

assetSchema.index({ checksum: 1 });
assetSchema.index({ assetType: 1, status: 1 });
assetSchema.index({ originalPath: 1 }, { sparse: true });

module.exports = mongoose.model('Asset', assetSchema);
module.exports.ASSET_TYPES = ASSET_TYPES;
