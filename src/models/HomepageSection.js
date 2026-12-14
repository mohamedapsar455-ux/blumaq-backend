const mongoose = require('mongoose');

const SECTION_KEYS = [
  'promo_strip',
  'stories',
  'bento',
  'trending',
  'promo_duo',
  'posters',
  'brand_video',
  'customer_content',
  'promise_band',
  'prices',
  'gifts',
  'recommended',
  'usp',
  'know_4cs',
  'reels',
  'store_block',
  'seo_block',
  'our_story',
];

const homepageSectionSchema = new mongoose.Schema(
  {
    key: { type: String, enum: SECTION_KEYS, required: true },
    heading: String,
    kicker: String,
    description: String,
    ctaText: String,
    ctaLink: String,
    rule: mongoose.Schema.Types.Mixed,
    items: [mongoose.Schema.Types.Mixed],
    media: { type: Map, of: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' }, default: {} },
    videos: [
      {
        video: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
        poster: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
        caption: String,
      },
    ],
    enabled: { type: Boolean, default: true },
    order: { type: Number, default: 0 },
  },
  { timestamps: true, collection: 'homepage_sections' },
);

homepageSectionSchema.index({ key: 1 }, { unique: true });

module.exports = mongoose.model('HomepageSection', homepageSectionSchema);
module.exports.SECTION_KEYS = SECTION_KEYS;
