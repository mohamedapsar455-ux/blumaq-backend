const mongoose = require('mongoose');

const sessionSchema = new mongoose.Schema(
  {
    subjectType: { type: String, enum: ['staff', 'user'], required: true },
    subject: { type: mongoose.Schema.Types.ObjectId, required: true, refPath: 'subjectType' === 'staff' ? 'Staff' : 'User' },
    refreshTokenHash: { type: String, required: true },
    previousRefreshTokenHash: String,
    usedRefreshTokenHashes: { type: [String], default: [] },
    tokenVersion: { type: Number, default: 0 },
    userAgent: String,
    ipHash: String,
    expiresAt: { type: Date, required: true },
    revokedAt: Date,
  },
  { timestamps: true, collection: 'sessions' },
);

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
sessionSchema.index({ subject: 1 });

module.exports = mongoose.model('Session', sessionSchema);
