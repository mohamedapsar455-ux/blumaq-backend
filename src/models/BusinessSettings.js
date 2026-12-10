const mongoose = require('mongoose');

const businessSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'business', unique: true },
    maintenanceMode: { type: Boolean, default: false },
    company: {
      name: { type: String, default: 'Blumaq Diamonds' },
      phone: String,
      email: String,
      address: String,
      latitude: Number,
      longitude: Number,
      timeZone: { type: String, default: 'Asia/Kolkata' },
      country: { type: String, default: 'India' },
    },
    whatsapp: String,
    extraPhones: [String],
    business: {
      currencyPosition: { type: String, enum: ['left', 'right'], default: 'left' },
      forgotPasswordVia: { type: String, enum: ['email', 'phone'], default: 'email' },
      otpVerification: { type: Boolean, default: false },
      emailVerification: { type: Boolean, default: false },
      orderVerification: { type: Boolean, default: false },
      copyrightText: String,
      paginationSize: { type: Number, default: 20 },
      decimalDigits: { type: Number, default: 0 },
    },
    branding: {
      primaryColor: { type: String, default: '#0c1b2f' },
      secondaryColor: { type: String, default: '#c39a5c' },
      headerLogo: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
      footerLogo: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
      favicon: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
      loadingGif: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
      appLogo: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    },
    storeHours: String,
    footer: {
      columns: mongoose.Schema.Types.Mixed,
      links: mongoose.Schema.Types.Mixed,
    },
    seoBlock: mongoose.Schema.Types.Mixed,
  },
  { timestamps: true, collection: 'business_settings' },
);

module.exports = mongoose.model('BusinessSettings', businessSettingsSchema);
