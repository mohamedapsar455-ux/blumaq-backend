const mongoose = require('mongoose');

const metalRateSchema = new mongoose.Schema(
  {
    metal: { type: String, enum: ['gold', 'silver'], required: true },
    karat: { type: Number, enum: [14, 18, 22, 24, 0], required: true },
    ratePerG: { type: mongoose.Schema.Types.Decimal128, required: true },
    effectiveFrom: { type: Date, required: true },
    setBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
    source: { type: String, default: 'manual' },
  },
  { timestamps: true, collection: 'metal_rates' },
);

metalRateSchema.index({ metal: 1, karat: 1, effectiveFrom: -1 });
metalRateSchema.index({ metal: 1, karat: 1, effectiveFrom: 1 }, { unique: true });

module.exports = mongoose.model('MetalRate', metalRateSchema);
