const mongoose = require('mongoose');

const migrationMapSchema = new mongoose.Schema(
  {
    source: { type: String, enum: ['static', 'mysql'], required: true },
    sourceKey: { type: String, required: true },
    targetModel: { type: String, required: true },
    targetId: { type: mongoose.Schema.Types.ObjectId, required: true },
    checksum: String,
    runId: String,
  },
  { timestamps: true, collection: 'migration_map' },
);

migrationMapSchema.index({ source: 1, sourceKey: 1 }, { unique: true });

module.exports = mongoose.model('MigrationMap', migrationMapSchema);
