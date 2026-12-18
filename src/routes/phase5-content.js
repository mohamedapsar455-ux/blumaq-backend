const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const Banner = require('../models/Banner');
const Announcement = require('../models/Announcement');
const HomepageSection = require('../models/HomepageSection');
const customerContentDefaults = require('../config/customer-content-defaults');
const Asset = require('../models/Asset');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation, writeAuditEvent } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');

const bannerTypes = ['hero', 'promo_duo', 'poster', 'education', 'listing', 'campaign'];
const colors = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const objectId = z.string().refine((value) => mongoose.Types.ObjectId.isValid(value), 'Invalid asset ID');
const brandVideoUpdate = z.object({ video: objectId, version: z.number().int().min(0).nullable() }).strict();
const brandVideoFilter = { assetType: 'video', status: 'active', visibility: 'public', mimeType: { $in: ['video/mp4', 'video/webm'] } };
const reelPosterFilter = { assetType: 'video_thumbnail', status: 'active', visibility: 'public', mimeType: /^image\// };
const httpsLink = z.url({ protocol: /^https$/ }).max(500);
// Accepts instagram.com post/reel links (with or without query strings) and stores one canonical form.
const INSTAGRAM_REEL = /^https:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9_.]+\/)?(reels?|p|tv)\/([A-Za-z0-9_-]{5,40})\/?(?:[?#].*)?$/;
const instagramReelUrl = z.string().trim().max(300).regex(INSTAGRAM_REEL).transform((url) => {
  const [, kind, code] = url.match(INSTAGRAM_REEL);
  return `https://www.instagram.com/${kind === 'reels' ? 'reel' : kind}/${code}/`;
});
const customerContentUpdate = z.object({
  reviewsUrl: httpsLink,
  writeReviewUrl: httpsLink,
  instagramUrl: httpsLink,
  faq: z.array(z.object({ question: z.string().trim().min(1).max(180), answer: z.string().trim().min(1).max(2000) }).strict()).min(1).max(30),
  reelsHeading: z.string().trim().min(1).max(100).optional(),
  reelsDescription: z.string().trim().max(500).optional(),
  videos: z.array(z.object({
    video: objectId.optional(),
    instagramUrl: instagramReelUrl.optional(),
    poster: objectId.optional(),
    caption: z.string().trim().min(1).max(160),
    heading: z.string().trim().max(100).optional(),
    content: z.string().trim().max(500).optional(),
  }).strict().refine((reel) => Boolean(reel.video) !== Boolean(reel.instagramUrl), 'Each reel needs either an uploaded video or an Instagram link')).min(1).max(12),
  version: z.number().int().min(0).nullable(),
}).strict();
const optionalText = (max) => z.string().trim().max(max).transform(escapeHtml).optional();
const buttonSchema = z.object({ name: z.string().trim().max(80), link: z.string().trim().max(500) }).strict();
const layoutSchema = z.object({
  theme: z.enum(['navy', 'teal', 'photo']).optional(),
  gemImage: objectId.optional(),
  scatterImage: objectId.optional(),
  objectPosition: z.string().trim().max(80).optional(),
}).strict();
const bannerFields = {
  type: z.enum(bannerTypes), image: objectId.optional(), mobileImage: objectId.optional(),
  smallTitle: optionalText(120), bigTitle: optionalText(180), description: optionalText(1000),
  button1: buttonSchema.optional(), button2: buttonSchema.optional(), layout: layoutSchema.optional(),
  displayOrder: z.number().int().min(0).max(100).optional(),
  startsAt: z.coerce.date().optional(), endsAt: z.coerce.date().optional(),
};
const bannerCreate = z.object(bannerFields).strict();
const bannerUpdate = z.object({ ...Object.fromEntries(Object.entries(bannerFields).map(([key, value]) => [key, value.optional()])), version: z.number().int().min(0) }).strict();
const bannerPublicationUpdate = z.object({ published: z.boolean(), version: z.number().int().min(0) }).strict();
const offerPopupUpdate = z.object({
  // Image-only popup: desktop (landscape) and mobile (portrait) images plus a redirect link.
  image: objectId.nullable(),
  mobileImage: objectId.nullable().optional().default(null),
  heading: z.string().trim().max(120).optional().default(''),
  description: z.string().trim().max(500).optional().default(''),
  ctaText: z.string().trim().max(80).optional().default(''),
  ctaLink: z.string().trim().max(500),
  enabled: z.boolean(),
  delaySeconds: z.number().int().min(0).max(3600).optional().default(3),
  startsAt: z.coerce.date().nullable().optional().default(null),
  endsAt: z.coerce.date().nullable().optional().default(null),
  version: z.number().int().min(0).nullable(),
}).strict();const announcementCreate = z.object({
  text: z.string().trim().min(1).max(200), backgroundColor: colors.optional(), textColor: colors.optional(),
  status: z.enum(['active', 'inactive']).optional(),
}).strict();
const announcementUpdate = z.object({
  text: z.string().trim().min(1).max(200).optional(), backgroundColor: colors.optional(), textColor: colors.optional(),
  status: z.enum(['active', 'inactive']).optional(), version: z.number().int().min(0),
}).strict();
const pageQuery = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20), type: z.enum(bannerTypes).optional(), published: z.enum(['true', 'false']).optional(), q: z.string().trim().max(100).optional() }).strict();
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function safeLink(value) {
  if (!value || /[\u0000-\u001f\\]/.test(value)) return false;
  if (value.startsWith('/') && !value.startsWith('//')) return true;
  if (value.startsWith('#')) return true;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}

async function validateBannerAssets(data, session) {
  const assetIds = [data.image, data.mobileImage, data.layout?.gemImage, data.layout?.scatterImage].filter(Boolean);
  if (!assetIds.length) return;
  const uniqueIds = [...new Set(assetIds.map(String))];
  if (uniqueIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) throw new AppError('Invalid banner image reference', 400, 'INVALID_ASSET');
  const found = await Asset.find({ _id: { $in: uniqueIds }, assetType: 'banner', status: 'active', visibility: 'public', mimeType: /^image\// }).session(session).select('_id').lean();
  if (found.length !== uniqueIds.length) throw new AppError('Select active public banner images', 400, 'INVALID_ASSET');
}

async function syncBannerAssetUsage(previous, next, bannerId, session) {
  const refs = (document) => [document.image, document.mobileImage, document.layout?.gemImage, document.layout?.scatterImage].filter(Boolean).map(String);
  const oldIds = new Set(refs(previous || {}));
  const newIds = new Set(refs(next || {}));
  for (const id of oldIds) if (!newIds.has(id)) await Asset.updateOne({ _id: id }, { $pull: { usage: { model: 'Banner', docId: bannerId } } }, { session });
  for (const id of newIds) if (!oldIds.has(id)) await Asset.updateOne({ _id: id }, { $addToSet: { usage: { model: 'Banner', docId: bannerId, field: 'image' } } }, { session });
}

const slots = {
  promo_strip: ['bridal', 'jhumkas', 'logo', 'reelIcon'],
  stories: ['bridal'],
  promo_duo: ['bridal', 'everyday', 'shopFallback', 'custom', 'shop'],
  posters: ['bridal', 'everyday', 'temple', 'signature', 'hands', 'gift', 'pendants', 'categoryNew', 'categorySignature'],
  promise_band: ['gem'],
  store_block: ['store', 'contact'],
  know_4cs: ['card1', 'card2', 'card3', 'card4'],
  brand_video: ['cover'],
};

// Homepage "Our curated collections" carousel. Until an admin saves a list, the storefront shows these
// original cards, each using its image from the posters section's fixed slots.
const LEGACY_COLLECTIONS = [
  { slot: 'bridal', link: '/shop?tag=Bridal', kicker: 'Bridal', title: 'The wedding vault' },
  { slot: 'everyday', link: '/category/pendants', kicker: 'Everyday', title: 'Office to evening' },
  { slot: 'temple', link: '/category/jhumkas', kicker: 'Temple', title: 'Diamond jhumkas' },
  { slot: 'signature', link: '/shop?tag=Signature', kicker: 'Signature', title: 'Blumaq originals' },
  { slot: 'hands', link: '/category/rings', kicker: 'Hands', title: 'Rings & bracelets' },
  { slot: 'gift', link: '/shop?tag=Gift', kicker: 'Gifting', title: 'Little luxuries' },
  { slot: 'pendants', link: '/category/pendants', kicker: 'Pendants', title: 'Light & lovely' },
];
const LEGACY_SLOTS = LEGACY_COLLECTIONS.map(({ slot }) => slot);
// A card needs its own uploaded image, except an original card that keeps its built-in picture (slot).
const collectionItem = z.object({
  image: objectId.nullable().optional(),
  slot: z.enum(LEGACY_SLOTS).optional(),
  kicker: z.string().trim().max(40).default(''),
  title: z.string().trim().min(1).max(80),
  link: z.string().trim().max(500).refine(safeLink, 'Use a site path like /shop or an https:// link'),
}).strict().refine((item) => item.image || item.slot, 'Each collection card needs an image');
const collectionsUpdate = z.object({ items: z.array(collectionItem).min(1).max(20), version: z.number().int().nonnegative().nullable() }).strict();
const mediaValue = (media, field) => (media instanceof Map ? media.get(field) : media?.[field]) || null;
const collectionItems = (doc) => (Array.isArray(doc?.items) && doc.items.length
  ? doc.items.map(({ image, slot, kicker, title, link }) => ({ image: image || (slot ? mediaValue(doc?.media, slot) : null), kicker: kicker || '', title, link, ...(slot ? { slot } : {}) }))
  : LEGACY_COLLECTIONS.map(({ slot, link, kicker, title }) => ({ image: mediaValue(doc?.media, slot), kicker, title, link, slot })));

function registerImages(router, staffAuth, csrf) {
  router.get('/collections', staffAuth, requirePermission('banner.view'), async (_req, res, next) => {
    try {
      const doc = await HomepageSection.findOne({ key: 'posters' }).select('media items __v').lean();
      return success(res, { version: doc ? doc.__v ?? 0 : null, custom: Boolean(doc?.items?.length), items: collectionItems(doc) });
    } catch (error) { next(error); }
  });

  router.put('/collections', staffAuth, requirePermission('banner.update'), csrf.session, async (req, res, next) => {
    try {
      const { items, version } = collectionsUpdate.parse(req.body);
      const doc = await withAuditedMutation(req, { action: 'banner.update', entity: 'homepage_section', diff: { fields: ['items'] } }, async session => {
        const ids = [...new Set(items.filter(({ image }) => image).map(({ image }) => String(image)))];
        // 'lifestyle' covers the original card pictures imported with the site; new uploads are 'banner'.
        const found = await Asset.countDocuments({ _id: { $in: ids }, assetType: { $in: ['banner', 'lifestyle'] }, status: 'active', visibility: 'public', mimeType: /^image\// }).session(session);
        if (found !== ids.length) throw new AppError('Every collection card needs an uploaded image', 400, 'INVALID_ASSET');
        const current = await HomepageSection.findOne({ key: 'posters' }).session(session);
        if ((current ? current.__v ?? 0 : null) !== version) throw new AppError('Collections changed; reload before saving', 409, 'VERSION_CONFLICT');
        const section = current || new HomepageSection({ key: 'posters' });
        const before = new Set((section.items || []).map((item) => item?.image).filter(Boolean).map(String));
        section.items = items;
        section.markModified('items');
        if (current) section.increment();
        await section.save({ session });
        const ref = { model: 'HomepageSection', docId: section._id, field: 'items.image' };
        const after = new Set(ids);
        await Asset.updateMany({ _id: { $in: [...before].filter((id) => !after.has(id)) } }, { $pull: { usage: ref } }, { session });
        await Asset.updateMany({ _id: { $in: ids } }, { $addToSet: { usage: ref } }, { session });
        return section;
      });
      return success(res, { version: doc.__v, items: collectionItems(doc.toObject()) });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Each collection card needs an image, a title (up to 80 characters) and a safe link', 400, 'VALIDATION_ERROR');
      if (error.name === 'VersionError') return fail(res, 'Collections changed; reload before saving', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });

  router.get('/images', staffAuth, requirePermission('banner.view'), async (_req, res, next) => {
    try {
      const docs = await HomepageSection.find({ key: { $in: Object.keys(slots) } }).select('key media items __v').lean();
      return success(res, Object.entries(slots).map(([key, fields]) => {
        const doc = docs.find(item => item.key === key);
        return { key, version: doc ? doc.__v ?? 0 : null, fields: fields.map((field, i) => ({
          field, image: doc?.media?.[field] || (key === 'know_4cs' ? doc?.items?.[i]?.image : null),
        })) };
      }));
    } catch (error) { next(error); }
  });

  router.put('/images', staffAuth, requirePermission('banner.update'), csrf.session, async (req, res, next) => {
    try {
      const { key, field, image, version } = z.object({
        key: z.enum(Object.keys(slots)), field: z.string(), image: objectId, version: z.number().int().nonnegative().nullable(),
      }).strict().parse(req.body);
      if (!slots[key].includes(field)) return fail(res, 'Unknown image slot', 400, 'INVALID_SLOT');
      const path = 'media.' + field;
      const doc = await withAuditedMutation(req, { action: 'banner.update', entity: 'homepage_section', diff: { fields: [path] } }, async session => {
        await validateBannerAssets({ image }, session);
        const current = await HomepageSection.findOne({ key }).session(session);
        if ((current ? current.__v ?? 0 : null) !== version) throw new AppError('Reload section images', 409, 'VERSION_CONFLICT');
        const section = current || new HomepageSection({ key });
        if (!section.media) section.media = {};
        const previous = section.media.get(field);
        section.media.set(field, image);
        if (current) section.increment();
        await section.save({ session });
        const ref = { model: 'HomepageSection', docId: section._id, field: path };
        if (previous) await Asset.updateOne({ _id: previous }, { $pull: { usage: ref } }, { session });
        await Asset.updateOne({ _id: image }, { $addToSet: { usage: ref } }, { session });
        return section;
      });
      return success(res, { version: doc.__v, image });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid image data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000 || error.name === 'VersionError') return fail(res, 'Reload section images', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });
}

const { defaults, slots: storySlots, storyData } = require('../config/our-story');
const storyFields = Object.fromEntries(Object.keys(defaults).map(key => [
  key, z.string().trim().min(1).max(key.endsWith('Text') ? 5000 : 300),
]));
storyFields.email = z.string().trim().email().max(254);
storyFields.phone = storyFields.secondPhone = z.string().trim().regex(/^\+?[0-9 ()-]{7,25}$/);
const storyUpdate = z.object({
  text: z.object(storyFields).strict(),
  images: z.object(Object.fromEntries(storySlots.map(key => [key, objectId.nullable()]))).strict(),
  version: z.number().int().nonnegative().nullable(),
}).strict();

function registerStory(router, staffAuth, csrf) {
  const key = 'our_story';
  router.get('/our-story', staffAuth, requirePermission('banner.view'), async (_req, res, next) => {
    try {
      return success(res, storyData(await HomepageSection.findOne({ key }).lean()));
    } catch (err) { next(err); }
  });

  router.put('/our-story', staffAuth, requirePermission('banner.update'), csrf.session, async (req, res, next) => {
    const parsed = storyUpdate.safeParse(req.body);
    if (!parsed.success) return fail(res, 'Check the story text, phone numbers, email and image selections', 400, 'VALIDATION_ERROR');
    const { text, images, version } = parsed.data;
    const conflict = () => new AppError('Our Story has changed. Reload before saving.', 409, 'VERSION_CONFLICT');
    try {
      const saved = await withAuditedMutation(req, {
        action: 'banner.update', entity: 'homepage_section', diff: { fields: ['our_story.rule', 'our_story.media'] },
      }, async session => {
        const current = await HomepageSection.findOne({ key }).session(session).lean();
        if ((current ? current.__v ?? 0 : null) !== version) throw conflict();
        const media = Object.fromEntries(Object.entries(images).filter(([, id]) => id));
        const ids = [...new Set(Object.values(media))];
        const count = await Asset.countDocuments({ _id: { $in: ids }, status: 'active',
          assetType: 'banner', visibility: 'public', mimeType: /^image\// }).session(session);
        if (count !== ids.length) throw new AppError('Choose active public banner images', 400, 'INVALID_ASSET');
        const update = { rule: text, media };
        const section = current
          ? await HomepageSection.findOneAndUpdate({ _id: current._id, __v: version },
            { $set: update, $inc: { __v: 1 } }, { session, returnDocument: 'after', runValidators: true })
          : (await HomepageSection.create([{ key, ...update }], { session }))[0];
        if (!section) throw conflict();
        for (const slot of storySlots) {
          const before = current?.media?.[slot];
          const after = media[slot];
          if (String(before) === String(after)) continue;
          const usage = { model: 'HomepageSection', docId: section._id, field: 'media.' + slot };
          if (before) await Asset.updateOne({ _id: before }, { $pull: { usage } }, { session });
          if (after) await Asset.updateOne({ _id: after }, { $addToSet: { usage } }, { session });
        }
        return section;
      });
      return success(res, { version: saved.__v });
    } catch (err) {
      if (err.code === 11000) return next(conflict());
      next(err);
    }
  });
}

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);

  registerImages(router, staffAuth, csrf);
  registerStory(router, staffAuth, csrf);
  router.get('/offer-popup', staffAuth, requirePermission('banner.view'), async (_req, res, next) => {
    try {
      const section = await HomepageSection.findOne({ key: 'offer_popup' })
        .populate({ path: 'media.$*', select: 'filename mimeType variants width height assetType', match: { assetType: 'banner', status: 'active', visibility: 'public', mimeType: /^image\// } })
        .lean();
      const media = section?.media instanceof Map ? Object.fromEntries(section.media) : section?.media;
      return success(res, section ? {
        _id: section._id, version: section.__v ?? 0, enabled: section.enabled !== false,
        image: media?.image || null, mobileImage: media?.mobileImage || null, heading: section.heading || '', description: section.description || '',
        ctaText: section.ctaText || '', ctaLink: section.ctaLink || '', delaySeconds: section.delaySeconds ?? 3,
        startsAt: section.startsAt || null, endsAt: section.endsAt || null,
      } : { _id: null, version: null, enabled: false, image: null, mobileImage: null, heading: '', description: '', ctaText: '', ctaLink: '', delaySeconds: 3, startsAt: null, endsAt: null });
    } catch (error) { next(error); }
  });

  router.put('/offer-popup', staffAuth, requirePermission('banner.update'), csrf.session, async (req, res, next) => {
    try {
      const data = offerPopupUpdate.parse(req.body);
      if (data.startsAt && data.endsAt && data.startsAt >= data.endsAt) throw new AppError('Popup end time must follow its start time', 400, 'VALIDATION_ERROR');
      if (data.ctaLink && !safeLink(data.ctaLink)) throw new AppError('Redirect location must be a site path like /shop or a safe https:// link', 400, 'INVALID_LINK');
      if (data.enabled && !data.image && !data.mobileImage) throw new AppError('Upload a popup image before switching the popup on', 400, 'VALIDATION_ERROR');
      const updated = await withAuditedMutation(req, { action: 'offer_popup.update', entity: 'homepage_section', diff: { fields: ['enabled', 'media.image', 'media.mobileImage', 'heading', 'description', 'ctaText', 'ctaLink', 'delaySeconds', 'startsAt', 'endsAt'] } }, async (session) => {
        await validateBannerAssets({ image: data.image, mobileImage: data.mobileImage }, session);
        const current = await HomepageSection.findOne({ key: 'offer_popup' }).session(session);
        if ((current?.__v ?? null) !== data.version) throw new AppError('Offer popup changed; reload before saving', 409, 'VERSION_CONFLICT');
        const section = current || new HomepageSection({ key: 'offer_popup' });
        const previous = { image: section.media?.get('image'), mobileImage: section.media?.get('mobileImage') };
        section.set({ enabled: data.enabled, heading: data.heading, description: data.description, ctaText: data.ctaText, ctaLink: data.ctaLink, delaySeconds: data.delaySeconds, startsAt: data.startsAt, endsAt: data.endsAt });
        if (!section.media) section.media = new Map();
        for (const slot of ['image', 'mobileImage']) {
          if (data[slot]) section.media.set(slot, data[slot]);
          else section.media.delete(slot);
        }
        if (current) section.increment();
        await section.save({ session });
        for (const slot of ['image', 'mobileImage']) {
          const usage = { model: 'HomepageSection', docId: section._id, field: `media.${slot}` };
          if (previous[slot] && String(previous[slot]) !== String(data[slot] || '')) await Asset.updateOne({ _id: previous[slot] }, { $pull: { usage } }, { session });
          if (data[slot]) await Asset.updateOne({ _id: data[slot] }, { $addToSet: { usage } }, { session });
        }
        return section;
      });
      return success(res, { _id: updated._id, version: updated.__v, enabled: updated.enabled, image: updated.media?.get('image') || null, mobileImage: updated.media?.get('mobileImage') || null, heading: updated.heading, description: updated.description, ctaText: updated.ctaText, ctaLink: updated.ctaLink, delaySeconds: updated.delaySeconds, startsAt: updated.startsAt, endsAt: updated.endsAt });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Choose valid popup images and a safe redirect location', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'Offer popup changed; reload before saving', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });
  router.get('/customer-sections', staffAuth, requirePermission('banner.view'), async (_req, res, next) => {
    try {
      const [section, reels, videoAssets, posterAssets] = await Promise.all([
        HomepageSection.findOne({ key: 'customer_content' }).lean(),
        HomepageSection.findOne({ key: 'reels' }).select('videos').lean(),
        Asset.find(brandVideoFilter).select('filename originalFilename').sort({ filename: 1 }).lean(),
        Asset.find(reelPosterFilter).select('filename originalFilename').sort({ filename: 1 }).lean(),
      ]);
      const videoIds = new Set(videoAssets.map(({ _id }) => String(_id)));
      const posterIds = new Set(posterAssets.map(({ _id }) => String(_id)));
      const videos = (section?.videos || reels?.videos || []).filter(({ video, instagramUrl }) => instagramUrl || videoIds.has(String(video)))
        .map(({ video, instagramUrl, poster, caption, heading, content }) => (instagramUrl
          ? { instagramUrl, caption, heading, content }
          : { video, poster: posterIds.has(String(poster)) ? poster : undefined, caption, heading, content }));
      const { faq, ...links } = customerContentDefaults;
      return success(res, { ...links, ...section?.rule, reelsHeading: section?.reelsHeading || 'Watch the sparkle', reelsDescription: section?.reelsDescription || '', faq: section?.items ?? faq, videos, version: section?.__v ?? null, videoAssets, posterAssets });
    } catch (error) { next(error); }
  });

  router.put('/customer-sections', staffAuth, requirePermission('banner.update'), csrf.session, async (req, res, next) => {
    try {
      const { version, faq, videos, reelsHeading, reelsDescription, ...rule } = customerContentUpdate.parse(req.body);
      const section = await withAuditedMutation(req, { action: 'banner.update', entity: 'homepage_section', diff: { fields: ['rule', 'items', 'videos'] } }, async (session) => {
        const current = await HomepageSection.findOne({ key: 'customer_content' }).session(session);
        if ((current?.__v ?? null) !== version) throw new AppError('Homepage content changed; reload before saving', 409, 'VERSION_CONFLICT');

        const fields = [
          ['video', brandVideoFilter],
          ['poster', reelPosterFilter],
        ];
        const refs = (entries, field) => new Set(entries.map((entry) => entry[field]).filter(Boolean).map(String));
        for (const [field, filter] of fields) {
          const ids = refs(videos, field);
          const count = await Asset.countDocuments({ _id: { $in: [...ids] }, ...filter }).session(session);
          if (count !== ids.size) throw new AppError('Select active public reel videos and thumbnails', 400, 'INVALID_ASSET');
        }

        const content = { rule, items: faq, videos };
        if (reelsHeading !== undefined) content.reelsHeading = reelsHeading;
        if (reelsDescription !== undefined) content.reelsDescription = reelsDescription;
        const updated = current
          ? await HomepageSection.findOneAndUpdate({ _id: current._id, __v: version }, { $set: { ...content, enabled: true }, $inc: { __v: 1 } },
            { session, returnDocument: 'after', runValidators: true })
          : (await HomepageSection.create([{ key: 'customer_content', ...content }], { session }))[0];
        if (!updated) throw new AppError('Homepage content changed; reload before saving', 409, 'VERSION_CONFLICT');

        for (const [field] of fields) {
          const before = refs(current?.videos || [], field);
          const after = refs(videos, field);
          const usage = { model: 'HomepageSection', docId: updated._id, field: `videos.${field}` };
          await Asset.updateMany({ _id: { $in: [...before].filter((id) => !after.has(id)) } }, { $pull: { usage } }, { session });
          await Asset.updateMany({ _id: { $in: [...after] } }, { $addToSet: { usage } }, { session });
        }
        return updated;
      });
      return success(res, { version: section.__v });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Enter valid HTTPS links, FAQ text, and a video or Instagram reel link for every reel', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'Homepage content changed; reload before saving', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });

  router.get('/brand-video', staffAuth, requirePermission('banner.view'), async (_req, res, next) => {
    try {
      const [section, videos] = await Promise.all([
        HomepageSection.findOne({ key: 'brand_video' }).select('videos __v').lean(),
        Asset.find(brandVideoFilter).select('filename originalFilename').sort({ filename: 1, _id: 1 }).lean(),
      ]);
      return success(res, { video: section?.videos?.[0]?.video || null, version: section?.__v ?? null, videos });
    } catch (error) { next(error); }
  });

  router.put('/brand-video', staffAuth, requirePermission('banner.update'), csrf.session, async (req, res, next) => {
    try {
      const { video, version } = brandVideoUpdate.parse(req.body);
      const section = await withAuditedMutation(req, { action: 'banner.update', entity: 'homepage_section', diff: { fields: ['videos'] } }, async (session) => {
        const asset = await Asset.findOne({ _id: video, ...brandVideoFilter }).select('_id').session(session);
        if (!asset) throw new AppError('Select an active public MP4 or WebM video', 400, 'INVALID_ASSET');
        const current = await HomepageSection.findOne({ key: 'brand_video' }).session(session);
        if ((current?.__v ?? null) !== version) throw new AppError('Video banner changed; reload before saving', 409, 'VERSION_CONFLICT');
        const previousVideo = current?.videos[0]?.video;
        const videos = [{ video: asset._id }];
        const updated = current
          ? await HomepageSection.findOneAndUpdate({ _id: current._id, __v: version },
            { $set: { videos }, $inc: { __v: 1 } }, { session, new: true, runValidators: true })
          : (await HomepageSection.create([{ key: 'brand_video', videos }], { session }))[0];
        if (!updated) throw new AppError('Video banner changed; reload before saving', 409, 'VERSION_CONFLICT');
        const usage = { model: 'HomepageSection', docId: updated._id, field: 'videos.video' };
        if (previousVideo && !previousVideo.equals(asset._id)) {
          await Asset.updateOne({ _id: previousVideo }, { $pull: { usage } }, { session });
        }
        await Asset.updateOne({ _id: asset._id }, { $addToSet: { usage } }, { session });
        return updated;
      });
      return success(res, { video: section.videos[0].video, version: section.__v });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid video banner data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'Video banner changed; reload before saving', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });

  router.get('/banners', staffAuth, requirePermission('banner.view'), async (req, res, next) => {
    try {
      const query = pageQuery.parse(req.query);
      const filter = {};
      if (query.type) filter.type = query.type;
      if (query.published !== undefined) filter.published = query.published === 'true';
      if (query.q) filter.$or = [
        { type: { $regex: safeRegex(query.q), $options: 'i' } },
        { smallTitle: { $regex: safeRegex(query.q), $options: 'i' } },
        { bigTitle: { $regex: safeRegex(query.q), $options: 'i' } },
        { description: { $regex: safeRegex(query.q), $options: 'i' } },
      ];
      const [docs, total] = await Promise.all([
        Banner.find(filter).populate('image mobileImage layout.gemImage layout.scatterImage', 'filename mimeType variants width height assetType').sort({ displayOrder: 1, _id: 1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
        Banner.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page: query.page, limit: query.limit });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid banner list query', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  // Creation is draft-only; the reference does not establish scheduling or publication rules.
  router.post('/banners', staffAuth, requirePermission('banner.create'), csrf.session, async (req, res, next) => {
    try {
      const data = bannerCreate.parse(req.body);
      if (data.startsAt && data.endsAt && data.startsAt >= data.endsAt) throw new AppError('Banner end time must follow its start time', 400, 'VALIDATION_ERROR');
      for (const button of [data.button1, data.button2].filter((button) => button?.link)) if (!safeLink(button.link)) throw new AppError('Banner buttons must use a safe HTTPS or same-site link', 400, 'INVALID_LINK');
      const doc = await withAuditedMutation(req, { action: 'banner.create', entity: 'banner', diff: { fields: Object.keys(data) } }, async (session) => {
        await validateBannerAssets(data, session);
        const [createdBanner] = await Banner.create([{ ...data, published: false }], { session });
        await syncBannerAssetUsage(null, createdBanner, createdBanner._id, session);
        return createdBanner;
      });
      return created(res, doc);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid banner data', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.put('/banners/:id', staffAuth, requirePermission('banner.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid banner ID', 400, 'INVALID_ID');
      const { version, ...data } = bannerUpdate.parse(req.body);
      if (!Object.keys(data).length) throw new AppError('No banner fields supplied', 400, 'VALIDATION_ERROR');
      const existing = await Banner.findById(req.params.id).lean();
      if (!existing) return fail(res, 'Banner not found', 404, 'NOT_FOUND');
      const merged = { ...existing, ...data, layout: data.layout ? { ...existing.layout, ...data.layout } : existing.layout };
      if (merged.startsAt && merged.endsAt && merged.startsAt >= merged.endsAt) throw new AppError('Banner end time must follow its start time', 400, 'VALIDATION_ERROR');
      for (const button of [merged.button1, merged.button2].filter((button) => button?.link)) if (!safeLink(button.link)) throw new AppError('Banner buttons must use a safe HTTPS or same-site link', 400, 'INVALID_LINK');
      const updated = await withAuditedMutation(req, { action: 'banner.update', entity: 'banner', entityId: existing._id, diff: { fields: Object.keys(data) } }, async (session) => {
        const current = await Banner.findOne({ _id: req.params.id, __v: version }).session(session);
        if (!current) throw new AppError('Banner changed; reload before saving', 409, 'VERSION_CONFLICT');
        await validateBannerAssets(data, session);
        const previous = current.toObject();
        current.set(data.layout ? { ...data, layout: merged.layout } : data);
        current.__v += 1;
        await current.save({ session, validateModifiedOnly: true });
        await syncBannerAssetUsage(previous, current, current._id, session);
        return current;
      });
      return success(res, updated);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid banner data', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.put('/banners/:id/publication', staffAuth, requirePermission('banner.publish'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid banner ID', 400, 'INVALID_ID');
      const { published, version } = bannerPublicationUpdate.parse(req.body);
      const updated = await withAuditedMutation(req, {
        action: published ? 'banner.publish' : 'banner.unpublish', entity: 'banner', entityId: req.params.id,
        diff: { fields: ['published'], published },
      }, async (session) => {
        const current = await Banner.findOne({ _id: req.params.id, __v: version }).session(session);
        if (!current) {
          const exists = await Banner.exists({ _id: req.params.id }).session(session);
          if (!exists) throw new AppError('Banner not found', 404, 'NOT_FOUND');
          throw new AppError('Banner changed; reload before updating publication', 409, 'VERSION_CONFLICT');
        }
        if (published) {
          if (!current.image) throw new AppError('Upload a banner image before publishing', 400, 'IMAGE_REQUIRED');
          await validateBannerAssets({ image: current.image }, session);
        }
        current.published = published;
        current.__v += 1;
        await current.save({ session });
        return current;
      });
      return success(res, updated);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid banner publication data', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.delete('/banners/:id', staffAuth, requirePermission('banner.delete'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid banner ID', 400, 'INVALID_ID');
      const { version } = z.object({ version: z.number().int().min(0) }).strict().parse(req.body);
      const removed = await withAuditedMutation(req, {
        action: 'banner.delete', entity: 'banner', entityId: req.params.id, diff: { version },
      }, async (session) => {
        const current = await Banner.findOne({ _id: req.params.id, __v: version }).session(session);
        if (!current) {
          const exists = await Banner.exists({ _id: req.params.id }).session(session);
          if (!exists) throw new AppError('Banner not found', 404, 'NOT_FOUND');
          throw new AppError('Banner changed; reload before deleting', 409, 'VERSION_CONFLICT');
        }
        const refs = [current.image, current.mobileImage, current.layout?.gemImage, current.layout?.scatterImage].filter(Boolean);
        for (const id of refs) await Asset.updateOne({ _id: id }, { $pull: { usage: { model: 'Banner', docId: current._id } } }, { session });
        await current.deleteOne({ session });
        return { _id: current._id };
      });
      return success(res, removed);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid banner deletion data', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.get('/announcements', staffAuth, requirePermission('promotion.announcement'), async (_req, res, next) => {
    try {
      const docs = await Announcement.find({}).sort({ updatedAt: -1, _id: 1 }).lean();
      return success(res, docs);
    } catch (error) { next(error); }
  });

  // The storefront renders announcement text as HTML. Store escaped text so this
  // API cannot turn the existing sink into an executable markup channel.
  router.post('/announcements', staffAuth, requirePermission('promotion.announcement'), csrf.session, async (req, res, next) => {
    try {
      const data = announcementCreate.parse(req.body);
      if (data.status === 'active') throw new AppError('Create announcements inactive, then activate through a versioned update', 400, 'VALIDATION_ERROR');
      const doc = await withAuditedMutation(req, { action: 'announcement.create', entity: 'announcement', diff: { fields: ['text', 'backgroundColor', 'textColor', 'status'] } }, async (session) => {
        const [createdAnnouncement] = await Announcement.create([{
          text: escapeHtml(data.text), backgroundColor: data.backgroundColor, textColor: data.textColor, status: 'inactive',
        }], { session });
        return createdAnnouncement;
      });
      return created(res, doc);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid announcement data', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.put('/announcements/:id', staffAuth, requirePermission('promotion.announcement'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new AppError('Invalid announcement ID', 400, 'INVALID_ID');
      const data = announcementUpdate.parse(req.body);
      const { version, ...fields } = data;
      if (!Object.keys(fields).length) throw new AppError('No announcement fields supplied', 400, 'VALIDATION_ERROR');
      const updated = await withAuditedMutation(req, { action: 'announcement.update', entity: 'announcement', entityId: req.params.id, diff: { fields: Object.keys(fields) } }, async (session) => {
        const current = await Announcement.findOne({ _id: req.params.id, __v: version }).session(session);
        if (!current) {
          const exists = await Announcement.exists({ _id: req.params.id }).session(session);
          if (!exists) throw new AppError('Announcement not found', 404, 'NOT_FOUND');
          throw new AppError('Announcement changed; reload before saving', 409, 'VERSION_CONFLICT');
        }
        if (fields.status === 'active') {
          const previous = await Announcement.find({ _id: { $ne: current._id }, status: 'active' }).select('_id').session(session).lean();
          if (previous.length) {
            await Announcement.updateMany({ _id: { $in: previous.map(({ _id }) => _id) } }, {
              $set: { status: 'inactive' }, $unset: { publishedAt: 1, publishedBy: 1 }, $inc: { __v: 1 },
            }, { session });
            for (const announcement of previous) await writeAuditEvent({ req, action: 'announcement.deactivate', entity: 'announcement', entityId: announcement._id, diff: { reason: 'exclusive homepage announcement' } }, session);
          }
          current.publishedAt = new Date();
          current.publishedBy = req.staffRecord._id;
        } else if (fields.status === 'inactive') {
          current.publishedAt = undefined;
          current.publishedBy = undefined;
        }
        if (fields.text !== undefined) current.text = escapeHtml(fields.text);
        if (fields.backgroundColor !== undefined) current.backgroundColor = fields.backgroundColor;
        if (fields.textColor !== undefined) current.textColor = fields.textColor;
        if (fields.status !== undefined) current.status = fields.status;
        current.__v += 1;
        await current.save({ session });
        return current;
      });
      return success(res, updated);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid announcement data', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter, safeLink, escapeHtml };
