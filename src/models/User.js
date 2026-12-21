const mongoose = require('mongoose');

const addressSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true },
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    line1: { type: String, required: true, trim: true },
    line2: { type: String, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    pincode: { type: String, required: true, trim: true },
    country: { type: String, default: 'India', trim: true },
    isDefault: { type: Boolean, default: false },
  },
  { _id: true },
);

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    panHash: { type: String, select: false },
    passwordHash: { type: String, select: false },
    passwordResetCodeHash: { type: String, select: false },
    // Single-use reset link token (SHA-256 of the emailed value); shares passwordResetExpiresAt with the code.
    passwordResetTokenHash: { type: String, select: false },
    passwordResetExpiresAt: { type: Date, select: false },
    passwordResetAttempts: { type: Number, select: false },
    emailVerifiedAt: Date,
    phoneVerifiedAt: Date,
    avatar: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    status: {
      type: String,
      enum: ['active', 'blocked', 'deleted'],
      default: 'active',
    },
    addresses: {
      type: [addressSchema],
      validate: [
        (v) => v.length <= 10,
        'Maximum 10 addresses allowed',
      ],
    },
    tokenVersion: { type: Number, default: 0 },
    marketingConsent: {
      whatsapp: { type: Boolean, default: false },
      email: { type: Boolean, default: false },
      push: { type: Boolean, default: false },
      at: Date,
    },
    legacyId: { type: String, sparse: true },
  },
  { timestamps: true, collection: 'users' },
);

userSchema.index({ email: 1 }, { unique: true, sparse: true });
userSchema.index({ phone: 1 }, { unique: true, sparse: true });
userSchema.index({ panHash: 1 }, { unique: true, sparse: true });
userSchema.index({ passwordResetTokenHash: 1 }, { sparse: true });

module.exports = mongoose.model('User', userSchema);
