const mongoose = require('mongoose');

const PAGE_TYPES = ['terms-condition', 'privacy-policy', 'shipping-and-return', 'csr-policy'];

const pageSchema = new mongoose.Schema(
  {
    type: { type: String, enum: PAGE_TYPES, required: true },
    contentHtml: String,
    status: { type: String, enum: ['draft', 'published'], default: 'draft' },
    approved: { type: Boolean, default: false },
    publishedAt: Date,
    versions: [
      {
        contentHtml: String,
        savedAt: { type: Date, default: Date.now },
        savedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
      },
    ],
  },
  { timestamps: true, collection: 'pages' },
);

pageSchema.index({ type: 1 }, { unique: true });

module.exports = mongoose.model('Page', pageSchema);
module.exports.PAGE_TYPES = PAGE_TYPES;
