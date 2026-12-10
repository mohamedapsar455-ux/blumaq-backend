const mongoose = require('mongoose');

const blogCategorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, lowercase: true, trim: true },
    published: { type: Boolean, default: true },
    archivedAt: Date,
  },
  { timestamps: true, collection: 'blog_categories' },
);

blogCategorySchema.index({ slug: 1 }, { unique: true });
blogCategorySchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

module.exports = mongoose.model('BlogCategory', blogCategorySchema);
