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
  'our_story',
  'offer_popup',
  'promise_band',
  'prices',
  'gifts',
  'recommended',
  'usp',
  'know_4cs',
  'reels',
  'store_block',
  'seo_block',
];

const homepageSectionSchema = new mongoose.Schema(
  {
    key: { type: String, enum: SECTION_KEYS, required: true },
    reelsHeading: { type: String, trim: true, maxlength: 100 },
    reelsDescription: { type: String, trim: true, maxlength: 500 },
    heading: String,
    kicker: String,
    description: String,
    ctaText: String,
    ctaLink: String,
    delaySeconds: { type: Number, min: 0, max: 3600 },
    startsAt: Date,
    endsAt: Date,
    rule: mongoose.Schema.Types.Mixed,
    items: [mongoose.Schema.Types.Mixed],
    media: { type: Map, of: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' }, default: {} },
    videos: [
      {
        video: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
        poster: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
        // Set instead of `video` when the reel is an Instagram post shown through Instagram's embed.
        instagramUrl: { type: String, trim: true, maxlength: 300 },
        caption: String,
        heading: { type: String, trim: true, maxlength: 100 },
        content: { type: String, trim: true, maxlength: 500 },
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
