const mongoose = require('mongoose');

const dealOfDaySchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, unique: true },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    displayOrder: { type: Number, default: 0 },
  },
  { timestamps: true, collection: 'deal_of_day' },
);

module.exports = mongoose.model('DealOfDay', dealOfDaySchema);
