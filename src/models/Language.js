const mongoose = require('mongoose');

const languageSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, lowercase: true, trim: true },
    direction: { type: String, enum: ['ltr', 'rtl'], default: 'ltr' },
    isDefault: { type: Boolean, default: false },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  },
  { timestamps: true, collection: 'languages' },
);

languageSchema.index({ code: 1 }, { unique: true });

module.exports = mongoose.model('Language', languageSchema);
