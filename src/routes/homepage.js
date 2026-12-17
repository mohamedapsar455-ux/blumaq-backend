function flattenMedia(section) {
  return section.media instanceof Map ? { ...section, media: Object.fromEntries(section.media) } : section;
}

const { storyData } = require('../config/our-story');
const express = require('express');
const { activeProductFilter, applyPublicCategoryStats } = require('../services/catalogue.service');
const HomepageSection = require('../models/HomepageSection');
const Banner = require('../models/Banner');
const Announcement = require('../models/Announcement');
const Category = require('../models/Category');
const Product = require('../models/Product');
const MetalRate = require('../models/MetalRate');
const DiamondRate = require('../models/DiamondRate');
const customerReviews = require('../config/customer-reviews.json');
const { success } = require('../utils/response');

function createRouter(env) {
  const router = express.Router();

  router.get('/our-story', async (_req, res, next) => {
    try {
      const section = await HomepageSection.findOne({ key: 'our_story', enabled: true })
        .populate({ path: 'media.$*', select: 'checksum', match: { status: 'active', visibility: 'public', mimeType: /^image\// } })
        .lean();
      res.set('Cache-Control', 'no-store');
      return success(res, storyData(section && flattenMedia(section)));
    } catch (err) { next(err); }
  });

  router.get('/reviews', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!env.GOOGLE_PLACES_API_KEY || !env.GOOGLE_PLACE_ID) return success(res, customerReviews);
    try {
      const url = 'https://places.googleapis.com/v1/places/' + encodeURIComponent(env.GOOGLE_PLACE_ID);
      const response = await fetch(url, {
        headers: { 'X-Goog-Api-Key': env.GOOGLE_PLACES_API_KEY, 'X-Goog-FieldMask': 'reviews' },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('Review provider unavailable');
      const { reviews = [] } = await response.json();
      const feedback = reviews.map(({ authorAttribution, rating, originalText, text }) => ({
        author: authorAttribution?.displayName,
        profile: authorAttribution?.uri?.startsWith('https://') ? authorAttribution.uri : undefined,
        rating,
        feedback: originalText?.text || text?.text,
      })).filter(r => r.author && r.feedback && Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5);
      return success(res, feedback.length ? feedback : customerReviews);
    } catch {
      return success(res, customerReviews);
    }
  });

  router.get('/', async (_req, res, next) => {
    try {
      const [sections, banners, announcement, categories, rates, visibleProducts, offerPopupSection, diamondRates] = await Promise.all([
        HomepageSection.find({ enabled: true, key: { $ne: 'our_story' } })
          .populate('videos.video', 'filename mimeType variants checksum size')
          .populate('videos.poster', 'filename mimeType variants checksum')
          .populate({ path: 'media.$*', select: 'checksum', match: { visibility: 'public', status: 'active' } })
          .sort({ order: 1 })
          .lean(),
        Banner.find({ type: 'hero', published: true })
          .populate('image mobileImage', 'filename mimeType variants checksum')
          .populate('layout.gemImage', 'filename mimeType variants checksum')
          .populate('layout.scatterImage', 'filename mimeType variants checksum')
          .sort({ displayOrder: 1 })
          .lean(),
        Announcement.findOne({ status: 'active' }).lean(),
        Category.find({ status: 'active', showOnHome: true, archivedAt: null })
          .select('name slug thumbImage homeImage homeTileSize displayOrder stats')
          .populate('thumbImage', 'filename mimeType variants checksum')
          .populate('homeImage', 'filename mimeType variants checksum')
          .sort({ displayOrder: 1 })
          .lean(),
        MetalRate.aggregate([
          { $match: { effectiveFrom: { $lte: new Date() } } },
          { $sort: { metal: 1, karat: 1, effectiveFrom: -1 } },
          { $group: { _id: { metal: '$metal', karat: '$karat' }, rate: { $first: '$$ROOT' } } },
          { $replaceRoot: { newRoot: '$rate' } },
          { $sort: { metal: 1, karat: -1 } },
        ]),
        activeProductFilter(env),
        HomepageSection.findOne({ key: 'offer_popup' })
          .populate({ path: 'media.$*', select: 'filename mimeType variants width height checksum assetType', match: { assetType: 'banner', status: 'active', visibility: 'public', mimeType: /^image\// } })
          .lean(),
        // Latest rate per diamond quality already in effect; public fields only.
        DiamondRate.aggregate([
          { $match: { effectiveFrom: { $lte: new Date() } } },
          { $sort: { quality: 1, effectiveFrom: -1 } },
          { $group: { _id: '$quality', rate: { $first: '$$ROOT' } } },
          { $project: { _id: 0, quality: '$rate.quality', ratePerCt: '$rate.ratePerCt', effectiveFrom: '$rate.effectiveFrom' } },
          { $sort: { quality: 1 } },
        ]),
      ]);

      await applyPublicCategoryStats(categories, env);
      const trending = await Product.find({ ...visibleProducts, tags: { $in: ['Bestseller', 'New'] } })
        .select('sku slug name pricePaise metalLabel tags thumbnail')
        .populate('thumbnail', 'filename mimeType variants checksum')
        .sort({ _id: 1 })
        .limit(14)
        .lean();

      const popupMedia = offerPopupSection?.media instanceof Map ? Object.fromEntries(offerPopupSection.media) : offerPopupSection?.media;

      return success(res, {
        // Store-wide Google Maps rating checked on the Madurai listing, independent of featured reviews.
        reviewSummary: { rating: 4.9, checkedOn: '2026-12-14' },
        announcement,
        offerPopup: offerPopupSection ? {
          _id: offerPopupSection._id, version: offerPopupSection.__v ?? 0, enabled: offerPopupSection.enabled !== false,
          image: popupMedia?.image || null, mobileImage: popupMedia?.mobileImage || null, heading: offerPopupSection.heading || '', description: offerPopupSection.description || '',
          ctaText: offerPopupSection.ctaText || '', ctaLink: offerPopupSection.ctaLink || '', delaySeconds: offerPopupSection.delaySeconds ?? 3,
          startsAt: offerPopupSection.startsAt || null, endsAt: offerPopupSection.endsAt || null,
        } : null,
        banners,
        sections: sections.map(flattenMedia),
        categories,
        rates,
        diamondRates,
        trending,
      });
    } catch (err) { next(err); }
  });

  return router;
}

module.exports = { createRouter };
