import { describe, it, expect } from 'vitest';
import pricingChart from '../src/services/price-chart.service.js';
const { calculatePriceChartRows, goldValuePaise } = pricingChart;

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
});
