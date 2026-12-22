const express = require('express');
const mongoose = require('mongoose');
const { z } = require('zod');
const BusinessSettings = require('../models/BusinessSettings');
const SystemSettings = require('../models/SystemSettings');
const SocialMediaLink = require('../models/SocialMediaLink');
const MetalRate = require('../models/MetalRate');
const IntegrationConfig = require('../models/IntegrationConfig');
const User = require('../models/User');
const { mailMode, sendMail, smtpSettings } = require('../services/mailer.service');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { AppError } = require('../utils/AppError');
const { success, paginated, fail } = require('../utils/response');

const text = (max) => z.string().trim().max(max).optional();
const phone = z.string().trim().regex(/^\+?[0-9 ()-]{7,24}$/).optional();
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const businessPatch = z.object({
  version: z.number().int().min(0),
  company: z.object({
    name: text(120), phone, email: z.string().trim().email().max(254).optional(), address: text(500),
    latitude: z.number().min(-90).max(90).nullable().optional(), longitude: z.number().min(-180).max(180).nullable().optional(),
    timeZone: z.string().trim().min(1).max(100).optional(), country: text(80),
  }).strict().optional(),
  whatsapp: phone.nullable().optional(),
  extraPhones: z.array(phone.unwrap()).max(8).optional(),
  business: z.object({
    currencyPosition: z.enum(['left', 'right']).optional(), copyrightText: text(180),
    paginationSize: z.number().int().min(5).max(100).optional(), decimalDigits: z.number().int().min(0).max(4).optional(),
  }).strict().optional(),
  branding: z.object({
    primaryColor: hexColor.optional(), secondaryColor: hexColor.optional(),
    headerLogo: z.string().refine((id) => mongoose.Types.ObjectId.isValid(id)).nullable().optional(),
    footerLogo: z.string().refine((id) => mongoose.Types.ObjectId.isValid(id)).nullable().optional(),
    favicon: z.string().refine((id) => mongoose.Types.ObjectId.isValid(id)).nullable().optional(),
    appLogo: z.string().refine((id) => mongoose.Types.ObjectId.isValid(id)).nullable().optional(),
  }).strict().optional(),
  storeHours: text(1000),
}).strict();
const socialNames = ['youtube', 'facebook', 'instagram', 'whatsapp'];
const socialQuery = z.object({ q: z.string().trim().max(100).optional(), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(20).default(20) }).strict();
const socialLink = z.string().trim().url().max(500).refine((value) => {
  try { const parsed = new URL(value); return parsed.protocol === 'https:'; } catch { return false; }
}, 'Social links must use HTTPS');
const socialUpdate = z.object({ link: socialLink.optional(), status: z.enum(['active', 'inactive']).optional(), version: z.number().int().min(0) }).strict();
const analyticsPatch = z.object({ version: z.number().int().min(0), analytics: z.object({ ga4Id: z.string().trim().max(80).optional(), gtmId: z.string().trim().max(80).optional(), metaPixelId: z.string().trim().max(80).optional(), enabled: z.boolean().optional(), consentRequired: z.boolean().optional() }).strict() }).strict();

function safeSettings(document) {
  const source = document?.toObject ? document.toObject() : document;
  return {
    _id: source?._id,
    __v: source?.__v ?? 0,
    company: source?.company || {},
    whatsapp: source?.whatsapp || '',
    extraPhones: source?.extraPhones || [],
    business: {
      currencyPosition: source?.business?.currencyPosition || 'left',
      copyrightText: source?.business?.copyrightText || '',
      paginationSize: source?.business?.paginationSize || 20,
      decimalDigits: source?.business?.decimalDigits ?? 0,
    },
    branding: source?.branding || {},
    storeHours: source?.storeHours || '',
  };
}

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);

  router.get('/public', async (_req, res, next) => {
    try {
      const [settings, socials, rates] = await Promise.all([
        BusinessSettings.findOne({ key: 'business' })
          .populate('branding.headerLogo', 'filename mimeType variants')
          .populate('branding.footerLogo', 'filename mimeType variants')
          .populate('branding.favicon', 'filename mimeType variants')
          .lean(),
        SocialMediaLink.find({ status: 'active' }).lean(),
        MetalRate.aggregate([
          { $sort: { metal: 1, karat: 1, effectiveFrom: -1 } },
          { $group: { _id: { metal: '$metal', karat: '$karat' }, rate: { $first: '$$ROOT' } } },
          { $replaceRoot: { newRoot: '$rate' } },
          { $sort: { metal: 1, karat: -1 } },
        ]),
      ]);

      return success(res, { settings, socials, rates });
    } catch (err) { next(err); }
  });

  router.get('/admin/business', staffAuth, requirePermission('settings.business'), async (_req, res, next) => {
    try {
      const document = await BusinessSettings.findOne({ key: 'business' })
        .populate('branding.headerLogo branding.footerLogo branding.favicon branding.appLogo', 'filename mimeType variants width height assetType status visibility')
        .lean();
      return success(res, safeSettings(document));
    } catch (error) { next(error); }
  });

  router.put('/admin/business', staffAuth, requirePermission('settings.business'), csrf.session, async (req, res, next) => {
    try {
      const { version, ...patch } = businessPatch.parse(req.body);
      if (!Object.keys(patch).length) throw new AppError('Provide at least one supported setting', 400, 'VALIDATION_ERROR');
      const allowedAssetTypes = {
        headerLogo: ['logo_header', 'other'], footerLogo: ['logo_footer', 'other'],
        favicon: ['favicon', 'other'], appLogo: ['app_logo', 'other'],
      };
      const refs = Object.entries(patch.branding || {}).filter(([key]) => allowedAssetTypes[key]);
      for (const [key, id] of refs) {
        if (id === null) continue;
        const asset = await mongoose.model('Asset').findOne({ _id: id, status: 'active', visibility: 'public', mimeType: /^image\// }).select('assetType').lean();
        if (!asset || !allowedAssetTypes[key].includes(asset.assetType)) throw new AppError(`Select an active public ${key} image`, 400, 'INVALID_ASSET');
      }
      const updated = await withAuditedMutation(req, {
        action: 'settings.business.update', entity: 'business_settings', diff: { fields: Object.keys(patch).flatMap((key) => Object.keys(patch[key] || {}).map((field) => `${key}.${field}`)) },
      }, async (session) => {
        let document = await BusinessSettings.findOne({ key: 'business' }).session(session);
        if (!document) {
          if (version !== 0) throw new AppError('Business settings changed; reload before saving', 409, 'VERSION_CONFLICT');
          const [createdDocument] = await BusinessSettings.create([{ key: 'business', ...patch }], { session });
          return createdDocument;
        }
        if (document.__v !== version) throw new AppError('Business settings changed; reload before saving', 409, 'VERSION_CONFLICT');
        for (const [key, value] of Object.entries(patch)) {
          if (value && typeof value === 'object' && !Array.isArray(value)) document.set({ [key]: { ...document[key]?.toObject?.() || document[key] || {}, ...value } });
          else document.set(key, value);
        }
        document.__v += 1;
        await document.save({ session, validateModifiedOnly: true });
        return document;
      });
      return success(res, safeSettings(updated));
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid business settings', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'Business settings changed; reload before saving', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });

  router.get('/admin/social-links', staffAuth, requirePermission('social.manage'), async (req, res, next) => {
    try {
      const query = socialQuery.parse(req.query);
      const filter = query.q ? { name: { $regex: query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } } : {};
      const [docs, total] = await Promise.all([
        SocialMediaLink.find(filter).select('name link status __v createdAt updatedAt').sort({ name: 1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
        SocialMediaLink.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page: query.page, limit: query.limit });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid social link query', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.get('/admin/system/analytics', staffAuth, requirePermission('system.analytics'), async (_req, res, next) => {
    try {
      const document = await SystemSettings.findOne({ key: 'system' }).select('analytics __v').lean();
      return success(res, { _id: document?._id, __v: document?.__v ?? 0, analytics: document?.analytics || { enabled: false, consentRequired: true } });
    } catch (error) { next(error); }
  });

  router.get('/admin/system/environment', staffAuth, requirePermission('system.environment_view'), async (req, res, next) => {
    try {
      z.object({}).strict().parse(req.query);
      const numericOr = (value, fallback) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
      return success(res, {
        NODE_ENV: ['development', 'test', 'production'].includes(env.NODE_ENV) ? env.NODE_ENV : 'unknown',
        PORT: numericOr(env.PORT, 5000),
        USER_SITE_URL: typeof env.USER_SITE_URL === 'string' ? env.USER_SITE_URL : '',
        ADMIN_PANEL_URL: typeof env.ADMIN_PANEL_URL === 'string' ? env.ADMIN_PANEL_URL : '',
        DEV_PREVIEW_DRAFTS: env.DEV_PREVIEW_DRAFTS === 'true',
        UPLOAD_MAX_IMAGE_MB: numericOr(env.UPLOAD_MAX_IMAGE_MB, 5),
        UPLOAD_MAX_VIDEO_MB: numericOr(env.UPLOAD_MAX_VIDEO_MB, 50),
      });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid environment status query', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  // Sends one test email and returns the mail provider's answer, so staff can see why email is not arriving
  // without server logs. Also says whether that address has a customer account (password reset needs one).
  router.post('/admin/system/test-email', staffAuth, requirePermission('system.environment_view'), csrf.session, async (req, res, next) => {
    try {
      const { to } = z.object({ to: z.string().trim().toLowerCase().email().max(254) }).strict().parse(req.body);
      const mode = mailMode(env);
      const from = smtpSettings(env).fromAddress || '';
      const customer = await User.findOne({ email: to }).select('status').lean();
      const customerAccount = customer ? (customer.status === 'active' ? 'active' : `exists (${customer.status})`) : 'none';
      if (mode === 'none') return success(res, { sent: false, mode, from, customerAccount, error: 'Email is not configured on the server (BREVO_API_KEY or SMTP settings are missing).' });
      try {
        await sendMail(env, {
          to,
          subject: 'Blumaq Diamonds email test',
          text: 'This is a test email from the Blumaq Diamonds admin panel. Email sending is working.',
          html: '<p>This is a test email from the Blumaq Diamonds admin panel.</p><p>Email sending is working.</p>',
        });
        return success(res, { sent: true, mode, from, customerAccount });
      } catch (error) {
        return success(res, { sent: false, mode, from, customerAccount, error: error.message, providerCode: error.smtpCode || null, providerReply: error.smtpText || null });
      }
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Enter a valid email address', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.get('/admin/integrations/status', staffAuth, requirePermission('settings.integrations'), async (req, res, next) => {
    try {
      z.object({}).strict().parse(req.query);
      const docs = await IntegrationConfig.find({}).select('provider category active mode').lean();
      const current = new Map(docs.map((doc) => [doc.provider, doc]));
      const categoryFor = (provider) => provider.startsWith('sms_') ? 'sms'
        : provider.startsWith('mail_') ? 'mail'
          : ['razorpay', 'cod'].includes(provider) ? 'payment'
            : provider === 'recaptcha' ? 'security'
              : provider === 'google_maps' ? 'maps'
                : provider === 'fcm' ? 'push' : 'login';
      const providers = IntegrationConfig.PROVIDERS.map((provider) => {
        const document = current.get(provider);
        return {
          provider,
          category: document?.category || categoryFor(provider),
          configured: Boolean(document),
          active: Boolean(document?.active),
          mode: document?.mode === 'live' ? 'live' : 'test',
        };
      });
      return success(res, { providers });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid integration status query', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.put('/admin/system/analytics', staffAuth, requirePermission('system.analytics'), csrf.session, async (req, res, next) => {
    try {
      const { version, analytics } = analyticsPatch.parse(req.body);
      const updated = await withAuditedMutation(req, { action: 'settings.analytics.update', entity: 'system_settings', diff: { fields: Object.keys(analytics) } }, async (session) => {
        let document = await SystemSettings.findOne({ key: 'system' }).session(session);
        if (!document) {
          if (version !== 0) throw new AppError('System settings changed; reload before saving', 409, 'VERSION_CONFLICT');
          const [createdDocument] = await SystemSettings.create([{ key: 'system', analytics }], { session });
          return createdDocument;
        }
        if (document.__v !== version) throw new AppError('System settings changed; reload before saving', 409, 'VERSION_CONFLICT');
        document.set({ analytics: { ...document.analytics?.toObject?.() || document.analytics || {}, ...analytics } });
        document.__v += 1;
        await document.save({ session, validateModifiedOnly: true });
        return document;
      });
      return success(res, { _id: updated._id, __v: updated.__v, analytics: updated.analytics });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid analytics settings', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'System settings changed; reload before saving', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });

  router.put('/admin/social-links/:name', staffAuth, requirePermission('social.manage'), csrf.session, async (req, res, next) => {
    try {
      if (!socialNames.includes(req.params.name)) throw new AppError('Unsupported social network', 400, 'INVALID_NAME');
      const input = socialUpdate.parse(req.body);
      const { version, ...patch } = input;
      if (!Object.keys(patch).length) throw new AppError('Provide a link or status', 400, 'VALIDATION_ERROR');
      const saved = await withAuditedMutation(req, {
        action: 'social_link.update', entity: 'social_media_link', diff: { fields: Object.keys(patch) },
      }, async (session) => {
        let document = await SocialMediaLink.findOne({ name: req.params.name }).session(session);
        if (!document) {
          if (version !== 0 || !patch.link) throw new AppError('Social link was not found; provide a link to create it', 404, 'NOT_FOUND');
          const [createdDocument] = await SocialMediaLink.create([{ name: req.params.name, ...patch }], { session });
          return createdDocument;
        }
        if (document.__v !== version) throw new AppError('Social link changed; reload before saving', 409, 'VERSION_CONFLICT');
        document.set(patch);
        document.__v += 1;
        await document.save({ session });
        return document;
      });
      return success(res, saved);
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid social link data', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'Social link changed; reload before saving', 409, 'VERSION_CONFLICT');
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter };
