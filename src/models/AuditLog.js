const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema(
  {
    actor: {
      type: { type: String, enum: ['staff', 'user', 'system'] },
      id: mongoose.Schema.Types.ObjectId,
      name: String,
    },
    action: { type: String, required: true },
    entity: { type: String, required: true },
    entityId: mongoose.Schema.Types.ObjectId,
    diff: mongoose.Schema.Types.Mixed,
    ip: String,
    at: { type: Date, default: Date.now },
  },
  { collection: 'audit_logs' },
);

auditLogSchema.index({ entity: 1, entityId: 1, at: -1 });
auditLogSchema.index({ at: -1 });

module.exports = mongoose.model('AuditLog', auditLogSchema);
