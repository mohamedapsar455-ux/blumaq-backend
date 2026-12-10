const mongoose = require('mongoose');

const categorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, lowercase: true, trim: true },
    logo: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    thumbImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    bannerImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    homeImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    lifestyleImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    featuredProducts: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Product' }],
    reelVideo: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    homeTileSize: { type: String, enum: ['normal', 'big', 'tall'], default: 'normal' },
    showOnHome: { type: Boolean, default: true },
    displayOrder: { type: Number, default: 0 },
    // Incremented in the same transaction as product-category assignments so
    // assignment and category archival serialize on the category document.
    relationshipVersion: { type: Number, default: 0, select: false },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    sizeOptions: [String],
    seo: {
      title: String,
      description: String,
      image: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    },
    stats: {
      productCount: { type: Number, default: 0 },
      minPricePaise: { type: Number, default: 0 },
    },
    archivedAt: Date,
    archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
    sourceRef: String,
  },
  { timestamps: true, collection: 'categories' },
);

categorySchema.index({ slug: 1 }, { unique: true });
categorySchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
categorySchema.index({ status: 1, displayOrder: 1 });
categorySchema.index({ showOnHome: 1 });

module.exports = mongoose.model('Category', categorySchema);
