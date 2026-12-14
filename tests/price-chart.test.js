import { describe, it, expect } from 'vitest';
import pricingChart from '../src/services/price-chart.service.js';
const { calculatePriceChartRows, goldValuePaise, fallbackPriceChart } = pricingChart;

describe('product price chart arithmetic', () => {
  it('calculates gold values in paise without floating point drift', () => {
    expect(goldValuePaise('10265.5', '0.71')).toBe(728851);
  });

  it('subtracts the configured discount and adds 3% GST to the subtotal', () => {
    const quote = calculatePriceChartRows([
      { component: '18 KT', kind: 'gold', weightG: '1.25' },
      { component: 'Diamond', kind: 'charge', valuePaise: 100000 },
      { component: 'Discount', kind: 'discount', valuePaise: 5000 },
    ], '10000');
    expect(quote).toMatchObject({ subtotalPaise: 1345000, gstPercent: 3, gstPaise: 40350, grandTotalPaise: 1385350 });
    expect(quote.rows[0]).toMatchObject({ ratePerG: 10000, weightG: 1.25, valuePaise: 1250000 });
  });

  it('requires a configured gold row', () => {
    expect(() => calculatePriceChartRows([{ component: 'Diamond', kind: 'charge', valuePaise: 100 }], '10000'))
      .toThrow('A gold row must be configured for this product in Admin');
  });

  it('returns an on-request breakdown and the verified fixed total when Admin has not entered weights', () => {
    const quote = fallbackPriceChart({ pricePaise: 4522400 }, 22, '12540', new Date('2026-12-03T00:00:00.000Z'));
    expect(quote).toMatchObject({ ratePerG: '12540', complete: false, fixedTotal: true, grandTotalPaise: 4522400 });
    expect(quote.rows[0]).toMatchObject({ component: '22 KT', ratePerG: 12540, weightG: null, valuePaise: null });
    expect(quote.rows.find(({ component }) => component === 'Diamond').valuePaise).toBeNull();
  });

  it('uses an existing product gold weight for the fallback gold row', () => {
    const quote = fallbackPriceChart({ goldWeightG: '0.71', pricePaise: 4522400 }, 22, '12540', null);
    expect(quote.rows[0]).toMatchObject({ weightG: 0.71, valuePaise: 890340 });
  });
});
