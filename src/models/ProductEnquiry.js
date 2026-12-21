const mongoose = require('mongoose');

const productEnquirySchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    sampleFile: mongoose.Schema.Types.ObjectId,
    // Signed-in customer who sent it (shown under Account > Enquiry Status); absent for guests.
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    productSnapshot: { sku: String, name: String },
    name: { type: String, required: true, trim: true },
    mobile: { type: String, trim: true },
    email: { type: String, lowercase: true, trim: true },
    location: String,
    message: { type: String, trim: true },
    source: { type: String, enum: ['product_enquiry', 'customization'], default: 'product_enquiry', index: true },
    whatsappOptIn: { type: Boolean, default: false },
    status: { type: String, enum: ['new', 'in_progress', 'resolved'], default: 'new' },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' },
    resolvedAt: Date,
    ipHash: String,
    userAgent: String,
  },
  { timestamps: true, collection: 'product_enquiries' },
);

module.exports = mongoose.model('ProductEnquiry', productEnquirySchema);
