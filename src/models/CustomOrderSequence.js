const mongoose = require('mongoose');

const sequenceSchema = new mongoose.Schema({
  _id: { type: String },
  value: { type: Number, min: 0, default: 0 },
}, { versionKey: false, collection: 'custom_order_sequences' });

module.exports = mongoose.model('CustomOrderSequence', sequenceSchema);
