const mongoose = require('mongoose');

const currencySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, uppercase: true, trim: true },
    symbol: { type: String, required: true },
    exchangeRate: { type: mongoose.Schema.Types.Decimal128, default: 1 },
    isDefault: { type: Boolean, default: false },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  },
  { timestamps: true, collection: 'currencies' },
);

currencySchema.index({ code: 1 }, { unique: true });

module.exports = mongoose.model('Currency', currencySchema);
