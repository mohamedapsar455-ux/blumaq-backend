const mongoose = require('mongoose');

const MODULES = [
  'dashboard',
  'order_management',
  'product_management',
  'promotion_management',
  'help_support',
  'reports_analytics',
  'user_management',
  'system_settings',
  'custom_jewellery_management',
];

const roleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    modules: [{ type: String, enum: MODULES }],
    permissions: [{ type: String, trim: true }],
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    isSystem: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
    archivedAt: Date,
    archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  },
  { timestamps: true, collection: 'roles' },
);

roleSchema.index(
  { name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 } },
);

module.exports = mongoose.model('Role', roleSchema);
module.exports.MODULES = MODULES;
