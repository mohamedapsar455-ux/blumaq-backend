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

function calculatePriceChartRows(configuredRows, ratePerG) {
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
    return { component: row.component, kind: row.kind, ratePerG: row.kind === 'gold' ? Number(ratePerG) : null, weightG, valuePaise };
  });
  subtotalPaise = Math.max(0, subtotalPaise);
  const gstPercent = 3;
  const gstExact = (BigInt(subtotalPaise) * BigInt(gstPercent) + 50n) / 100n;
  if (gstExact > BigInt(Number.MAX_SAFE_INTEGER)) throw new AppError('GST value exceeds the supported amount', 422, 'PRICE_CHART_VALUE_TOO_LARGE');
  const gstPaise = Number(gstExact);
  const grandTotalPaise = subtotalPaise + gstPaise;
  if (!Number.isSafeInteger(grandTotalPaise)) throw new AppError('Price chart total exceeds the supported amount', 422, 'PRICE_CHART_TOTAL_TOO_LARGE');
  return { rows, subtotalPaise, gstPercent, gstPaise, grandTotalPaise };
}

module.exports = { goldValuePaise, calculatePriceChartRows };
