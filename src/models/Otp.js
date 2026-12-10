const mongoose = require('mongoose');

const otpSchema = new mongoose.Schema(
  {
    purpose: { type: String, required: true },
    target: { type: String, required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    resendCount: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'otps' },
);

otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
otpSchema.index({ purpose: 1, target: 1 });

module.exports = mongoose.model('Otp', otpSchema);
