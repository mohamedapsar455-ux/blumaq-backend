const mongoose = require('mongoose');
const { GridFSBucket } = require('mongodb');
const crypto = require('crypto');
const sharp = require('sharp');
const Asset = require('../models/Asset');
const { AppError } = require('../utils/AppError');
const { logger } = require('../utils/logger');

const BUCKET_NAME = 'media';
const VARIANT_WIDTHS = { s: 560, m: 900, l: 1300 };
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const VIDEO_MIMES = ['video/mp4', 'video/webm'];
const ALLOWED_MIMES = [...IMAGE_MIMES, ...VIDEO_MIMES, 'image/x-icon'];

let bucket;
let bucketDatabase;

function getBucket() {
  const database = mongoose.connection.db;
  if (!database) throw new AppError('Database connection is unavailable', 503, 'DATABASE_UNAVAILABLE');
  if (bucketDatabase !== database) {
    bucket = new GridFSBucket(database, { bucketName: BUCKET_NAME });
    bucketDatabase = database;
  }
  return bucket;
}

function computeChecksum(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function uploadToGridFS(bucket, buffer, filename, metadata) {
  return new Promise((resolve, reject) => {
    const stream = bucket.openUploadStream(filename, { metadata });
    stream.on('finish', () => resolve(stream.id));
    stream.on('error', async (error) => {
      await deleteFromGridFS(bucket, stream.id);
      reject(error);
    });
    stream.end(buffer);
  });
}

async function prepareCategoryImage(buffer, { maxBytes = 5 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > maxBytes) {
    throw new AppError('Category image must be between 1 byte and 5 MB', 413, 'IMAGE_SIZE');
  }

  const { fileTypeFromBuffer } = await import('file-type');
  const detected = await fileTypeFromBuffer(buffer);
  const mimeTypes = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  const mimeType = mimeTypes[detected?.ext];
  if (!mimeType) throw new AppError('Use a JPEG, PNG, or WebP image', 415, 'UNSUPPORTED_MEDIA');

  const options = { limitInputPixels: 40_000_000, failOn: 'error' };
  let metadata;
  try {
    const image = sharp(buffer, options);
    metadata = await image.metadata();
    if (!metadata.width || !metadata.height || metadata.width * metadata.height > 40_000_000 || metadata.pages > 1) {
      throw new AppError('Category image dimensions exceed the supported limit', 400, 'INVALID_IMAGE');
    }
    if (metadata.width !== metadata.height) {
      throw new AppError('Category image must be square (1:1)', 400, 'INVALID_IMAGE_RATIO');
    }
    // Force a full decode so truncated/corrupt payloads do not pass a header-only check.
    await image.rotate().toBuffer();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('The uploaded image is corrupt or unsupported', 400, 'INVALID_IMAGE');
  }

  const checksum = computeChecksum(buffer);
  const existing = await Asset.findOne({
    checksum, assetType: 'category_image', status: 'active', visibility: 'public',
  });
  if (existing) return { asset: existing, created: false, fileIds: [] };

  const bucket = getBucket();
  const assetId = new mongoose.Types.ObjectId();
  const fileIds = [];
  try {
    const generated = await generateVariants(buffer, checksum, bucket, assetId);
    fileIds.push(...generated.variants.map(({ fileId }) => fileId));
    const sanitizedName = (detected.ext === 'jpg' ? 'category.jpg' : `category.${detected.ext}`);
    return {
      asset: {
        _id: assetId,
        fileId: generated.variants.find(({ name }) => name === 'original').fileId,
        filename: sanitizedName,
        originalFilename: sanitizedName,
        mimeType,
        size: buffer.length,
        width: metadata.width,
        height: metadata.height,
        assetType: 'category_image',
        variants: generated.variants,
        alt: '',
        checksum,
        visibility: 'public',
        status: 'active',
        uploadedBy: 'staff',
        usage: [],
      },
      created: true,
      fileIds,
    };
  } catch (error) {
    for (const fileId of fileIds) await deleteFromGridFS(bucket, fileId);
    throw error;
  }
}

// General media uploads use the same decoded-image and GridFS variant pipeline as
// category logos, without imposing the category-specific square constraint.
async function prepareMediaImage(buffer, { assetType, originalFilename, uploadedBy, visibility = 'public', maxBytes = 10 * 1024 * 1024 } = {}) {
  const allowedTypes = ['product_image', 'product_thumbnail', 'video_thumbnail', 'banner', 'collection', 'lifestyle', 'promo', 'blog', 'seo', 'decorative', 'other'];
  if (!allowedTypes.includes(assetType)) throw new AppError('Unsupported image asset type', 400, 'INVALID_ASSET_TYPE');
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > maxBytes) {
    throw new AppError('Image must be between 1 byte and 10 MB', 413, 'IMAGE_SIZE');
  }
  const { fileTypeFromBuffer } = await import('file-type');
  const detected = await fileTypeFromBuffer(buffer);
  const mimeTypes = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  const mimeType = mimeTypes[detected?.ext];
  if (!mimeType) throw new AppError('Use a JPEG, PNG, or WebP image', 415, 'UNSUPPORTED_MEDIA');
  let metadata;
  try {
    const image = sharp(buffer, { limitInputPixels: 40_000_000, failOn: 'error' });
    metadata = await image.metadata();
    if (!metadata.width || !metadata.height || metadata.width * metadata.height > 40_000_000 || metadata.pages > 1) {
      throw new AppError('Image dimensions exceed the supported limit', 400, 'INVALID_IMAGE');
    }
    await image.rotate().toBuffer();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('The uploaded image is corrupt or unsupported', 400, 'INVALID_IMAGE');
  }
  const checksum = computeChecksum(buffer);
  const existing = await Asset.findOne({ checksum, assetType, status: 'active' });
  if (existing) return { asset: existing, created: false, fileIds: [] };
  const bucket = getBucket();
  const assetId = new mongoose.Types.ObjectId();
  let fileIds = [];
  try {
    const generated = await generateVariants(buffer, checksum, bucket, assetId);
    fileIds = generated.variants.map(({ fileId }) => fileId);
    const safeName = String(originalFilename || `upload.${detected.ext}`).replace(/[^a-zA-Z0-9._-]/g, '-').slice(-120).toLowerCase();
    return {
      asset: {
        _id: assetId,
        fileId: generated.variants.find(({ name }) => name === 'original').fileId,
        filename: safeName || `upload.${detected.ext}`,
        originalFilename: safeName || `upload.${detected.ext}`,
        mimeType, size: buffer.length, width: metadata.width, height: metadata.height,
        assetType, variants: generated.variants, alt: '', checksum, visibility,
        status: 'active', uploadedBy: uploadedBy || 'staff', usage: [],
      },
      created: true,
      fileIds,
    };
  } catch (error) {
    for (const fileId of fileIds) await deleteFromGridFS(bucket, fileId);
    throw error;
  }
}

async function prepareMediaVideo(buffer, { originalFilename, uploadedBy, maxBytes = 50 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > maxBytes) throw new AppError('Video must be between 1 byte and 50 MB', 413, 'VIDEO_SIZE');
  const { fileTypeFromBuffer } = await import('file-type');
  const detected = await fileTypeFromBuffer(buffer);
  const mimeType = { mp4: 'video/mp4', webm: 'video/webm' }[detected?.ext];
  if (!mimeType) throw new AppError('Use an MP4 or WebM video', 415, 'UNSUPPORTED_MEDIA');
  const checksum = computeChecksum(buffer);
  const existing = await Asset.findOne({ checksum, assetType: 'video', status: 'active' });
  if (existing) return { asset: existing, created: false, fileIds: [] };
  const safeName = String(originalFilename || `reel.${detected.ext}`).replace(/[^a-zA-Z0-9._-]/g, '-').slice(-120).toLowerCase();
  const assetId = new mongoose.Types.ObjectId();
  const fileId = await uploadToGridFS(getBucket(), buffer, safeName, { assetId, checksum, contentType: mimeType, variant: 'original' });
  return { asset: { _id: assetId, fileId, filename: safeName || `reel.${detected.ext}`, originalFilename: String(originalFilename || safeName),
    mimeType, size: buffer.length, assetType: 'video', variants: [], alt: '', checksum, visibility: 'public', status: 'active',
    uploadedBy: uploadedBy || 'staff', usage: [] }, created: true, fileIds: [fileId] };
}

async function discardPreparedCategoryImage(prepared) {
  if (!prepared?.created || !prepared.fileIds?.length) return;
  const bucket = getBucket();
  for (const fileId of prepared.fileIds) await deleteFromGridFS(bucket, fileId);
}

async function deleteFromGridFS(bucket, fileId) {
  try {
    await bucket.delete(fileId);
  } catch (err) {
    logger.warn({ err, fileId }, 'GridFS delete failed (file may not exist)');
  }
}

async function generateVariants(buffer, checksum, bucket, assetId) {
  const variants = [];
  const createdFileIds = [];
  const meta = await sharp(buffer).metadata();
  try {
    for (const [name, maxWidth] of Object.entries(VARIANT_WIDTHS)) {
      if (meta.width && meta.width > maxWidth) {
        const resized = await sharp(buffer)
          .resize(maxWidth, null, { withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer();
        const vMeta = await sharp(resized).metadata();
        const fileId = await uploadToGridFS(bucket, resized, `${name}-${checksum.slice(0, 8)}.webp`, {
          assetId,
          checksum,
          contentType: 'image/webp',
          variant: name,
        });
        createdFileIds.push(fileId);
        variants.push({ name, fileId, width: vMeta.width, height: vMeta.height, size: resized.length, format: 'webp' });
      }
    }
    const originalFileId = await uploadToGridFS(bucket, buffer, `original-${checksum.slice(0, 8)}.webp`, {
      assetId, checksum, contentType: `image/${meta.format || 'webp'}`, variant: 'original',
    });
    createdFileIds.push(originalFileId);
    variants.push({ name: 'original', fileId: originalFileId, width: meta.width, height: meta.height, size: buffer.length, format: meta.format || 'unknown' });
    return { variants, width: meta.width, height: meta.height };
  } catch (error) {
    for (const fileId of createdFileIds) await deleteFromGridFS(bucket, fileId);
    throw error;
  }
}

async function uploadAsset({ buffer, originalFilename, mimeType, assetType, alt, visibility, uploadedBy }) {
  if (!ALLOWED_MIMES.includes(mimeType)) {
    throw new AppError(`MIME type ${mimeType} not allowed`, 415, 'UNSUPPORTED_MEDIA');
  }

  const checksum = computeChecksum(buffer);
  const bucket = getBucket();

  const existing = await Asset.findOne({ checksum, assetType, status: 'active' });
  if (existing) {
    return existing;
  }

  const sanitizedName = originalFilename
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .toLowerCase();

  const isImage = IMAGE_MIMES.includes(mimeType);
  const assetId = new mongoose.Types.ObjectId();

  let variants = [];
  let width, height;

  if (isImage) {
    await sharp(buffer).metadata();
    const result = await generateVariants(buffer, checksum, bucket, assetId);
    variants = result.variants;
    width = result.width;
    height = result.height;
  }

  const mainFileId = isImage
    ? variants.find((v) => v.name === 'original').fileId
    : await uploadToGridFS(bucket, buffer, sanitizedName, {
        assetId,
        checksum,
        contentType: mimeType,
        variant: 'original',
      });

  const asset = await Asset.create({
    _id: assetId,
    fileId: mainFileId,
    filename: sanitizedName,
    originalFilename,
    mimeType,
    size: buffer.length,
    width,
    height,
    assetType,
    variants,
    alt: alt || '',
    checksum,
    visibility: visibility || 'public',
    status: 'active',
    uploadedBy: uploadedBy || 'migration',
  });

  return asset;
}

async function getAssetStream(assetId, variant) {
  const asset = await Asset.findById(assetId);
  if (!asset || asset.status === 'pending_delete') {
    throw new AppError('Asset not found', 404, 'NOT_FOUND');
  }

  const bucket = getBucket();
  let fileId = asset.fileId;
  let contentType = asset.mimeType;
  let size = asset.size;

  if (variant && asset.variants.length > 0) {
    const v = asset.variants.find((vi) => vi.name === variant);
    if (v) {
      fileId = v.fileId;
      size = v.size;
      contentType = v.format === 'webp' ? 'image/webp' : asset.mimeType;
    }
  }

  const stream = bucket.openDownloadStream(fileId);
  return { stream, asset, contentType, fileId, size };
}

async function getAssetRangeStream(assetId, start, end) {
  const asset = assetId && typeof assetId === 'object' && assetId._id ? assetId : await Asset.findById(assetId);
  if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');

  const bucket = getBucket();
  const stream = bucket.openDownloadStream(asset.fileId, {
    start,
    end: end + 1,
  });
  return { stream, asset, start, end, total: asset.size };
}

async function deleteAsset(assetId, { session } = {}) {
  const assetQuery = Asset.findById(assetId);
  if (session) assetQuery.session(session);
  const asset = await assetQuery;
  if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');

  const activeUsage = asset.usage.filter((u) => u.model && u.docId);
  if (activeUsage.length > 0) {
    throw new AppError('Asset is in use', 409, 'ASSET_IN_USE');
  }

  const bucket = getBucket();

  for (const v of asset.variants) {
    await deleteFromGridFS(bucket, v.fileId);
  }
  if (!asset.variants.some((v) => v.fileId.equals(asset.fileId))) {
    await deleteFromGridFS(bucket, asset.fileId);
  }

  await Asset.findByIdAndDelete(assetId, session ? { session } : undefined);
  return { deleted: true };
}

async function linkUsage(assetId, model, docId, field) {
  await Asset.findByIdAndUpdate(assetId, {
    $addToSet: { usage: { model, docId, field } },
  });
}

async function unlinkUsage(assetId, model, docId, field) {
  await Asset.findByIdAndUpdate(assetId, {
    $pull: { usage: { model, docId, field } },
  });
}

module.exports = {
  getBucket,
  uploadAsset,
  prepareCategoryImage,
  prepareMediaImage,
  prepareMediaVideo,
  discardPreparedCategoryImage,
  getAssetStream,
  getAssetRangeStream,
  deleteAsset,
  linkUsage,
  unlinkUsage,
  computeChecksum,
  ALLOWED_MIMES,
  IMAGE_MIMES,
  VIDEO_MIMES,
};
