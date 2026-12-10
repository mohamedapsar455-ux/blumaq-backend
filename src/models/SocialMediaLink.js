const mongoose = require('mongoose');

const socialMediaLinkSchema = new mongoose.Schema(
  {
    name: { type: String, enum: ['youtube', 'facebook', 'instagram', 'whatsapp'], required: true },
    link: { type: String, required: true, trim: true },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  },
  { timestamps: true, collection: 'social_media_links' },
);

socialMediaLinkSchema.index({ name: 1 }, { unique: true });

module.exports = mongoose.model('SocialMediaLink', socialMediaLinkSchema);
