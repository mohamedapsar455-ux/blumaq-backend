const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema(
  {
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    provider: { type: String, required: true },
    providerOrderId: String,
    providerPaymentId: { type: String, sparse: true },
    amountPaise: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'paid', 'failed', 'cancelled', 'refunded'], default: 'pending' },
    // Provider error description for failed attempts (no card or personal data).
    failureReason: String,
    signatureVerified: { type: Boolean, default: false },
    webhookEvents: [
      {
        id: { type: String, required: true },
        // Written as { type: String } because a bare `type: String` here would make the array itself a string array.
        type: { type: String },
        receivedAt: { type: Date, default: Date.now },
      },
    ],
    raw: mongoose.Schema.Types.Mixed,
  },
  { timestamps: true, collection: 'payments' },
);

paymentSchema.index({ order: 1, createdAt: -1 });
paymentSchema.index({ provider: 1, providerOrderId: 1 });
paymentSchema.index(
  { provider: 1, providerPaymentId: 1 },
  { unique: true, partialFilterExpression: { providerPaymentId: { $type: 'string' } } },
);

module.exports = mongoose.model('Payment', paymentSchema);
