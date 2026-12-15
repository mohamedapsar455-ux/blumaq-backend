const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const Category = require('../models/Category');
const Asset = require('../models/Asset');
const CustomOrderSettings = require('../models/CustomOrderSettings');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { ensureCustomOrderSettings } = require('../services/custom-order.service');
const { success, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');

const objectId = z.string().refine((value) => mongoose.Types.ObjectId.isValid(value), 'Invalid asset ID');
const slug = z.string().trim().toLowerCase().min(1).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const choice = z.object({
  key: z.string().trim().min(1).max(80), label: z.string().trim().min(1).max(100),
  enabled: z.boolean(), displayOrder: z.number().int().min(0).max(1000),
}).strict();
const uniqueChoices = (values) => new Set(values.map(({ key }) => key)).size === values.length;
const date = z.coerce.date().nullable().optional();
const slide = z.object({
  _id: objectId.optional(), id: z.string().optional(), enabled: z.boolean(), displayOrder: z.number().int().min(0).max(1000),
  startsAt: date, endsAt: date,
  desktopImage: objectId.nullable().optional(), tabletImage: objectId.nullable().optional(),
  mobileImage: objectId.nullable().optional(), popupImage: objectId.nullable().optional(),
  focalPosition: z.string().trim().min(1).max(80),
}).strict().refine((value) => !value.startsAt || !value.endsAt || value.startsAt < value.endsAt, 'Slide start must precede its end');

const bannerSchema = z.object({
  enabled: z.boolean(), eyebrow: z.string().trim().max(80), heading: z.string().trim().max(160),
  highlightWord: z.string().trim().max(40), tagline: z.string().trim().max(200),
  description: z.string().trim().max(600), ctaText: z.string().trim().max(80),
  ctaColor: hexColor, backgroundStart: hexColor, backgroundEnd: hexColor, textColor: hexColor,
  overlayOpacity: z.number().min(0).max(1), animationEnabled: z.boolean(),
  trustPoints: z.array(z.object({ text: z.string().trim().min(1).max(80), icon: z.enum(['certificate', 'sparkles', 'shield', 'design']), displayOrder: z.number().int().min(0).max(1000) }).strict()).max(4),
  slides: z.array(slide).max(12),
}).strict();

const fieldKeys = ['productCategory', 'goldPurity', 'goldColour', 'productSize', 'typeGauge', 'diamondSize', 'sampleDesign', 'budget', 'customerName', 'customerPhone', 'customerEmail', 'requirements', 'consent', 'payment'];
const formSchema = z.object({
  popupHeading: z.string().trim().min(1).max(160), subtitle: z.string().trim().max(400),
  steps: z.array(z.object({ _id: objectId.optional(), id: z.string().optional(), key: z.string().trim().min(1).max(40), label: z.string().trim().min(1).max(80), displayOrder: z.number().int().min(0).max(100) }).strict()).min(2).max(9)
    .refine((values) => new Set(values.map(({ key }) => key)).size === values.length, 'Step keys must be unique'),
  backText: z.string().trim().min(1).max(60), nextText: z.string().trim().min(1).max(60),
  submitText: z.string().trim().min(1).max(80), consentText: z.string().trim().min(1).max(1000), successMessage: z.string().trim().min(1).max(500),
  fields: z.array(z.object({
    key: z.enum(fieldKeys), enabled: z.boolean(), label: z.string().trim().max(120),
    placeholder: z.string().trim().max(180), helperText: z.string().trim().max(400), required: z.boolean(),
    displayOrder: z.number().int().min(0).max(1000), step: z.number().int().min(1).max(9),
    applicableCategorySlugs: z.array(slug).max(100),
    visibleWhen: z.object({ field: z.enum(['productCategory', 'diamondType']).optional(), values: z.array(z.string().trim().min(1).max(100)).max(100) }).strict().optional(),
  }).strict()).min(1).max(30)
    .refine((values) => new Set(values.map(({ key }) => key)).size === values.length, 'Field keys must be unique')
    .refine((values) => {
      const byKey = new Map(values.map((field) => [field.key, field]));
      return ['productCategory', 'customerName', 'customerPhone', 'customerEmail', 'consent', 'payment']
        .every((key) => byKey.get(key)?.enabled && byKey.get(key)?.required);
    }, 'Product category, customer contact, consent, and payment fields must stay enabled and required'),
}).strict().refine((value) => value.fields.every((field) => field.step <= value.steps.length), 'Each field must be assigned to a configured step');

const optionsSchema = z.object({
  purities: z.array(choice).max(20).refine(uniqueChoices, 'Purity keys must be unique'),
  goldColours: z.array(choice).max(20).refine(uniqueChoices, 'Gold colour keys must be unique'),
  sizeRules: z.array(z.object({ categorySlug: slug, field: z.enum(['ringSize', 'bangleSize', 'braceletLength']), label: z.string().trim().min(1).max(100), options: z.array(choice).max(100).refine(uniqueChoices, 'Size option keys must be unique') }).strict()).max(100)
    .refine((values) => new Set(values.map(({ categorySlug }) => categorySlug)).size === values.length, 'Size category rules must be unique'),
  typeGauge: z.array(choice).max(50).refine(uniqueChoices, 'Type/gauge keys must be unique'),
  diamondTypes: z.array(choice).max(50).refine(uniqueChoices, 'Diamond type keys must be unique'),
  solitaireSizes: z.array(z.object({ key: z.string().trim().min(1).max(40), label: z.string().trim().min(1).max(80), carat: z.number().min(0.01).max(100), approximateMm: z.number().min(0.1).max(100), enabled: z.boolean(), displayOrder: z.number().int().min(0).max(1000) }).strict())
    .max(100).refine((values) => new Set(values.map(({ key }) => key)).size === values.length, 'Solitaire size keys must be unique'),
  budget: z.object({ enabled: z.boolean(), minPaise: z.number().int().min(0).max(2_000_000_000), maxPaise: z.number().int().min(0).max(2_000_000_000), defaultPaise: z.number().int().min(0).max(2_000_000_000), stepPaise: z.number().int().min(0).max(2_000_000_000) }).strict()
    .refine((value) => !value.enabled || (value.minPaise > 0 && value.maxPaise >= value.minPaise && value.defaultPaise >= value.minPaise && value.defaultPaise <= value.maxPaise && value.stepPaise > 0), 'Configure valid budget limits, default, and step before enabling the budget'),
  advance: z.object({
    enabled: z.boolean(), type: z.enum(['percentage', 'fixed']),
    percentage: z.number().finite().min(0).max(100), amountPaise: z.number().int().min(0).max(2_000_000_000),
  }).strict().refine((value) => !value.enabled || (value.type === 'percentage' ? value.percentage > 0 : value.amountPaise > 0), 'Configure a positive advance amount before enabling advance payment'),
  maxUploadBytes: z.number().int().min(1).max(10 * 1024 * 1024),
  maxFileCount: z.number().int().min(1).max(10),
  draftExpiryHours: z.number().int().min(1).max(720),
}).strict();

const guideSchema = z.object({
  enabled: z.boolean(), buttonText: z.string().trim().min(1).max(60),
  images: z.array(z.object({ _id: objectId.optional(), id: z.string().optional(), image: objectId, caption: z.string().trim().max(160), displayOrder: z.number().int().min(0).max(1000) }).strict()).max(10),
}).strict().refine((value) => !value.enabled || value.images.length > 0, 'Add at least one chart image before enabling the guide');

const tickerSchema = z.object({
  enabled: z.boolean(), intervalMs: z.number().int().min(2000).max(15000),
  messages: z.array(z.object({ text: z.string().trim().min(1).max(180), enabled: z.boolean(), displayOrder: z.number().int().min(0).max(1000) }).strict()).max(20),
}).strict();

const sectionSchemas = { banner: bannerSchema, form: formSchema, options: optionsSchema, guide: guideSchema, ticker: tickerSchema };
const imagePaths = {
  banner: (value) => (value.slides || []).flatMap((item, index) => ['desktopImage', 'tabletImage', 'mobileImage', 'popupImage'].filter((key) => item[key]).map((key) => [String(item[key]), `banner.slides.${index}.${key}`])),
  form: () => [], options: () => [], ticker: () => [],
  guide: (value) => (value.images || []).map((item, index) => [String(item.image), `guide.images.${index}.image`]),
};

function populateImages(query) {
  return query
    .populate('banner.slides.desktopImage banner.slides.tabletImage banner.slides.mobileImage banner.slides.popupImage', 'filename mimeType variants width height')
    .populate('guide.images.image', 'filename mimeType variants width height');
}

function publicProjection(document) {
  const now = new Date();
  const banner = document.banner.toObject ? document.banner.toObject() : document.banner;
  const slides = (banner.slides || []).filter((item) => item.enabled && (!item.startsAt || item.startsAt <= now) && (!item.endsAt || item.endsAt > now))
    .sort((a, b) => a.displayOrder - b.displayOrder);
  return {
    version: document.__v,
    banner: { ...banner, enabled: Boolean(banner.enabled && slides.length), slides },
    form: document.form,
    options: document.options,
    guide: document.guide,
    ticker: document.ticker,
  };
}

async function validateCategorySlugs(slugs, session) {
  const unique = [...new Set(slugs)];
  if (!unique.length) return;
  const found = await Category.find({ slug: { $in: unique }, status: 'active', archivedAt: null }).session(session).select('slug').lean();
  if (found.length !== unique.length) throw new AppError('Select active categories from the category list', 400, 'INVALID_CATEGORY');
}

async function validateAssets(section, value, session) {
  const refs = imagePaths[section](value);
  const ids = [...new Set(refs.map(([id]) => id))];
  if (!ids.length) return refs;
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) throw new AppError('Invalid image reference', 400, 'INVALID_ASSET');
  const assets = await Asset.find({ _id: { $in: ids }, status: 'active', visibility: 'public', mimeType: /^image\// })
    .session(session).select('_id').lean();
  if (assets.length !== ids.length) throw new AppError('Select active public image assets', 400, 'INVALID_ASSET');
  return refs;
}

async function syncAssetUsage(section, previous, next, settingsId, session) {
  const oldRefs = imagePaths[section](previous).map(([id, field]) => [id, field]);
  const newRefs = imagePaths[section](next).map(([id, field]) => [id, field]);
  const oldSet = new Set(oldRefs.map(([id, field]) => `${id}:${field}`));
  const newSet = new Set(newRefs.map(([id, field]) => `${id}:${field}`));
  for (const [id, field] of oldRefs) if (!newSet.has(`${id}:${field}`)) {
    await Asset.updateOne({ _id: id }, { $pull: { usage: { model: 'CustomOrderSettings', docId: settingsId, field } } }, { session });
  }
  for (const [id, field] of newRefs) if (!oldSet.has(`${id}:${field}`)) {
    await Asset.updateOne({ _id: id }, { $addToSet: { usage: { model: 'CustomOrderSettings', docId: settingsId, field } } }, { session });
  }
}

function createPublicRouter() {
  const router = express.Router();
  router.get('/settings', async (_req, res, next) => {
    try {
      const saved = await ensureCustomOrderSettings();
      const settings = await populateImages(CustomOrderSettings.findById(saved._id));
      res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      return success(res, publicProjection(settings));
    } catch (error) { next(error); }
  });
  return router;
}

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);

  router.get('/settings', staffAuth, requirePermission('custom_order_settings.view'), async (_req, res, next) => {
    try {
      const saved = await ensureCustomOrderSettings();
      const settings = await populateImages(CustomOrderSettings.findById(saved._id));
      return success(res, settings);
    } catch (error) { next(error); }
  });

  router.put('/settings/:section', staffAuth, requirePermission('custom_order_settings.update'), csrf.session, async (req, res, next) => {
    try {
      const section = req.params.section;
      const schema = sectionSchemas[section];
      if (!schema) return fail(res, 'Unknown custom jewellery settings section', 404, 'NOT_FOUND');
      const input = z.object({ version: z.number().int().min(0), data: schema }).strict().parse(req.body);
      await ensureCustomOrderSettings();
      const updated = await withAuditedMutation(req, {
        action: `custom_order_settings.${section}.update`, entity: 'custom_order_settings',
        diff: { fields: [section], version: input.version },
      }, async (session) => {
        const current = await CustomOrderSettings.findOne({ key: 'custom_jewellery' }).session(session);
        if (!current) throw new AppError('Custom jewellery settings could not be initialized', 503, 'SETTINGS_UNAVAILABLE');
        if (current.__v !== input.version) throw new AppError('Custom jewellery settings changed; reload before saving', 409, 'VERSION_CONFLICT');
        if (section === 'form') {
          await validateCategorySlugs(input.data.fields.flatMap((field) => field.applicableCategorySlugs), session);
        }
        if (section === 'options') await validateCategorySlugs(input.data.sizeRules.map((rule) => rule.categorySlug), session);
        await validateAssets(section, input.data, session);
        const previous = current[section].toObject ? current[section].toObject() : current[section];
        current.set(section, input.data);
        if (section === 'ticker') current.tickerConfigured = true;
        await current.save({ session, validateModifiedOnly: true });
        await syncAssetUsage(section, previous, input.data, current._id, session);
        return current;
      });
      const result = await populateImages(CustomOrderSettings.findById(updated._id));
      return success(res, await result);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid custom jewellery settings', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter, createPublicRouter, publicProjection, sectionSchemas };
