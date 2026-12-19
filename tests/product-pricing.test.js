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

  it('prices row 1 (22K traditional earring): total ₹2,34,432.89', async () => {
    const quote = await formulaQuote(row1, 22);
    expect(quote.netWeightG).toBe(8.7);
    expect(quote.rows.map(({ valuePaise }) => valuePaise)).toEqual([
      9526500, // gold 8.70 g × ₹10,950
      2733975, // VA = wastage 1.305 g × ₹10,950 (₹14,289.75) + making 8.70 g × ₹1,500 (₹13,050), added once
      10500000, // diamond 1.4 ct × ₹75,000
    ]);
    expect(quote).toMatchObject({ subtotalPaise: 22760475, gstPercent: 3, gstPaise: 682814, grandTotalPaise: 23443289 });
  });

  it('prices row 4 (18K earring): total ₹1,10,700.58', async () => {
    const quote = await formulaQuote(row4, 18);
    // net 5.622 g: gold ₹50,907.21 + VA (₹7,636.08 + ₹8,433) ₹16,069.08 + diamond ₹40,500
    expect(quote.subtotalPaise).toBe(10747629);
    expect(quote.grandTotalPaise).toBe(11070058);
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
    expect(await formulaPricePaise(product.toObject())).toBe(23443289);

    await MetalRate.create({ metal: 'gold', karat: 22, ratePerG: D('11000'), effectiveFrom: new Date(Date.now() - 1000) });
    const result = await repriceFormulaProducts();
    expect(result).toMatchObject({ checked: 1, updated: 1, failed: 0 });
    const repriced = await Product.findById(product._id).lean();
    expect(repriced.pricePaise).toBe(await formulaPricePaise(repriced));
    expect(repriced.pricePaise).toBeGreaterThan(23443289);
  });

  it('charges nose pins ₹2,500/g making and leaves other categories on ₹1,500/g', async () => {
    const [nosePins, rings] = await Category.create([{ name: 'Nose Pins', slug: 'nosepins' }, { name: 'Rings', slug: 'rings' }]);
    // 22NP5109: 0.55 g gross, 0.06 ct, so 0.538 g net. Wastage 0.538 × 15% × ₹10,950 = ₹883.665.
    const pin = { grossWeightG: D('0.55'), diamondWeightCt: D('0.06'), wastagePercent: 15, makingChargePerG: D('1500'), goldKarat: 22, clarity: 'VVS', color: 'EF', taxPercent: 3 };
    const valueAdded = (quote) => quote.rows.find(({ component }) => component === 'VA charges');
    const asNosePin = await formulaQuote({ ...pin, category: nosePins._id }, 22);
    const asRing = await formulaQuote({ ...pin, category: rings._id }, 22);
    expect(valueAdded(asNosePin).valuePaise).toBe(Math.round((883.665 + 0.538 * 2500) * 100)); // ₹2,500 per gram
    expect(valueAdded(asRing).valuePaise).toBe(Math.round((883.665 + 0.538 * 1500) * 100)); // unchanged formula
    expect(valueAdded(asNosePin).rateLabel).toContain('making ₹2,500/g');
    expect(valueAdded(asRing).rateLabel).toContain('making ₹1,500/g');
    // The making charge grows with weight: 1 g more adds wastage and ₹2,500.
    const heavier = await formulaQuote({ ...pin, grossWeightG: D('1.55'), category: nosePins._id }, 22);
    expect(valueAdded(heavier).valuePaise - valueAdded(asNosePin).valuePaise).toBe(Math.round((0.15 * 10950 + 2500) * 100));
    // Same result with no making rate set, or with the category already loaded (the cart passes it that way).
    expect((await formulaQuote({ ...pin, makingChargePerG: null, category: nosePins._id }, 22)).grandTotalPaise).toBe(asNosePin.grandTotalPaise);
    expect((await formulaQuote({ ...pin, category: { _id: nosePins._id } }, 22)).grandTotalPaise).toBe(asNosePin.grandTotalPaise);
    // A nose pin given its own making rate keeps the per-gram formula.
    expect(valueAdded(await formulaQuote({ ...pin, makingChargePerG: D('1800'), category: nosePins._id }, 22)).rateLabel).toContain('making ₹1,800/g');
    // Stored list prices pick the rule up too.
    const stored = await Product.create({ ...pin, sku: 'TEST-NP', slug: 'test-np', name: 'Test nose pin', category: nosePins._id, pricePaise: 1 });
    await repriceFormulaProducts();
    expect((await Product.findById(stored._id).lean()).pricePaise).toBe(asNosePin.grandTotalPaise);
  });

  it('leaves manual-override products alone', async () => {
    expect(await formulaPricePaise({ ...row1, pricingMode: 'override' })).toBeNull();
  });
});
