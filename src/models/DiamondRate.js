const mongoose = require('mongoose');

const diamondRateSchema = new mongoose.Schema(
  {
    quality: { type: String, required: true },
    ratePerCt: { type: mongoose.Schema.Types.Decimal128, required: true },
    effectiveFrom: { type: Date, required: true },
    setBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
  },
  { timestamps: true, collection: 'diamond_rates' },
);

diamondRateSchema.index({ quality: 1, effectiveFrom: -1 });
diamondRateSchema.index({ quality: 1, effectiveFrom: 1 }, { unique: true });

module.exports = mongoose.model('DiamondRate', diamondRateSchema);
