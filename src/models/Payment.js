const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema(
  {
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    provider: { type: String, required: true },
    providerOrderId: String,
    providerPaymentId: { type: String, sparse: true },
    amountPaise: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'paid', 'failed', 'refunded'], default: 'pending' },
    signatureVerified: { type: Boolean, default: false },
    webhookEvents: [
      {
        id: { type: String, required: true },
        type: String,
        receivedAt: { type: Date, default: Date.now },
      },
    ],
    raw: mongoose.Schema.Types.Mixed,
  },
  { timestamps: true, collection: 'payments' },
);

paymentSchema.index(
  { provider: 1, providerPaymentId: 1 },
  { unique: true, partialFilterExpression: { providerPaymentId: { $type: 'string' } } },
);

module.exports = mongoose.model('Payment', paymentSchema);
