// Jewellery price formula (confirmed with the business, Dec 2026):
//   Net weight (G)  = Gross weight (F) − Diamond carats (H) / 5
//   Wastage (K)     = G × wastage% (grams of gold), valued at the gold rate
//   Making (L)      = making ₹/g × G   (₹1,500/g by default); nose pins: a flat ₹2,500, not by weight
//   VA (M)          = K + L                (a rupee amount, added once)
//   Gold value (N)  = gold rate × G + M
// The original spreadsheet used N = (gold rate + M) × G, which multiplied VA by the weight twice; that was dropped.
//   Diamond (P)     = diamond rate ₹/ct × H
//   Taxable (Q)     = N + P (+ HUID / certification − discount)
//   GST (T)         = Q × tax%            Total (U) = Q + T
// Gold and diamond rates come from the admin Rates page (a rate provider can feed the same records later).
const MetalRate = require('../models/MetalRate');
const DiamondRate = require('../models/DiamondRate');
const Product = require('../models/Product');
const Category = require('../models/Category');
const { AppError } = require('../utils/AppError');
const { calculatePriceChartRows, fallbackPriceChart } = require('./price-chart.service');

const DEFAULT_WASTAGE_PERCENT = 15;
const DEFAULT_MAKING_PER_G = 1500;
// Nose pins pay a flat ₹2,500 making charge instead of making ₹/g × net weight. It applies when a nose pin has
// no making rate of its own or still has the standard ₹1,500/g; a nose pin given any other rate keeps the
// per-gram formula. Other categories are unchanged.
const NOSE_PIN_SLUG = 'nosepins';
const NOSE_PIN_MAKING_FLAT = 2500;
const DEFAULT_DIAMOND_QUALITY = 'EF-VVS';

const num = (value) => (value == null || value === '' ? null : Number(value.toString()));
const qualityKey = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const rupeesToPaise = (rupees) => Math.round(rupees * 100);
const plainDecimal = (value) => Number(value.toFixed(6)).toString();

async function currentGoldRate(karat) {
  const record = await MetalRate.findOne({ metal: 'gold', karat, effectiveFrom: { $lte: new Date() } })
    .sort({ effectiveFrom: -1, _id: -1 }).select('ratePerG effectiveFrom').lean();
  if (!record) throw new AppError(`No current ${karat} KT gold rate is configured`, 409, 'GOLD_RATE_UNAVAILABLE');
  return { ratePerG: record.ratePerG.toString(), effectiveFrom: record.effectiveFrom };
}

// The latest admin rate per diamond quality; the product's own colour-clarity wins, then EF-VVS, then any quality.
async function currentDiamondRate(product) {
  const records = await DiamondRate.find({ effectiveFrom: { $lte: new Date() } })
    .sort({ effectiveFrom: -1, _id: -1 }).select('quality ratePerCt effectiveFrom').lean();
  const latest = new Map();
  for (const record of records) if (!latest.has(qualityKey(record.quality))) latest.set(qualityKey(record.quality), record);
  const wanted = [`${product.color || ''}${product.clarity || ''}`, `${product.clarity || ''}${product.color || ''}`, DEFAULT_DIAMOND_QUALITY]
    .map(qualityKey).filter(Boolean);
  const match = wanted.map((key) => latest.get(key)).find(Boolean) || records[0];
  if (match) return { ratePerCt: Number(match.ratePerCt.toString()), quality: match.quality };
  const own = num(product.diamondRatePerCt);
  if (own > 0) return { ratePerCt: own, quality: null };
  return null;
}

let nosePinCategoryId = null;
async function isNosePin(category) {
  if (!category) return false;
  if (category.slug) return category.slug === NOSE_PIN_SLUG;
  if (!nosePinCategoryId) nosePinCategoryId = (await Category.findOne({ slug: NOSE_PIN_SLUG }).select('_id').lean())?._id?.toString() || null;
  return Boolean(nosePinCategoryId) && String(category._id || category) === nosePinCategoryId;
}

// Making charge in rupees and how the price breakdown describes it.
async function makingChargeFor(product, net) {
  const own = num(product.makingChargePerG);
  if ((own == null || own === DEFAULT_MAKING_PER_G) && await isNosePin(product.category)) {
    return { amount: NOSE_PIN_MAKING_FLAT, label: `making ₹${NOSE_PIN_MAKING_FLAT.toLocaleString('en-IN')} (flat)` };
  }
  const perG = own ?? DEFAULT_MAKING_PER_G;
  return { amount: perG * net, label: `making ₹${perG.toLocaleString('en-IN')}/g` };
}

function netWeightOf(product) {
  const gross = num(product.grossWeightG);
  const carats = num(product.diamondWeightCt) || 0;
  const net = Number((gross - carats / 5).toFixed(6));
  if (!(net > 0)) throw new AppError('Gross weight must exceed diamond weight converted to grams', 409, 'PRICE_WEIGHT_INVALID');
  return { net, carats };
}

// Full spreadsheet quote for one karat. Rows sum exactly to the subtotal; GST is applied on the subtotal.
async function formulaQuote(product, karat) {
  const gold = await currentGoldRate(karat);
  const rate = Number(gold.ratePerG);
  const { net, carats } = netWeightOf(product);
  const wastagePercent = num(product.wastagePercent) ?? DEFAULT_WASTAGE_PERCENT;
  const makingCharge = await makingChargeFor(product, net);

  const wastage = net * wastagePercent / 100 * rate; // K
  const making = makingCharge.amount; // L
  const valueAdded = wastage + making; // M
  const diamond = carats > 0 ? await currentDiamondRate(product) : null;
  if (carats > 0 && !diamond) throw new AppError('No diamond rate is configured', 409, 'DIAMOND_RATE_UNAVAILABLE');

  const rows = [
    { component: `${karat} KT gold · ${plainDecimal(net)} g`, kind: 'gold', weightG: plainDecimal(net) },
    // Gold value N = rate × G + M, shown as rate × G (gold row) plus M (VA row).
    { component: 'VA charges', kind: 'charge', valuePaise: rupeesToPaise(valueAdded),
      rateLabel: `Wastage ${wastagePercent}% + ${makingCharge.label}`, weightLabel: `${plainDecimal(net)} g` },
    ...(carats > 0 ? [{ component: `Diamond${diamond.quality ? ` (${diamond.quality})` : ''}`, kind: 'charge', valuePaise: rupeesToPaise(carats * diamond.ratePerCt),
      rateLabel: `₹${diamond.ratePerCt.toLocaleString('en-IN')}/ct`, weightLabel: `${plainDecimal(carats)} ct` }] : []),
    ...(product.huidChargesPaise > 0 ? [{ component: 'HUID Hallmark Charges', kind: 'charge', valuePaise: product.huidChargesPaise }] : []),
    ...(product.certificationChargesPaise > 0 ? [{ component: 'Certification Charges', kind: 'charge', valuePaise: product.certificationChargesPaise }] : []),
  ];
  const tax = num(product.taxPercent) ?? 3;
  const beforeDiscount = calculatePriceChartRows(rows, gold.ratePerG, { taxPercent: 0 }).subtotalPaise;
  if (product.discount?.value > 0) {
    const discountPaise = product.discount.type === 'percentage'
      ? Math.round(beforeDiscount * Number(product.discount.value) / 100)
      : Math.round(Number(product.discount.value) * 100);
    rows.push({ component: 'Discount', kind: 'discount', valuePaise: Math.min(beforeDiscount, discountPaise) });
  }
  const calculated = calculatePriceChartRows(rows, gold.ratePerG, { taxPercent: tax });
  const undiscounted = beforeDiscount + Math.round(beforeDiscount * tax / 100);
  calculated.originalPricePaise = product.compareAtPaise > calculated.grandTotalPaise ? product.compareAtPaise : Math.max(undiscounted, calculated.grandTotalPaise);
  return {
    karat, currency: 'INR', ratePerG: gold.ratePerG, rateEffectiveFrom: gold.effectiveFrom,
    netWeightG: net, grossWeightG: num(product.grossWeightG), diamondRatePerCt: diamond?.ratePerCt ?? null, ...calculated,
  };
}

// Quote used by the product page and price approval. Products without a gross weight keep their manual chart.
async function buildPriceChartQuote(product, karat) {
  if (product.grossWeightG != null) return formulaQuote(product, karat);
  const { ratePerG: rate, effectiveFrom } = await currentGoldRate(karat);
  const configuredRows = product.priceChart || [];
  if (!configuredRows.length) return fallbackPriceChart(product, karat, rate, effectiveFrom);
  const goldRows = configuredRows.filter((row) => row.kind === 'gold');
  const effectiveRows = goldRows.length || !product.goldWeightG
    ? configuredRows
    : [{ component: 'Gold', kind: 'gold', weightG: product.goldWeightG }, ...configuredRows];
  if (!effectiveRows.some((row) => row.kind === 'gold')) return fallbackPriceChart(product, karat, rate, effectiveFrom);
  const calculated = calculatePriceChartRows(effectiveRows, rate);
  calculated.originalPricePaise = product.compareAtPaise > calculated.grandTotalPaise ? product.compareAtPaise : calculated.grandTotalPaise;
  return { karat, currency: 'INR', ratePerG: rate, rateEffectiveFrom: effectiveFrom, ...calculated };
}

const pricingKarat = (product) => ([18, 22].includes(product.goldKarat) ? product.goldKarat : 18);
const usesFormula = (product) => product.grossWeightG != null && product.pricingMode !== 'override';

// Stored list price (used for listings, sorting and the cart) for a formula-priced product.
async function formulaPricePaise(product) {
  if (!usesFormula(product)) return null;
  return (await formulaQuote(product, pricingKarat(product))).grandTotalPaise;
}

// Re-price every formula product after a gold or diamond rate changes. Returns counts for the audit trail.
async function repriceFormulaProducts() {
  const products = await Product.find({ grossWeightG: { $ne: null }, pricingMode: { $ne: 'override' }, archivedAt: null })
    .select('category grossWeightG diamondWeightCt wastagePercent makingChargePerG diamondRatePerCt taxPercent discount compareAtPaise huidChargesPaise certificationChargesPaise goldKarat clarity color pricingMode pricePaise')
    .lean();
  const updates = []; let failed = 0;
  for (const product of products) {
    try {
      const pricePaise = await formulaPricePaise(product);
      if (pricePaise != null && pricePaise !== product.pricePaise) {
        updates.push({ updateOne: { filter: { _id: product._id }, update: { $set: { pricePaise, priceComputedAt: new Date() } } } });
      }
    } catch { failed += 1; }
  }
  if (updates.length) await Product.bulkWrite(updates, { ordered: false });
  return { checked: products.length, updated: updates.length, failed };
}

module.exports = {
  DEFAULT_WASTAGE_PERCENT, DEFAULT_MAKING_PER_G, NOSE_PIN_MAKING_FLAT,
  buildPriceChartQuote, formulaQuote, formulaPricePaise, repriceFormulaProducts, usesFormula,
};
