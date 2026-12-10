const mongoose = require('mongoose');

const blogSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, lowercase: true, trim: true },
    category: { type: mongoose.Schema.Types.ObjectId, ref: 'BlogCategory' },
    description: String,
    briefDescription: String,
    image: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    seo: { title: String, description: String, image: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' } },
    status: { type: String, enum: ['draft', 'published'], default: 'draft' },
    publishedAt: Date,
    author: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
    archivedAt: Date,
  },
  { timestamps: true, collection: 'blogs' },
);

blogSchema.index({ slug: 1 }, { unique: true });
blogSchema.index({ status: 1, publishedAt: -1 });

module.exports = mongoose.model('Blog', blogSchema);
