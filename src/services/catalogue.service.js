const Product = require('../models/Product');
const { canPreviewDrafts } = require('../config/environment');

function publicProductFilter(env) {
  return canPreviewDrafts(env)
    ? { archivedAt: null, isActive: { $ne: false } }
    : { status: 'published', isActive: true, archivedAt: null, verification: 'verified', priceVerification: 'verified', pricePaise: { $gt: 0 } };
}

async function activeProductFilter(env) {
  const ids = await require('../models/Category').distinct('_id', { status: 'active', archivedAt: null });
  return { ...publicProductFilter(env), category: { $in: ids } };
}

async function applyPublicCategoryStats(categories, env) {
  if (canPreviewDrafts(env) || categories.length === 0) return;

  const stats = await Product.aggregate([
    { $match: { ...publicProductFilter(env), category: { $in: categories.map((category) => category._id) } } },
    { $group: {
      _id: '$category',
      productCount: { $sum: 1 },
      minPricePaise: { $min: { $cond: [{ $eq: ['$priceVerification', 'verified'] }, '$pricePaise', null] } },
    } },
  ]);
  const byCategory = new Map(stats.map(({ _id, ...values }) => [String(_id), values]));
  for (const category of categories) {
    category.stats = byCategory.get(String(category._id)) || { productCount: 0, minPricePaise: null };
  }
}

module.exports = { activeProductFilter, publicProductFilter, applyPublicCategoryStats };
