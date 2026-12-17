const mongoose = require('mongoose');

// A product tag (Bridal, Bestseller, …). Unlike a category, a product can carry many tags.
// Products store the tag *name* in Product.tags, so shop links stay /shop?tag=<name>.
const tagSchema = new mongoose.Schema(
  {
    // Up to 60 characters from the admin; archived tags get a longer, unique name so the original can be reused.
    name: { type: String, required: true, trim: true, maxlength: 100 },
    slug: { type: String, required: true, lowercase: true, trim: true },
    description: { type: String, trim: true, maxlength: 300, default: '' },
    bannerImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    homeImage: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    showOnHome: { type: Boolean, default: true },
    // Listed in the site header and shop chips, like a category.
    showInNav: { type: Boolean, default: false },
    displayOrder: { type: Number, default: 0 },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    archivedAt: Date,
    archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  },
  { timestamps: true, collection: 'tags' },
);

tagSchema.index({ slug: 1 }, { unique: true });
tagSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
tagSchema.index({ status: 1, displayOrder: 1 });

module.exports = mongoose.model('Tag', tagSchema);
