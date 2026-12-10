const mongoose = require('mongoose');

const staffSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    passwordHash: { type: String, required: true, select: false },
    role: { type: mongoose.Schema.Types.ObjectId, ref: 'Role' },
    isSuperAdmin: { type: Boolean, default: false },
    image: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset' },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    mustChangePassword: { type: Boolean, default: false },
    tokenVersion: { type: Number, default: 0 },
    lastLoginAt: Date,
    passwordChangedAt: Date,
    legacyId: { type: String, sparse: true },
  },
  { timestamps: true, collection: 'staff' },
);

staffSchema.index({ email: 1 }, { unique: true });

module.exports = mongoose.model('Staff', staffSchema);
