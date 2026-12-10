const mongoose = require('mongoose');

const systemSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'system', unique: true },
    sitemap: {
      lastGeneratedAt: Date,
      status: String,
      fileAssetId: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    },
    analytics: {
      ga4Id: String,
      gtmId: String,
      metaPixelId: String,
      enabled: { type: Boolean, default: false },
      consentRequired: { type: Boolean, default: true },
    },
  },
  { timestamps: true, collection: 'system_settings' },
);

module.exports = mongoose.model('SystemSettings', systemSettingsSchema);
