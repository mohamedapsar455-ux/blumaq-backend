const mongoose = require('mongoose');

const customOrderSchema = new mongoose.Schema({
  reference: { type: String, required: true, unique: true, immutable: true },
  settingsVersion: { type: Number, required: true, min: 0 },
  customer: {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    requirements: { type: String, trim: true, maxlength: 3000, default: '' },
  },
  selections: { type: mongoose.Schema.Types.Mixed, required: true },
  selectionSnapshot: { type: mongoose.Schema.Types.Mixed, required: true },
  designFiles: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Asset' }],
  budgetPaise: { type: Number, min: 0 },
  advance: {
    type: { type: String, enum: ['percentage', 'fixed'] },
    configuredValue: { type: Number, min: 0 },
    amountPaise: { type: Number, min: 0 },
    budgetPaise: { type: Number, min: 0 },
  },
  payment: {
    provider: { type: String, trim: true, maxlength: 40 },
    providerOrderId: { type: String, trim: true, maxlength: 120 },
    providerPaymentId: { type: String, trim: true, maxlength: 120 },
    transactionId: { type: String, trim: true, maxlength: 160 },
    status: { type: String, enum: ['pending', 'paid', 'failed', 'refunded'], default: 'pending' },
    signatureVerified: { type: Boolean, default: false },
    paidAt: Date,
    webhookEvents: [{ id: { type: String, required: true }, type: String, receivedAt: { type: Date, default: Date.now } }],
  },
  status: { type: String, enum: ['new', 'contacted', 'in_progress', 'completed', 'cancelled'], default: 'new' },
  statusHistory: [{ status: { type: String, enum: ['new', 'contacted', 'in_progress', 'completed', 'cancelled'] }, at: { type: Date, default: Date.now }, by: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' }, note: { type: String, trim: true, maxlength: 500 } }],
  adminNotes: [{ note: { type: String, required: true, trim: true, maxlength: 2000 }, by: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff' }, at: { type: Date, default: Date.now } }],
  expiresAt: { type: Date, index: true },
}, { timestamps: true, collection: 'custom_orders', strict: 'throw' });

customOrderSchema.index({ 'payment.provider': 1, 'payment.providerPaymentId': 1 }, { unique: true, sparse: true });
customOrderSchema.index({ status: 1, createdAt: -1 });
customOrderSchema.index({ 'payment.status': 1, createdAt: -1 });

module.exports = mongoose.model('CustomOrder', customOrderSchema);
