const express = require('express');
const { z } = require('zod');
const assetService = require('../services/asset.service');
const Asset = require('../models/Asset');
const { ASSET_TYPES } = require('../models/Asset');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);
  const adminRead = [staffAuth, requirePermission('asset.view')];
  const uploadRaw = express.raw({ type: 'application/octet-stream', limit: MAX_MEDIA_BYTES });

  const listQuery = z.object({
    q: z.string().trim().max(100).optional(),
    assetType: z.enum(ASSET_TYPES).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(24),
  }).strict();

  router.get('/admin/list', ...adminRead, async (req, res, next) => {
    try {
      const { q = '', assetType, page, limit } = listQuery.parse(req.query);
      const filter = { status: { $ne: 'pending_delete' } };
      if (assetType) filter.assetType = assetType;
      if (q) filter.$or = [{ filename: { $regex: safeRegex(q), $options: 'i' } }, { originalFilename: { $regex: safeRegex(q), $options: 'i' } }, { alt: { $regex: safeRegex(q), $options: 'i' } }];
      const [docs, total] = await Promise.all([
        Asset.find(filter).select('filename originalFilename mimeType size width height assetType alt checksum usage status createdAt variants')
          .sort({ createdAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
        Asset.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page, limit });
    } catch (err) {
      if (err instanceof z.ZodError) return fail(res, 'Invalid media list query', 400, 'VALIDATION_ERROR');
      next(err);
    }
  });

  router.post('/admin/upload', staffAuth, requirePermission('asset.upload'), csrf.session, uploadRaw, async (req, res, next) => {
    let prepared;
    try {
      const assetType = req.get('x-asset-type');
      let originalFilename = req.get('x-asset-filename') || 'upload';
      try { originalFilename = decodeURIComponent(originalFilename); } catch { throw new AppError('Invalid filename', 400, 'VALIDATION_ERROR'); }
      if (originalFilename.length > 255 || /[\r\n\0]/.test(originalFilename)) throw new AppError('Invalid filename', 400, 'VALIDATION_ERROR');
      prepared = await assetService.prepareMediaImage(req.body, { assetType, originalFilename, uploadedBy: req.staff.sub });
      if (!prepared.created) return success(res, prepared.asset);
      const saved = await withAuditedMutation(req, { action: 'asset.upload', entity: 'asset', diff: { fields: ['assetType', 'filename', 'checksum'] } }, async (session) => {
        const [asset] = await Asset.create([prepared.asset], { session });
        return asset;
      });
      return created(res, saved);
    } catch (err) {
      if (prepared?.created && prepared.fileIds?.length) {
        const bucket = assetService.getBucket();
        await Promise.all(prepared.fileIds.map(async (id) => { try { await bucket.delete(id); } catch { /* best effort cleanup for an unreferenced failed upload */ } }));
      }
      next(err);
    }
  });

  router.get('/:id{/:variant}', async (req, res, next) => {
    try {
      const variant = req.params.variant || 'original';
      const { stream, asset, contentType, size } = await assetService.getAssetStream(req.params.id, variant);

      if (asset.mimeType.startsWith('video/') && req.headers.range) {
        const total = asset.size;
        const parts = req.headers.range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + 1024 * 1024, total - 1);

        stream.destroy();
        const { stream: rangeStream } = await assetService.getAssetRangeStream(req.params.id, start, end);

        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType,
        });
        return rangeStream.pipe(res);
      }

      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      if (size != null) res.set('Content-Length', String(size));

      stream.on('error', (err) => {
        if (res.headersSent) return res.destroy(err);
        res.removeHeader('Content-Length');
        res.removeHeader('Cache-Control');
        return next(err);
      });
      stream.pipe(res);
    } catch (err) {
      if (err.code === 'NOT_FOUND') return fail(res, 'Asset not found', 404, 'NOT_FOUND');
      next(err);
    }
  });

  return router;
}

module.exports = { createRouter };
