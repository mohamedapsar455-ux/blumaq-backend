// One-time import of the 39 blog posts from the previous Blumaq website (data/legacy-blogs).
// Each post is recorded in the migration map once it is in the database, so a post that staff later
// edit or delete is never imported again; a post that failed is retried on the next run.
const fs = require('fs');
const path = require('path');
const Blog = require('../models/Blog');
const Asset = require('../models/Asset');
const MigrationMap = require('../models/MigrationMap');
const { uploadAsset } = require('./asset.service');

const DATA_DIR = path.resolve(__dirname, '..', '..', 'data', 'legacy-blogs');
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const sourceKey = (slug) => `legacy-blog:${slug}`;
const encodeText = (value) => String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

function loadLegacyBlogs(dataDir = DATA_DIR) {
  const file = path.join(dataDir, 'blogs.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

async function importLegacyBlogs({ dataDir = DATA_DIR, dryRun = false } = {}) {
  const posts = loadLegacyBlogs(dataDir);
  const result = { total: posts.length, imported: 0, alreadyDone: 0, existingSlug: 0, failed: [] };
  if (!posts.length) return result;
  const done = new Set((await MigrationMap.find({ source: 'static', sourceKey: { $in: posts.map(({ slug }) => sourceKey(slug)) } }).select('sourceKey').lean())
    .map((row) => row.sourceKey));

  for (const post of posts) {
    if (done.has(sourceKey(post.slug))) { result.alreadyDone += 1; continue; }
    try {
      // A blog with this address already exists (made by staff): keep theirs and only record it.
      const existing = await Blog.findOne({ slug: post.slug }).select('_id').lean();
      if (existing) {
        if (!dryRun) await MigrationMap.create({ source: 'static', sourceKey: sourceKey(post.slug), targetModel: 'Blog', targetId: existing._id, runId: 'legacy-blogs' });
        result.existingSlug += 1;
        continue;
      }
      if (dryRun) { result.imported += 1; continue; }

      let image = null;
      if (post.image) {
        const buffer = fs.readFileSync(path.join(dataDir, 'images', post.image));
        const asset = await uploadAsset({ buffer, originalFilename: post.image, mimeType: MIME[path.extname(post.image).toLowerCase()] || 'image/png',
          assetType: 'blog', alt: post.title, visibility: 'public', uploadedBy: 'migration' });
        image = asset._id;
      }
      const blog = await Blog.create({
        title: post.title,
        slug: post.slug,
        description: encodeText(post.descriptionHtml),
        briefDescription: post.briefDescription,
        image,
        seo: { title: post.seoTitle, description: encodeText(post.seoDescription || ''), image },
        status: 'published',
        publishedAt: new Date(post.publishedAt),
      });
      if (image) {
        await Asset.updateOne({ _id: image }, { $addToSet: { usage: { $each: [
          { model: 'Blog', docId: blog._id, field: 'image' }, { model: 'Blog', docId: blog._id, field: 'seo.image' },
        ] } } });
      }
      await MigrationMap.create({ source: 'static', sourceKey: sourceKey(post.slug), targetModel: 'Blog', targetId: blog._id, runId: 'legacy-blogs' });
      result.imported += 1;
    } catch (error) {
      result.failed.push({ slug: post.slug, error: error.message });
    }
  }
  return result;
}

module.exports = { importLegacyBlogs, loadLegacyBlogs };
