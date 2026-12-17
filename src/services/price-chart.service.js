const { AppError } = require('../utils/AppError');

function goldValuePaise(ratePerG, weightG) {
  const parse = (value) => {
    const [whole, fraction = ''] = String(value).split('.');
    return { coefficient: BigInt(`${whole}${fraction}`), scale: fraction.length };
  };
  const rate = parse(ratePerG); const weight = parse(weightG);
  const numerator = rate.coefficient * weight.coefficient * 100n;
  const denominator = 10n ** BigInt(rate.scale + weight.scale);
  const rounded = (numerator + denominator / 2n) / denominator;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new AppError('Price chart value exceeds the supported amount', 422, 'PRICE_CHART_VALUE_TOO_LARGE');
  return Number(rounded);
}

function calculatePriceChartRows(configuredRows, ratePerG, { taxPercent = 3 } = {}) {
  const goldRows = configuredRows.filter((row) => row.kind === 'gold');
  if (!configuredRows.length || !goldRows.length) throw new AppError('A gold row must be configured for this product in Admin', 409, 'PRICE_CHART_NOT_CONFIGURED');
  let subtotalPaise = 0;
  const rows = configuredRows.map((row) => {
    const weightG = row.weightG == null ? null : Number(row.weightG.toString());
    const valuePaise = row.kind === 'gold'
      ? goldValuePaise(ratePerG, row.weightG.toString())
      : Number.isSafeInteger(row.valuePaise) ? row.valuePaise : 0;
    subtotalPaise += row.kind === 'discount' ? -valuePaise : valuePaise;
    if (!Number.isSafeInteger(subtotalPaise)) throw new AppError('Price chart total exceeds the supported amount', 422, 'PRICE_CHART_TOTAL_TOO_LARGE');
    // rateLabel / weightLabel are optional display text for non-gold rows (e.g. "₹75,000/ct", "0.93 ct").
    return { component: row.component, kind: row.kind, ratePerG: row.kind === 'gold' ? Number(ratePerG) : null, weightG, valuePaise,
      ...(row.rateLabel ? { rateLabel: row.rateLabel } : {}), ...(row.weightLabel ? { weightLabel: row.weightLabel } : {}) };
  });
  subtotalPaise = Math.max(0, subtotalPaise);
  const gstPercentValue = Number(taxPercent);
  const taxScale = BigInt(Math.round(gstPercentValue * 10000));
  const gstExact = (BigInt(subtotalPaise) * taxScale + 500000n) / 1000000n;
  if (gstExact > BigInt(Number.MAX_SAFE_INTEGER)) throw new AppError('GST value exceeds the supported amount', 422, 'PRICE_CHART_VALUE_TOO_LARGE');
  const gstPaise = Number(gstExact);
  const grandTotalPaise = subtotalPaise + gstPaise;
  if (!Number.isSafeInteger(grandTotalPaise)) throw new AppError('Price chart total exceeds the supported amount', 422, 'PRICE_CHART_TOTAL_TOO_LARGE');
  return { rows, subtotalPaise, gstPercent: gstPercentValue, gstPaise, grandTotalPaise, complete: true, fixedTotal: false };
}

function fallbackPriceChart(product, karat, ratePerG, rateEffectiveFrom) {
  const weightG = product.goldWeightG == null ? null : product.goldWeightG.toString();
  const goldValue = weightG && Number(weightG) > 0 ? goldValuePaise(ratePerG, weightG) : null;
  const storedAmount = (value) => Number.isSafeInteger(value) ? value : null;
  const rows = [
    { component: `${karat} KT`, kind: 'gold', ratePerG: Number(ratePerG), weightG: weightG == null ? null : Number(weightG), valuePaise: goldValue },
    { component: 'Diamond', kind: 'charge', ratePerG: null, weightG: product.diamondWeightCt == null ? null : Number(product.diamondWeightCt.toString()), valuePaise: storedAmount(product.diamondPricePaise) },
    { component: 'VA Charges', kind: 'charge', ratePerG: null, weightG: null, valuePaise: storedAmount(product.vaChargesPaise) },
    { component: 'HUID Hallmark Charges', kind: 'charge', ratePerG: null, weightG: null, valuePaise: storedAmount(product.huidChargesPaise) },
    { component: 'Certification Charges', kind: 'charge', ratePerG: null, weightG: null, valuePaise: storedAmount(product.certificationChargesPaise) },
    { component: 'Discount', kind: 'discount', ratePerG: null, weightG: null, valuePaise: storedAmount(product.discountPaise) },
  ];
  return {
    karat, currency: 'INR', ratePerG, rateEffectiveFrom, rows,
    subtotalPaise: storedAmount(product.subtotalPaise), gstPercent: 3,
    gstPaise: storedAmount(product.taxPaise), grandTotalPaise: storedAmount(product.pricePaise),
    originalPricePaise: Number.isSafeInteger(product.compareAtPaise) && product.compareAtPaise > Number(product.pricePaise || 0)
      ? product.compareAtPaise : Number(product.pricePaise || 0),
    complete: false, fixedTotal: true,
  };
}

module.exports = { goldValuePaise, calculatePriceChartRows, fallbackPriceChart };
