const CustomOrderSettings = require('../models/CustomOrderSettings');
const CustomOrderSequence = require('../models/CustomOrderSequence');
const { DEFAULT_CUSTOM_ORDER_SETTINGS } = require('../config/custom-order-defaults');

async function ensureCustomOrderSettings() {
  try {
    await CustomOrderSettings.updateOne(
      { key: DEFAULT_CUSTOM_ORDER_SETTINGS.key },
      { $setOnInsert: DEFAULT_CUSTOM_ORDER_SETTINGS },
      { upsert: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    // A simultaneous first request can win the unique-key upsert race.
    if (error.code !== 11000) throw error;
  }
  // Seed settings documents created with the schema's empty ticker defaults.
  // The marker prevents later admin changes (including disabling the ticker)
  // from being replaced on subsequent public settings reads.
  const stored = await CustomOrderSettings.collection.findOne(
    { key: DEFAULT_CUSTOM_ORDER_SETTINGS.key }, { projection: { ticker: 1, tickerConfigured: 1 } },
  );
  if (stored && !stored.tickerConfigured) {
    const hasMessages = Array.isArray(stored.ticker?.messages) && stored.ticker.messages.length > 0;
    await CustomOrderSettings.collection.updateOne(
      { _id: stored._id, tickerConfigured: { $ne: true } },
      { $set: { ticker: hasMessages ? stored.ticker : DEFAULT_CUSTOM_ORDER_SETTINGS.ticker, tickerConfigured: true } },
    );
  }
  return CustomOrderSettings.findOne({ key: DEFAULT_CUSTOM_ORDER_SETTINGS.key });
}

async function nextCustomOrderReference(now = new Date()) {
  const year = now.getUTCFullYear();
  const sequenceId = `custom-order:${year}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const counter = await CustomOrderSequence.findOneAndUpdate(
        { _id: sequenceId },
        { $inc: { value: 1 } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
      );
      return `BQ-CUST-${year}-${String(counter.value).padStart(4, '0')}`;
    } catch (error) {
      if (error.code !== 11000 || attempt === 4) throw error;
    }
  }
  throw new Error('A unique custom order reference could not be allocated');
}

module.exports = { ensureCustomOrderSettings, nextCustomOrderReference };
