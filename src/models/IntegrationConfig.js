const mongoose = require('mongoose');

const PROVIDERS = [
  'sms_releans', 'sms_twilio', 'sms_nexmo', 'sms_2factor', 'sms_msg91',
  'mail_smtp', 'razorpay', 'cod', 'recaptcha', 'google_maps',
  'fcm', 'login_google', 'login_apple', 'login_facebook',
];

const integrationConfigSchema = new mongoose.Schema(
  {
    provider: { type: String, enum: PROVIDERS, required: true },
    category: { type: String, enum: ['sms', 'mail', 'payment', 'security', 'maps', 'push', 'login'] },
    active: { type: Boolean, default: false },
    mode: { type: String, enum: ['test', 'live'], default: 'test' },
    publicConfig: mongoose.Schema.Types.Mixed,
    secretConfig: Buffer,
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  },
  { timestamps: true, collection: 'integration_configs' },
);

integrationConfigSchema.index({ provider: 1 }, { unique: true });

module.exports = mongoose.model('IntegrationConfig', integrationConfigSchema);
module.exports.PROVIDERS = PROVIDERS;
