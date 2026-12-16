const Tag = require('../models/Tag');
const { AppError } = require('../utils/AppError');

// The tags products used before tags became admin-managed; created once so existing products keep working.
const DEFAULT_TAGS = ['Bestseller', 'New', 'Bridal', 'Signature', 'Gift', 'For Him'];
const NAME_COLLATION = { locale: 'en', strength: 2 };

function tagSlug(name) {
  return name.normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'tag';
}

let defaultsReady = null;
function ensureDefaultTags() {
  defaultsReady ??= Tag.bulkWrite(DEFAULT_TAGS.map((name, displayOrder) => ({
    updateOne: { filter: { slug: tagSlug(name) }, update: { $setOnInsert: { name, slug: tagSlug(name), displayOrder } }, upsert: true },
  })), { ordered: false }).catch((error) => {
    defaultsReady = null;
    if (error.code !== 11000) throw error;
  });
  return defaultsReady;
}

// Maps submitted tag names to the stored spelling of active tags; rejects unknown ones.
async function resolveTagNames(names, session) {
  if (!names?.length) return [];
  await ensureDefaultTags();
  const wanted = [...new Set(names.map((name) => String(name).trim()).filter(Boolean))];
  const found = await Tag.find({ name: { $in: wanted }, status: 'active', archivedAt: null })
    .collation(NAME_COLLATION).select('name').session(session || null).lean();
  const byKey = new Map(found.map(({ name }) => [name.toLowerCase(), name]));
  const missing = wanted.filter((name) => !byKey.has(name.toLowerCase()));
  if (missing.length) throw new AppError(`Unknown or inactive tag: ${missing.join(', ')}`, 400, 'INVALID_TAG');
  return [...new Set(wanted.map((name) => byKey.get(name.toLowerCase())))];
}

module.exports = { DEFAULT_TAGS, NAME_COLLATION, tagSlug, ensureDefaultTags, resolveTagNames };
