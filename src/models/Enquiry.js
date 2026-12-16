const mongoose = require('mongoose');

const enquirySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true },
    email: { type: String, lowercase: true, trim: true },
    location: String,
    message: { type: String, required: true, trim: true },
    // Which storefront form sent it; older records have none and are inferred when listed.
    source: { type: String, enum: ['contact', 'enquiry', 'custom_jewellery', 'appointment', 'general'], default: 'general', index: true },
    appointment: {
      mode: { type: String, enum: ['in_store', 'virtual'] },
      channel: String,
      date: String, // YYYY-MM-DD, store local (IST)
      time: String,
      productCode: String,
      productName: String,
    },
    sampleFile: { type: mongoose.Schema.Types.ObjectId },
    status: { type: String, enum: ['new', 'in_progress', 'resolved'], default: 'new' },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
    resolvedAt: Date,
    ipHash: String,
    userAgent: String,
  },
  { timestamps: true, collection: 'enquiries' },
);

module.exports = mongoose.model('Enquiry', enquirySchema);
