const mongoose = require('mongoose');

const enquirySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true },
    email: { type: String, lowercase: true, trim: true },
    location: String,
    message: { type: String, required: true, trim: true },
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
