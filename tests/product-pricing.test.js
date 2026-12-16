import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import dbHelpers from './helpers/db.js';
import pricing from '../src/services/product-pricing.service.js';

const { setupDB, teardownDB } = dbHelpers;
const { formulaQuote, formulaPricePaise, repriceFormulaProducts } = pricing;
// The service registers these models; reuse them rather than compiling them twice.
const [MetalRate, DiamondRate, Product] = ['MetalRate', 'DiamondRate', 'Product'].map((name) => mongoose.model(name));
const Category = mongoose.models.Category || (await import('../src/models/Category.js')).default;
const D = (value) => mongoose.Types.Decimal128.fromString(String(value));
const past = new Date('2026-01-01T00:00:00.000Z');

// Rows 1 and 4 of "New Photoshoot Excell Updated.xlsx" (gold rates 22K ₹10,950 and 18K ₹9,055; diamonds ₹75,000/ct).
const row1 = { grossWeightG: D('8.98'), diamondWeightCt: D('1.4'), wastagePercent: 15, makingChargePerG: D('1500'), goldKarat: 22, clarity: 'VVS', color: 'EF', taxPercent: 3 };
const row4 = { grossWeightG: D('5.73'), diamondWeightCt: D('0.54'), wastagePercent: 15, makingChargePerG: D('1500'), goldKarat: 18, clarity: 'VVS', color: 'EF', taxPercent: 3 };

describe('spreadsheet jewellery price formula', () => {
  beforeAll(setupDB, 180000);
  afterAll(teardownDB);
  beforeEach(async () => {
    await Promise.all([MetalRate.deleteMany({}), DiamondRate.deleteMany({}), Product.deleteMany({}), Category.deleteMany({})]);
    await MetalRate.create([
      { metal: 'gold', karat: 22, ratePerG: D('10950'), effectiveFrom: past },
      { metal: 'gold', karat: 18, ratePerG: D('9055'), effectiveFrom: past },
    ]);
    await DiamondRate.create({ quality: 'EF-VVS', ratePerCt: D('75000'), effectiveFrom: past });
  });

  it('matches spreadsheet row 1 (22K traditional earring): total ₹4,51,264.45', async () => {
    const quote = await formulaQuote(row1, 22);
    expect(quote.netWeightG).toBe(8.7);
    expect(quote.rows.map(({ valuePaise }) => valuePaise)).toEqual([
      9526500, // gold 8.70 g × ₹10,950
      23785583, // VA ₹27,339.75 × 8.70 g  → gold value N = ₹3,33,120.83
      10500000, // diamond 1.4 ct × ₹75,000
    ]);
    expect(quote).toMatchObject({ subtotalPaise: 43812083, gstPercent: 3, gstPaise: 1314362, grandTotalPaise: 45126445 });
  });

  it('matches spreadsheet row 4 (18K earring) to within a paisa', async () => {
    const quote = await formulaQuote(row4, 18);
    expect(quote.subtotalPaise).toBe(18174759); // sheet Q6 ₹1,81,747.586
    // Sheet U6 is ₹1,87,200.0138; each line is rounded to the paisa before GST here, so ₹1,87,200.02.
    expect(quote.grandTotalPaise).toBe(18720002);
  });

  it('uses the admin diamond rate for the product quality and falls back to EF-VVS', async () => {
    await DiamondRate.create({ quality: 'GH-SI', ratePerCt: D('50000'), effectiveFrom: past });
    const gh = await formulaQuote({ ...row1, color: 'GH', clarity: 'SI' }, 22);
    expect(gh.diamondRatePerCt).toBe(50000);
    const unknown = await formulaQuote({ ...row1, color: 'IJ', clarity: 'I1' }, 22);
    expect(unknown.diamondRatePerCt).toBe(75000);
  });

  it('stores the formula price on products and re-prices them when a rate changes', async () => {
    const category = await Category.create({ name: 'Earrings', slug: 'earrings' });
    const product = await Product.create({ ...row1, sku: 'TEST-1', slug: 'test-1', name: 'Test earring', category: category._id, pricePaise: 0 });
    expect(await formulaPricePaise(product.toObject())).toBe(45126445);

    await MetalRate.create({ metal: 'gold', karat: 22, ratePerG: D('11000'), effectiveFrom: new Date(Date.now() - 1000) });
    const result = await repriceFormulaProducts();
    expect(result).toMatchObject({ checked: 1, updated: 1, failed: 0 });
    const repriced = await Product.findById(product._id).lean();
    expect(repriced.pricePaise).toBe(await formulaPricePaise(repriced));
    expect(repriced.pricePaise).toBeGreaterThan(45126445);
  });

  it('leaves manual-override products alone', async () => {
    expect(await formulaPricePaise({ ...row1, pricingMode: 'override' })).toBeNull();
  });
});
