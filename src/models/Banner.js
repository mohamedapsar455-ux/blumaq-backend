const mongoose = require('mongoose');

const BANNER_TYPES = ['hero', 'promo_duo', 'poster', 'education', 'listing', 'campaign'];

const bannerSchema = new mongoose.Schema(
  {
    type: { type: String, enum: BANNER_TYPES, required: true },
    image: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    mobileImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    smallTitle: String,
    bigTitle: String,
    description: String,
    button1: { name: String, link: String },
    button2: { name: String, link: String },
    layout: {
      theme: { type: String, enum: ['navy', 'teal', 'photo'] },
      gemImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
      scatterImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
      objectPosition: String,
    },
    displayOrder: { type: Number, default: 0 },
    published: { type: Boolean, default: false },
    startsAt: Date,
    endsAt: Date,
  },
  { timestamps: true, collection: 'banners' },
);

bannerSchema.index({ type: 1, published: 1, displayOrder: 1 });

module.exports = mongoose.model('Banner', bannerSchema);
module.exports.BANNER_TYPES = BANNER_TYPES;
