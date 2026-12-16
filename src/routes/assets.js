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
const VideoUpload = require('../models/VideoUpload');
const VideoUploadChunk = require('../models/VideoUploadChunk');
const mongoose = require('mongoose');

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const VIDEO_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_RANGE_BYTES = 4 * 1024 * 1024;
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseVideoRange(header, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match || (!match[1] && !match[2])) return null;
  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength < 1) return null;
    const length = Math.min(suffixLength, VIDEO_RANGE_BYTES, total);
    start = total - length;
    end = total - 1;
  } else {
    start = Number(match[1]);
    const requestedEnd = match[2] ? Number(match[2]) : start + VIDEO_RANGE_BYTES - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start < 0 || requestedEnd < start || start >= total) return null;
    end = Math.min(requestedEnd, total - 1, start + VIDEO_RANGE_BYTES - 1);
  }
  return { start, end };
}

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);
  const adminRead = [staffAuth, requirePermission('asset.view')];
  const uploadRaw = express.raw({ type: 'application/octet-stream', limit: MAX_MEDIA_BYTES });
  const uploadVideoChunk = express.raw({ type: 'application/octet-stream', limit: VIDEO_CHUNK_BYTES });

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

  router.post('/admin/video-uploads', staffAuth, requirePermission('asset.upload'), csrf.session, async (req, res, next) => {
    try {
      const input = z.object({ filename: z.string().trim().min(1).max(255), size: z.number().int().min(1).max(MAX_VIDEO_BYTES) }).strict().parse(req.body);
      const expired = await VideoUpload.find({ expiresAt: { $lte: new Date() } }).select('_id chunks').lean();
      const bucket = assetService.getBucket();
      const expiredChunks = await VideoUploadChunk.find({ uploadId: { $in: expired.map((session) => session._id) } }).select('fileId').lean();
      await Promise.all([
        ...expired.flatMap((session) => (session.chunks || []).map((chunk) => bucket.delete(chunk.fileId).catch(() => {}))),
        ...expiredChunks.map((chunk) => bucket.delete(chunk.fileId).catch(() => {})),
      ]);
      if (expired.length) await VideoUploadChunk.deleteMany({ uploadId: { $in: expired.map((session) => session._id) } });
      if (expired.length) await VideoUpload.deleteMany({ _id: { $in: expired.map((session) => session._id) } });
      const session = await VideoUpload.create({ originalFilename: input.filename, totalSize: input.size, chunkSize: VIDEO_CHUNK_BYTES,
        chunkCount: Math.ceil(input.size / VIDEO_CHUNK_BYTES), uploadedBy: req.staff.sub, expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000), chunks: [] });
      return created(res, { uploadId: session.id, chunkSize: session.chunkSize, chunkCount: session.chunkCount });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Select an MP4 or WebM video no larger than 50 MB', 400, 'INVALID_VIDEO_UPLOAD');
      next(error);
    }
  });

  router.post('/admin/video-uploads/:uploadId/chunks/:index', staffAuth, requirePermission('asset.upload'), csrf.session, uploadVideoChunk, async (req, res, next) => {
    try {
      const { uploadId, index: rawIndex } = req.params;
      if (!mongoose.Types.ObjectId.isValid(uploadId)) return fail(res, 'Invalid video upload', 400, 'INVALID_ID');
      const index = Number(rawIndex);
      const upload = await VideoUpload.findOne({ _id: uploadId, uploadedBy: req.staff.sub });
      if (!upload || upload.expiresAt <= new Date()) return fail(res, 'Video upload expired; start again', 410, 'UPLOAD_EXPIRED');
      if (!Number.isInteger(index) || index < 0 || index >= upload.chunkCount || !Buffer.isBuffer(req.body) || !req.body.length) return fail(res, 'Invalid video chunk', 400, 'INVALID_VIDEO_CHUNK');
      const expectedSize = Math.min(upload.chunkSize, upload.totalSize - index * upload.chunkSize);
      if (req.body.length !== expectedSize) return fail(res, 'Video chunk size does not match the upload', 400, 'INVALID_VIDEO_CHUNK');
      const checksum = assetService.computeChecksum(req.body);
      const existing = await VideoUploadChunk.findOne({ uploadId: upload._id, index }).lean();
      if (existing) {
        if (existing.checksum !== checksum) return fail(res, 'This video chunk was already uploaded with different content', 409, 'VIDEO_CHUNK_CONFLICT');
        return success(res, { uploaded: true, index });
      }
      const bucket = assetService.getBucket();
      const stream = bucket.openUploadStream(`video-upload-${upload.id}-${index}`, { metadata: { kind: 'temporary_video_chunk', uploadId: upload._id, index } });
      const savedChunk = new Promise((resolve, reject) => { stream.once('finish', resolve); stream.once('error', reject); });
      stream.end(req.body);
      await savedChunk;
      try {
        await VideoUploadChunk.create({ uploadId: upload._id, index, fileId: stream.id, size: req.body.length, checksum });
      } catch (error) {
        await bucket.delete(stream.id).catch(() => {});
        if (error.code === 11000) {
          const winner = await VideoUploadChunk.findOne({ uploadId: upload._id, index }).lean();
          if (winner?.checksum === checksum) return success(res, { uploaded: true, index });
          return fail(res, 'This video chunk was already uploaded with different content', 409, 'VIDEO_CHUNK_CONFLICT');
        }
        throw error;
      }
      return success(res, { uploaded: true, index });
    } catch (error) { next(error); }
  });

  router.post('/admin/video-uploads/:uploadId/complete', staffAuth, requirePermission('asset.upload'), csrf.session, async (req, res, next) => {
    let prepared;
    let chunks = [];
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.uploadId)) return fail(res, 'Invalid video upload', 400, 'INVALID_ID');
      const upload = await VideoUpload.findOne({ _id: req.params.uploadId, uploadedBy: req.staff.sub });
      if (!upload || upload.expiresAt <= new Date()) return fail(res, 'Video upload expired; start again', 410, 'UPLOAD_EXPIRED');
      chunks = await VideoUploadChunk.find({ uploadId: upload._id }).sort({ index: 1 }).lean();
      if (chunks.length !== upload.chunkCount || chunks.some((chunk, index) => chunk.index !== index) || chunks.reduce((total, chunk) => total + chunk.size, 0) !== upload.totalSize) return fail(res, 'Video upload is incomplete', 409, 'UPLOAD_INCOMPLETE');
      const bucket = assetService.getBucket();
      const videoBuffer = Buffer.allocUnsafe(upload.totalSize);
      let offset = 0;
      for (const chunk of chunks) {
        for await (const part of bucket.openDownloadStream(chunk.fileId)) {
          part.copy(videoBuffer, offset);
          offset += part.length;
        }
      }
      if (offset !== upload.totalSize) return fail(res, 'Uploaded video data is incomplete', 409, 'UPLOAD_INCOMPLETE');
      prepared = await assetService.prepareMediaVideo(videoBuffer, { originalFilename: upload.originalFilename, uploadedBy: req.staff.sub, maxBytes: MAX_VIDEO_BYTES });
      const asset = prepared.created
        ? await withAuditedMutation(req, { action: 'asset.upload', entity: 'asset', diff: { fields: ['assetType', 'filename', 'checksum'] } }, async (session) => {
          const [saved] = await Asset.create([prepared.asset], { session }); return saved;
        })
        : prepared.asset;
      await Promise.all(chunks.map((chunk) => bucket.delete(chunk.fileId).catch(() => {})));
      await VideoUploadChunk.deleteMany({ uploadId: upload._id });
      await upload.deleteOne();
      return created(res, asset);
    } catch (error) {
      if (prepared?.created) await Promise.all(prepared.fileIds.map((fileId) => assetService.getBucket().delete(fileId).catch(() => {})));
      next(error);
    }
  });

  router.delete('/admin/video-uploads/:uploadId', staffAuth, requirePermission('asset.upload'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.uploadId)) return fail(res, 'Invalid video upload', 400, 'INVALID_ID');
      const upload = await VideoUpload.findOne({ _id: req.params.uploadId, uploadedBy: req.staff.sub });
      if (!upload) return success(res, { deleted: true });
      const chunks = await VideoUploadChunk.find({ uploadId: upload._id }).select('fileId').lean();
      await Promise.all([
        ...(upload.chunks || []).map((chunk) => assetService.getBucket().delete(chunk.fileId).catch(() => {})),
        ...chunks.map((chunk) => assetService.getBucket().delete(chunk.fileId).catch(() => {})),
      ]);
      await VideoUploadChunk.deleteMany({ uploadId: upload._id });
      await upload.deleteOne();
      return success(res, { deleted: true });
    } catch (error) { next(error); }
  });

  router.delete('/admin/videos/:id', staffAuth, requirePermission('asset.delete'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid video ID', 400, 'INVALID_ID');
      const deleted = await withAuditedMutation(req, {
        action: 'asset.delete', entity: 'asset', diff: { fields: ['video'] },
      }, async (session) => {
        const asset = await Asset.findById(req.params.id).session(session).select('_id assetType').lean();
        if (!asset) throw new AppError('Video not found', 404, 'NOT_FOUND');
        if (asset.assetType !== 'video') throw new AppError('Only video assets can be deleted here', 400, 'INVALID_ASSET');
        await assetService.deleteAsset(asset._id, { session });
        return { _id: asset._id };
      });
      return success(res, { deleted: true, id: String(deleted._id) });
    } catch (error) { next(error); }
  });

  router.get('/:id{/:variant}', async (req, res, next) => {
    try {
      const variant = req.params.variant || 'original';
      if (req.headers.range) {
        const rangeAsset = await Asset.findById(req.params.id);
        if (!rangeAsset || rangeAsset.status === 'pending_delete') return fail(res, 'Asset not found', 404, 'NOT_FOUND');
        if (rangeAsset.mimeType.startsWith('video/')) {
          const asset = rangeAsset;
          const total = asset.size;
          const range = parseVideoRange(req.headers.range, total);
          if (!range) {
            res.set('Content-Range', `bytes */${total}`);
            res.set('Accept-Ranges', 'bytes');
            return res.status(416).end();
          }
          const { start, end } = range;
          const { stream: rangeStream } = await assetService.getAssetRangeStream(asset, start, end);

          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': asset.mimeType,
            'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
          });
          rangeStream.on('error', (error) => {
            if (res.headersSent) return res.destroy(error);
            return next(error);
          });
          return rangeStream.pipe(res);
        }
      }

      const { stream, asset, contentType, size } = await assetService.getAssetStream(req.params.id, variant);

      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
        ...(asset.mimeType.startsWith('video/') ? { 'Accept-Ranges': 'bytes' } : {}),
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
