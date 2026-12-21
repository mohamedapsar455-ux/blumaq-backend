const Payment = require('../models/Payment');

// The previous sparse compound index also indexed pending records because each
// has `provider` set and `providerPaymentId` missing. Rebuild it as a partial
// unique index so only actual provider payment IDs must be unique.
let repairPromise;

async function repairLegacyPaymentProviderIndex() {
  if (!repairPromise) {
    repairPromise = (async () => {
      const indexes = await Payment.collection.indexes();
      const legacy = indexes.filter((index) => {
        if (!index.unique) return false;
        const keys = Object.entries(index.key || {});
        const providerOnly = keys.length === 1 && keys[0][0] === 'provider' && keys[0][1] === 1;
        const oldCompound = keys.length === 2 && index.key.provider === 1
          && index.key.providerPaymentId === 1 && index.sparse && !index.partialFilterExpression;
        return providerOnly || oldCompound;
      });
      for (const index of legacy) await Payment.collection.dropIndex(index.name);
      await Payment.collection.createIndex(
        { provider: 1, providerPaymentId: 1 },
        { unique: true, partialFilterExpression: { providerPaymentId: { $type: 'string' } } },
      );
      return legacy.length > 0;
    })().catch((error) => {
      repairPromise = null;
      throw error;
    });
  }
  return repairPromise;
}

module.exports = { repairLegacyPaymentProviderIndex };
