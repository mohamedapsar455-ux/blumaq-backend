const mongoose = require('mongoose');
const { GridFSBucket } = require('mongodb');
const crypto = require('crypto');
const { Readable } = require('node:stream');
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

function assetStorageProvider() {
  const provider = String(process.env.ASSET_STORAGE_PROVIDER || 'gridfs').toLowerCase();
  if (!['gridfs', 'cloudinary'].includes(provider)) throw new AppError('Unsupported asset storage provider', 500, 'ASSET_STORAGE_CONFIG');
  if (provider === 'cloudinary' && (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET)) {
    throw new AppError('Cloudinary storage is selected but its server credentials are incomplete', 503, 'ASSET_STORAGE_UNAVAILABLE');
  }
  return provider;
}

function cloudinarySignature(params) {
  const canonical = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join('&');
  return crypto.createHash('sha1').update(`${canonical}${process.env.CLOUDINARY_API_SECRET}`).digest('hex');
}

async function cloudinaryRequest(resourceType, action, params) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const timestamp = Math.floor(Date.now() / 1000);
  const signed = { ...params, timestamp };
  const form = new FormData();
  for (const [key, value] of Object.entries(signed)) form.append(key, String(value));
  form.append('api_key', apiKey);
  form.append('signature', cloudinarySignature(signed));
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud)}/${resourceType}/${action}`, { method: 'POST', body: form });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    logger.error({ status: response.status, providerCode: result.error?.http_code }, 'Cloudinary asset operation failed');
    throw new AppError('Cloudinary could not store the asset. Please retry.', 502, 'ASSET_STORAGE_ERROR');
  }
  return result;
}

async function uploadToCloudinary(buffer, { publicId, resourceType = 'image', mimeType }) {
  const params = { public_id: publicId, overwrite: true, unique_filename: false };
  const form = new FormData();
  const timestamp = Math.floor(Date.now() / 1000);
  const signed = { ...params, timestamp };
  for (const [key, value] of Object.entries(signed)) form.append(key, String(value));
  form.append('api_key', process.env.CLOUDINARY_API_KEY);
  form.append('signature', cloudinarySignature(signed));
  form.append('file', new Blob([buffer], { type: mimeType }), publicId.split('/').pop());
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(process.env.CLOUDINARY_CLOUD_NAME)}/${resourceType}/upload`, { method: 'POST', body: form });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    logger.error({ status: response.status, providerCode: result.error?.http_code }, 'Cloudinary upload failed');
    throw new AppError('Cloudinary could not store the asset. Please retry.', 502, 'ASSET_STORAGE_ERROR');
  }
  return result;
}

async function downloadGridFSFile(fileId) {
  const chunks = [];
  for await (const chunk of getBucket().openDownloadStream(fileId)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function migrateAssetToCloudinary(asset) {
  if (!asset || asset.visibility === 'private') return { skipped: true, reason: 'private_asset' };
  if (asset.storageProvider === 'cloudinary' && asset.cloudinaryUrl) return { skipped: true, reason: 'already_cloudinary' };
  assetStorageProviderForMigration();

  const sourceFiles = new Map();
  for (const variant of asset.variants || []) {
    if (variant.fileId) sourceFiles.set(String(variant.fileId), { fileId: variant.fileId, name: variant.name || 'variant', format: variant.format });
  }
  if (asset.fileId) sourceFiles.set(String(asset.fileId), { fileId: asset.fileId, name: 'original', format: asset.mimeType });
  if (!sourceFiles.size) throw new AppError('Asset has no stored file to migrate', 422, 'ASSET_FILE_MISSING');

  const uploaded = new Map();
  for (const source of sourceFiles.values()) {
    const file = await getBucket().find({ _id: source.fileId }).next();
    if (!file) throw new AppError(`Stored file for asset ${asset._id} is missing`, 422, 'ASSET_FILE_MISSING');
    const buffer = await downloadGridFSFile(source.fileId);
    const contentType = file.metadata?.contentType || (source.name === 'original' ? asset.mimeType : 'image/webp');
    const resourceType = contentType.startsWith('video/') ? 'video' : contentType.startsWith('image/') ? 'image' : 'raw';
    const publicId = `blumaq/migrated/${asset._id}/${source.name}`;
    const cloudFile = await uploadToCloudinary(buffer, { publicId, resourceType, mimeType: contentType });
    uploaded.set(String(source.fileId), { publicId: cloudFile.public_id, url: cloudFile.secure_url, resourceType });
  }

  const main = uploaded.get(String(asset.fileId));
  const variants = (asset.variants || []).map((variant) => {
    const cloudFile = uploaded.get(String(variant.fileId));
    return cloudFile ? { ...variant, cloudinaryUrl: cloudFile.url } : variant;
  });
  const update = await Asset.updateOne({ _id: asset._id, storageProvider: { $ne: 'cloudinary' } }, { $set: {
    storageProvider: 'cloudinary', cloudinaryPublicId: main.publicId,
    cloudinaryResourceType: main.resourceType, cloudinaryUrl: main.url, variants,
  } });
  if (update.modifiedCount) {
    for (const source of sourceFiles.values()) await deleteFromGridFS(getBucket(), source.fileId);
  }
  return { migrated: Boolean(update.modifiedCount), files: uploaded.size };
}

function assetStorageProviderForMigration() {
  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
    throw new AppError('Cloudinary storage credentials are incomplete', 503, 'ASSET_STORAGE_UNAVAILABLE');
  }
}

function cloudinaryVariantUrl(url, width) {
  return url.replace('/upload/', `/upload/w_${width},c_limit,f_webp,q_auto/`);
}

async function deleteCloudinaryAsset(publicId, resourceType = 'image') {
  if (!publicId) return;
  await cloudinaryRequest(resourceType, 'destroy', { public_id: publicId, invalidate: true });
}

async function cleanupPreparedAsset(prepared) {
  if (!prepared?.created) return;
  if (prepared.asset?.storageProvider === 'cloudinary') {
    await deleteCloudinaryAsset(prepared.asset.cloudinaryPublicId, prepared.asset.cloudinaryResourceType);
    return;
  }
  const provider = assetStorageProvider();
  const bucket = provider === 'gridfs' ? getBucket() : null;
  await Promise.all((prepared.fileIds || []).map((id) => deleteFromGridFS(bucket, id)));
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

  const provider = assetStorageProvider();
  const bucket = provider === 'gridfs' ? getBucket() : null;
  const assetId = new mongoose.Types.ObjectId();
  const fileIds = [];
  try {
    const generated = await generateVariants(buffer, checksum, bucket, assetId, { publicId: `blumaq/category_image/${checksum}` });
    fileIds.push(...generated.variants.map(({ fileId }) => fileId));
    const sanitizedName = (detected.ext === 'jpg' ? 'category.jpg' : `category.${detected.ext}`);
    return {
      asset: {
        _id: assetId,
        fileId: generated.variants.find(({ name }) => name === 'original').fileId,
        storageProvider: generated.storageProvider || 'gridfs',
        ...(generated.cloudinary ? { cloudinaryPublicId: generated.cloudinary.publicId, cloudinaryResourceType: 'image', cloudinaryUrl: generated.cloudinary.url } : {}),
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
  const provider = assetStorageProvider();
  const bucket = provider === 'gridfs' ? getBucket() : null;
  const assetId = new mongoose.Types.ObjectId();
  let fileIds = [];
  try {
    const generated = await generateVariants(buffer, checksum, bucket, assetId, { publicId: `blumaq/${assetType}/${checksum}` });
    fileIds = generated.variants.map(({ fileId }) => fileId);
    const safeName = String(originalFilename || `upload.${detected.ext}`).replace(/[^a-zA-Z0-9._-]/g, '-').slice(-120).toLowerCase();
    return {
      asset: {
        _id: assetId,
        fileId: generated.variants.find(({ name }) => name === 'original').fileId,
        storageProvider: generated.storageProvider || 'gridfs',
        ...(generated.cloudinary ? { cloudinaryPublicId: generated.cloudinary.publicId, cloudinaryResourceType: 'image', cloudinaryUrl: generated.cloudinary.url } : {}),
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
  if (assetStorageProvider() === 'cloudinary') {
    const uploaded = await uploadToCloudinary(buffer, { publicId: `blumaq/video/${checksum}`, resourceType: 'video', mimeType });
    return { asset: { _id: assetId, fileId: new mongoose.Types.ObjectId(), storageProvider: 'cloudinary', cloudinaryPublicId: uploaded.public_id,
      cloudinaryResourceType: 'video', cloudinaryUrl: uploaded.secure_url, filename: safeName || `reel.${detected.ext}`, originalFilename: String(originalFilename || safeName),
      mimeType, size: buffer.length, width: uploaded.width, height: uploaded.height, durationSec: uploaded.duration, assetType: 'video', variants: [], alt: '', checksum,
      visibility: 'public', status: 'active', uploadedBy: uploadedBy || 'staff', usage: [] }, created: true, fileIds: [] };
  }
  const fileId = await uploadToGridFS(getBucket(), buffer, safeName, { assetId, checksum, contentType: mimeType, variant: 'original' });
  return { asset: { _id: assetId, fileId, filename: safeName || `reel.${detected.ext}`, originalFilename: String(originalFilename || safeName),
    mimeType, size: buffer.length, assetType: 'video', variants: [], alt: '', checksum, visibility: 'public', status: 'active',
    uploadedBy: uploadedBy || 'staff', usage: [] }, created: true, fileIds: [fileId] };
}

async function discardPreparedCategoryImage(prepared) { await cleanupPreparedAsset(prepared); }

async function deleteFromGridFS(bucket, fileId) {
  try {
    await bucket.delete(fileId);
  } catch (err) {
    logger.warn({ err, fileId }, 'GridFS delete failed (file may not exist)');
  }
}

async function generateVariants(buffer, checksum, bucket, assetId, { publicId } = {}) {
  const variants = [];
  const createdFileIds = [];
  const meta = await sharp(buffer).metadata();
  if (assetStorageProvider() === 'cloudinary') {
    const uploaded = await uploadToCloudinary(buffer, { publicId, mimeType: `image/${meta.format || 'webp'}` });
    const cloudVariants = [];
    for (const [name, maxWidth] of Object.entries(VARIANT_WIDTHS)) {
      if (meta.width && meta.width > maxWidth) {
        const scale = maxWidth / meta.width;
        cloudVariants.push({ name, fileId: new mongoose.Types.ObjectId(), width: maxWidth, height: Math.round(meta.height * scale), format: 'webp', cloudinaryUrl: cloudinaryVariantUrl(uploaded.secure_url, maxWidth) });
      }
    }
    cloudVariants.push({ name: 'original', fileId: new mongoose.Types.ObjectId(), width: meta.width, height: meta.height, size: buffer.length, format: meta.format || 'unknown', cloudinaryUrl: uploaded.secure_url });
    return { variants: cloudVariants, width: meta.width, height: meta.height, storageProvider: 'cloudinary', cloudinary: { publicId: uploaded.public_id, url: uploaded.secure_url } };
  }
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
  const provider = assetStorageProvider();
  const bucket = provider === 'gridfs' ? getBucket() : null;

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
  let cloudinary;

  if (isImage) {
    await sharp(buffer).metadata();
    const result = await generateVariants(buffer, checksum, bucket, assetId, { publicId: `blumaq/${assetType}/${checksum}` });
    variants = result.variants;
    width = result.width;
    height = result.height;
    cloudinary = result.cloudinary;
  }

  const mainFileId = isImage
    ? variants.find((v) => v.name === 'original').fileId
    : provider === 'cloudinary'
      ? new mongoose.Types.ObjectId()
      : await uploadToGridFS(bucket, buffer, sanitizedName, {
        assetId,
        checksum,
        contentType: mimeType,
        variant: 'original',
      });

  if (!isImage && provider === 'cloudinary') cloudinary = await uploadToCloudinary(buffer, { publicId: `blumaq/${assetType}/${checksum}`, resourceType: mimeType.startsWith('video/') ? 'video' : 'raw', mimeType });

  const asset = await Asset.create({
    _id: assetId,
    fileId: mainFileId,
    storageProvider: provider,
    ...(cloudinary ? { cloudinaryPublicId: cloudinary.public_id, cloudinaryResourceType: mimeType.startsWith('video/') ? 'video' : isImage ? 'image' : 'raw', cloudinaryUrl: cloudinary.secure_url } : {}),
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

  let fileId = asset.fileId;
  let contentType = asset.mimeType;
  let size = asset.size;

  if (asset.storageProvider === 'cloudinary' && asset.cloudinaryUrl) {
    let url = asset.cloudinaryUrl;
    if (variant && asset.variants?.length) {
      const selected = asset.variants.find((item) => item.name === variant);
      if (selected?.cloudinaryUrl) { url = selected.cloudinaryUrl; contentType = selected.format === 'webp' ? 'image/webp' : contentType; size = selected.size || size; }
    }
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new AppError('Asset storage is temporarily unavailable', 502, 'ASSET_READ_ERROR');
    return { stream: Readable.fromWeb(response.body), asset, contentType: response.headers.get('content-type') || contentType, size: Number(response.headers.get('content-length')) || size };
  }

  const bucket = getBucket();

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

  if (asset.storageProvider === 'cloudinary' && asset.cloudinaryUrl) {
    const response = await fetch(asset.cloudinaryUrl, { headers: { Range: `bytes=${start}-${end}` } });
    if (response.status !== 206 || !response.body) throw new AppError('Asset storage could not serve the requested video range', 502, 'ASSET_READ_ERROR');
    return { stream: Readable.fromWeb(response.body), asset, start, end, total: asset.size };
  }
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

  if (asset.storageProvider === 'cloudinary') {
    await deleteCloudinaryAsset(asset.cloudinaryPublicId, asset.cloudinaryResourceType || 'image');
    await Asset.findByIdAndDelete(assetId, session ? { session } : undefined);
    return { deleted: true };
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
  cleanupPreparedAsset,
  migrateAssetToCloudinary,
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
