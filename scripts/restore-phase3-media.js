const mongoose = require('mongoose');
const Category = require('../src/models/Category');
const Product = require('../src/models/Product');
const Asset = require('../src/models/Asset');
const HomepageSection = require('../src/models/HomepageSection');
const MigrationMap = require('../src/models/MigrationMap');
const { loadEnv } = require('../src/config/environment');

const sections = {
  bento: {},
  stories: { bridal: 'b:bridal-hero' },
  promo_duo: { bridal: 'b:bridal-hero', everyday: 'b:model-blue3', shopFallback: 'b:cut', custom: 'b:custom' },
  posters: {
    bridal: 'b:bridal-blue',
    everyday: 'b:model-red2',
    temple: 'b:jhumka-hero',
    signature: 'b:model-blue',
    hands: 'b:hands-blue',
    gift: 'b:earrings-black',
    categoryNew: 'b:model-blue',
    categorySignature: 'b:custom',
  },
  promise_band: { gem: 'c:dia-2' },
  store_block: { store: 'b:model-red' },
  promo_strip: { bridal: 'b:bridal-hero', jhumkas: 'b:jhumka-hero' },
};

async function restoreMedia() {
  const featured = {
    rings: ['BD-R01', 'BD-R02'], earrings: ['BD-E01', 'BD-E02'],
    jhumkas: ['BD-J01', 'BD-J02'], necklaces: ['BD-N01', 'BD-N02'],
    pendants: ['BD-P01', 'BD-P02'], bangles: ['BD-BG01', 'BD-BG02'],
    bracelets: ['BD-BR01', 'BD-BR02'], nosepins: ['BD-NP01', 'BD-NP02'],
  };
  const products = await Product.find({ sku: { $in: Object.values(featured).flat() } }).select('sku').lean();
  const productIds = new Map(products.map((product) => [product.sku, product._id]));
  const keys = [...new Set(Object.values(sections).flatMap(Object.values))];
  const sourceKeys = keys.map((key) => `asset:${key}`);
  const entries = await MigrationMap.find({
    source: 'static', targetModel: 'Asset', sourceKey: { $in: sourceKeys },
  }).lean();
  const assets = await Asset.find({
    _id: { $in: entries.map((entry) => entry.targetId) },
    status: { $ne: 'pending_delete' },
  }).select('_id').lean();
  const existingIds = new Set(assets.map((asset) => String(asset._id)));
  const byKey = new Map(entries
    .filter((entry) => existingIds.has(String(entry.targetId)))
    .map((entry) => [entry.sourceKey, entry.targetId]));
  const missing = sourceKeys.filter((key) => !byKey.has(key));
  if (missing.length) throw new Error(`Missing migrated assets: ${missing.join(', ')}`);

  const reelKeys = { pendants: 'reel-diamond', bangles: 'reel-bridal', bracelets: 'reel-diamond', nosepins: 'reel-diamond' };
  const reels = await HomepageSection.findOne({ key: 'reels' }).populate('videos.video', 'filename');
  for (const [slug, reel] of Object.entries(reelKeys)) {
    const video = reels?.videos.find((entry) => entry.video?.filename === `${reel}.mp4`)?.video;
    if (video) await Category.updateOne({ slug, reelVideo: null }, { $set: { reelVideo: video._id } });
  }

  for (const [slug, skus] of Object.entries(featured)) {
    const ids = skus.map((sku) => productIds.get(sku));
    if (ids.includes(undefined)) throw new Error(`Missing featured products for ${slug}`);
    await Category.updateOne({ slug, 'featuredProducts.0': { $exists: false } }, { $set: { featuredProducts: ids } });
  }

  for (const [key, mapping] of Object.entries(sections)) {
    const section = await HomepageSection.findOne({ key }).select('media items');
    if (!section) throw new Error(`Missing homepage section: ${key}`);
    for (const [slot, sourceKey] of Object.entries(mapping)) {
      if (!section.media.has(slot)) section.media.set(slot, byKey.get(`asset:${sourceKey}`));
    }
    if (key === 'bento' && !section.items.length) {
      section.items = ['rings', 'earrings', 'necklaces', 'jhumkas', 'bangles', 'bracelets', 'pendants', 'nosepins']
        .map((slug) => ({ slug }));
    }
    const changed = section.isModified();
    if (changed) await section.save();
    console.log(`${key}: ${changed ? 'media references updated' : 'already configured'}`);
  }
}

async function main() {
  require('dotenv').config({ path: require('path').join(__dirname, '../.env'), quiet: true });
  const env = loadEnv();
  if (env.NODE_ENV !== 'development' || env.MONGODB_DB_NAME !== 'blumaq_dev') {
    throw new Error('Expected development configuration for blumaq_dev');
  }
  await mongoose.connect(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME, serverSelectionTimeoutMS: 12000 });
  try {
    await restoreMedia();
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message.replace(/mongodb(?:\+srv)?:\/\/[^\s]+/gi, '[redacted MongoDB URI]'));
    process.exitCode = 1;
  });
}

module.exports = { restoreMedia };
