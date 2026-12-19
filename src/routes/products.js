const express = require('express');
const { activeProductFilter, publicProductFilter } = require('../services/catalogue.service');
const mongoose = require('mongoose');
const { z } = require('zod');
const Product = require('../models/Product');
const Category = require('../models/Category');
const { validate } = require('../middleware/validate');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation, writeAuditEvent } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');
const { AppError } = require('../utils/AppError');
const Brand = require('../models/Brand');
const Asset = require('../models/Asset');
const { buildPriceChartQuote, formulaPricePaise, usesFormula } = require('../services/product-pricing.service');
const { randomBytes } = require('node:crypto');
const Tag = require('../models/Tag');
const { ensureDefaultTags, resolveTagNames } = require('../services/tag.service');

const decimalInput = z.string().regex(/^\d+(\.\d{1,6})?$/, 'Use a plain decimal string with up to six fractional places');
const productBody = z.object({
  sku: z.string().trim().min(1).max(50).optional(), name: z.string().trim().min(1).max(200),
  pricePaise: z.number().int().min(0).optional(),
  descriptionHtml: z.string().max(20000).optional(), shortDescription: z.string().max(500).optional(),
  category: z.string().min(1), brand: z.string().optional(), tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  isBridal: z.boolean().optional(), metalLabel: z.string().max(80).optional(), metalColour: z.enum(['yellow','rose','white']).optional(),
  goldKarat: z.number().int().refine((v) => [14,18,22,24].includes(v)).optional(),
  // Karat variants offered to customers (each priced live from its own gold rate).
  purityOptions: z.array(z.object({ karat: z.union([z.literal(18), z.literal(22)]), enabled: z.boolean().optional() }).strict()).max(2)
    .refine((list) => new Set(list.map(({ karat }) => karat)).size === list.length, 'Each karat can be added once').optional(),
  grossWeightG: decimalInput.optional(), goldWeightG: decimalInput.optional(),
  wastagePercent: z.number().min(0).max(100).optional(), makingChargePerG: decimalInput.optional(),
  goldRatePerG: decimalInput.optional(), goldPricePaise: z.number().int().min(0).optional(), totalGramWeight: decimalInput.optional(),
  diamondCarat: decimalInput.optional(), diamondRatePerCt: decimalInput.optional(), diamondWeightCt: decimalInput.optional(),
  diamondPricePaise: z.number().int().min(0).optional(), diamondPcs: z.number().int().min(0).max(100000).optional(),
  clarity: z.string().max(40).optional(), color: z.string().max(40).optional(), metalPurity: z.string().max(40).optional(),
  vaCharges: z.object({ type: z.enum(['flat','percent']), value: z.number().nonnegative().max(100000000) }).strict().optional(),
  priceChart: z.array(z.object({
    component: z.string().trim().min(1).max(100),
    kind: z.enum(['gold', 'charge', 'discount']),
    weightG: z.string().max(40).regex(/^\d+(\.\d{1,6})?$/).optional(),
    valuePaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }).strict()).max(20).superRefine((rows, ctx) => rows.forEach((row, index) => {
    if (row.kind === 'gold' && (!row.weightG || Number(row.weightG) <= 0)) ctx.addIssue({ code: 'custom', path: [index, 'weightG'], message: 'Gold row needs a positive weight' });
    if (row.kind !== 'gold' && !Number.isSafeInteger(row.valuePaise)) ctx.addIssue({ code: 'custom', path: [index, 'valuePaise'], message: 'Charge and discount rows need a value' });
  })).optional(),
  huidChargesPaise: z.number().int().min(0).optional(), certificationChargesPaise: z.number().int().min(0).optional(), netWeightG: decimalInput.optional(),
  taxPercent: z.number().min(0).max(100).optional(), discount: z.object({ type: z.enum(['flat','percentage']), value: z.number().nonnegative() }).strict().optional(),
  minOrderQty: z.number().int().min(1).max(100000).optional(), shippingCostPaise: z.number().int().min(0).optional(), shippingMultiplyQty: z.boolean().optional(),
  priceOverridePaise: z.number().int().min(0).optional(), compareAtPaise: z.number().int().min(0).optional(),
  images: z.array(z.object({ asset: z.string().min(1), order: z.number().int().min(0), alt: z.string().max(250).optional() }).strict()).max(20).optional(),
  thumbnail: z.string().optional(), youtubeUrl: z.string().url().max(500).refine((value) => value.startsWith('https://'), 'YouTube URL must use HTTPS').optional(), metaTitle: z.string().max(200).optional(),
  metaDescription: z.string().max(500).optional(), metaImage: z.string().optional(),
}).strict();

function makeSku() { return `BLQ-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`; }
async function uniqueSlug(base, session) {
  for (let suffix = 1; suffix <= 100; suffix++) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    const found = await Product.exists({ slug: candidate }).session(session || null);
    if (!found) return candidate;
  }
  throw new AppError('Could not generate a unique product slug', 409, 'SLUG_CONFLICT');
}

async function validateProductAssets(data, session) {
  const ids = [...(data.images || []).map(({ asset }) => asset), data.thumbnail, data.metaImage].filter(Boolean);
  if (!ids.length) return;
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) throw new AppError('Invalid product media reference', 400, 'INVALID_ASSET');
  const assets = await Asset.find({ _id: { $in: ids }, status: 'active', visibility: 'public', mimeType: /^image\// }).session(session).select('_id').lean();
  if (assets.length !== new Set(ids.map(String)).size) throw new AppError('One or more product images are unavailable', 400, 'INVALID_ASSET');
}

function slugBase(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'product';
}

function parseRequest(schema, value, res, message = 'Invalid request') {
  const result = schema.safeParse(value);
  if (!result.success) {
    res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message,
      fields: result.error.issues.map(({ path, code }) => ({ path: path.join('.'), code })) } });
    return null;
  }
  return result.data;
}

function safeHtml(value = '') {
  // Keep a small formatting vocabulary; discard script/style bodies and all attributes.
  return String(value).replace(/<(script|style|iframe|object|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--([\s\S]*?)-->/g, '')
    .replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (tag, name) => {
      const allowed = new Set(['p','br','b','strong','i','em','u','ul','ol','li','blockquote','h2','h3','h4']);
      const key = name.toLowerCase();
      return allowed.has(key) ? `<${tag.trim().startsWith('</') ? '/' : ''}${key}>` : '';
    });
}

function safePublicProduct(product) {
  if (!product) return product;
  const fields = ['_id','sku','slug','name','descriptionHtml','shortDescription','category','brand','tags','isBridal',
    'metalLabel','metalColour','goldKarat','grossWeightG','goldWeightG','wastagePercent','makingChargePerG','goldPricePaise','totalGramWeight','diamondCarat',
    'diamondWeightCt','diamondPricePaise','diamondPcs','clarity','color','metalPurity','netWeightG','purityOptions',
    'metalColourOptions','minOrderQty','shippingCostPaise','pricePaise','compareAtPaise','images','thumbnail','youtubeUrl','metaTitle','metaDescription','metaImage'];
  const output = Object.fromEntries(fields.filter((field) => Object.hasOwn(product, field)).map((field) => [field, product[field]]));
  if (output.descriptionHtml) output.descriptionHtml = safeHtml(output.descriptionHtml);
  if (output.purityOptions) output.purityOptions = output.purityOptions.filter((option) => option.enabled !== false).map(({ karat }) => ({ karat }));
  return output;
}

const PRICE_RANGES = {
  u40: { $lt: 4000000 },
  u25: { $lt: 2500000 },
  '25-50': { $gte: 2500000, $lt: 5000000 },
  '50-1l': { $gte: 5000000, $lt: 10000000 },
  '1l-2l': { $gte: 10000000, $lt: 20000000 },
  '2l': { $gte: 20000000 },
};
const filterValues = z.union([z.string(), z.array(z.string()).max(20)])
  .optional().transform((value) => [].concat(value || []).filter(Boolean));

function createRouter(env) {
  const router = express.Router();
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const csrf = createCsrf(env);

  const visibleProducts = publicProductFilter(env);

  // Shop "Metal" filter by gold purity (18KT / 22KT), matching what a customer can order: Admin's purity
  // list when set, otherwise both karats (as on the product page and in the cart).
  const KARAT_FILTERS = { '18KT': 18, '22KT': 22 };
  const karatMatch = (karat) => ({ $or: [
    { purityOptions: { $elemMatch: { karat, enabled: { $ne: false } } } },
    { purityOptions: { $not: { $elemMatch: { enabled: { $ne: false } } } } },
  ] });
  // Metal type (Yellow / Rose / White Gold): the colours Admin lets customers order, else the product's own colour.
  const COLOUR_FILTERS = { YELLOWGOLD: 'yellow', YELLOW: 'yellow', ROSEGOLD: 'rose', ROSE: 'rose', REDGOLD: 'rose', WHITEGOLD: 'white', WHITE: 'white' };
  const colourMatch = (colours) => ({ $or: [
    { metalColourOptions: { $in: colours } },
    { metalColourOptions: { $in: [null, []] }, metalColour: { $in: colours } },
  ] });
  const filterKey = (value) => value.replace(/\s+/g, '').toUpperCase();
  // Karat and metal type are separate choices: a product must match one of the chosen karats AND one of the
  // chosen metal types. Within each, any match is enough.
  const METAL_COMBOS = [22, 18].flatMap((karat) => [['yellow', 'Yellow'], ['rose', 'Rose'], ['white', 'White']]
    .map(([colour, name]) => ({ key: `${karat}KT ${name} Gold`, karat, colour })));
  // Combined options such as "22KT Yellow Gold": that karat in that metal type.
  const comboOf = (value) => {
    const match = /^(18|22)KT\(?(YELLOW|ROSE|RED|WHITE)(GOLD)?\)?$/.exec(filterKey(value));
    return match ? { karat: Number(match[1]), colour: COLOUR_FILTERS[match[2]] } : null;
  };
  const comboMatch = ({ karat, colour }) => ({ $and: [karatMatch(karat), colourMatch([colour])] });
  const metalSelections = (allValues) => {
    const combos = allValues.map(comboOf).filter(Boolean);
    const values = allValues.filter((value) => !comboOf(value));
    const karats = values.map((value) => KARAT_FILTERS[filterKey(value)]).filter(Boolean);
    const colours = values.map((value) => COLOUR_FILTERS[filterKey(value)]).filter(Boolean);
    const labels = values.filter((value) => !KARAT_FILTERS[filterKey(value)] && !COLOUR_FILTERS[filterKey(value)]); // legacy ?metal=22K Gold links
    const selections = [];
    if (karats.length || labels.length) {
      selections.push({ $or: [...[...new Set(karats)].map(karatMatch), ...(labels.length ? [{ metalLabel: { $in: labels } }] : [])] });
    }
    if (colours.length) selections.push(colourMatch([...new Set(colours)]));
    if (combos.length) selections.push({ $or: combos.map(comboMatch) });
    return selections;
  };

  // ---- Public: list products ----
  const listSchema = z.object({
    query: z.object({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      cat: filterValues,
      tag: filterValues,
      metal: filterValues,
      price: filterValues,
      sort: z.enum(['interleaved', 'featured', 'newest', 'new_arrivals', 'price_asc', 'price_desc', 'name']).optional(),
      q: z.string().max(200).trim().optional(),
    }),
    body: z.object({}).optional(),
    params: z.object({}),
  });

  router.get('/', validate(listSchema), async (req, res, next) => {
    try {
      const { page, limit, cat, tag, metal, price, sort, q } = req.validated.query;
      const filter = cat.length ? { ...visibleProducts } : await activeProductFilter(env);

      if (cat.length) {
        const categories = await Category.find({ slug: { $in: cat }, status: 'active', archivedAt: null }).select('_id').lean();
        if (!categories.length) return paginated(res, { docs: [], total: 0, page, limit });
        filter.category = { $in: categories.map(({ _id }) => _id) };
      }
      const selections = [];
      if (tag.includes('Bridal')) {
        selections.push({ $or: [{ isBridal: true }, { tags: { $in: tag } }] });
      } else if (tag.length) {
        filter.tags = { $in: tag };
      }
      if (metal.length) selections.push(...metalSelections(metal));
      const ranges = price.filter((key) => Object.hasOwn(PRICE_RANGES, key));
      if (ranges.length) {
        selections.push({ $or: ranges.map((key) => ({ pricePaise: PRICE_RANGES[key] })) });
      }
      if (selections.length) filter.$and = selections;

      const sortMap = {
        featured: { _id: 1 },
        interleaved: { _id: 1 },
        newest: { createdAt: -1 },
        price_asc: { pricePaise: 1 },
        price_desc: { pricePaise: -1 },
        name: { name: 1 },
      };
      const sortOrder = { ...sortMap[sort || (q ? 'featured' : 'newest')], _id: 1 };
      const offset = (page - 1) * limit;
      const fields = 'sku slug name pricePaise compareAtPaise metalLabel metalColour tags isBridal images thumbnail category';
      const arrivalOrder = [
        { $set: { newArrival: { $in: ['New', { $ifNull: ['$tags', []] }] } } },
        { $sort: { newArrival: -1, _id: 1 } },
      ];
      if ((sort === 'interleaved' || sort === 'new_arrivals') && !q) {
        const order = sort === 'new_arrivals' ? arrivalOrder : [
            { $setWindowFields: {
              partitionBy: '$category',
              sortBy: { _id: 1 },
              output: {
                position: { $documentNumber: {} },
                firstProduct: { $first: '$_id', window: { documents: ['unbounded', 'current'] } },
              },
            } },
            { $sort: { position: 1, firstProduct: 1 } },
        ];
        const [rows, total] = await Promise.all([
          Product.aggregate([
            { $match: filter },
            ...order,
            { $skip: offset },
            { $limit: limit },
            { $project: { _id: 1 } },
          ]),
          Product.countDocuments(filter),
        ]);
        const found = await Product.find({ ...filter, _id: { $in: rows.map(({ _id }) => _id) } })
          .select(fields).populate('thumbnail', 'filename mimeType variants checksum').lean();
        const byId = new Map(found.map((product) => [String(product._id), product]));
        return paginated(res, { docs: rows.map(({ _id }) => safePublicProduct(byId.get(String(_id)))).filter(Boolean), total, page, limit });
      }

      if (q) {
        const normalize = (value) => value.toLowerCase().replace(/s\b/g, '');
        const needle = normalize(q);
        const categories = await Category.find().select('name').lean();
        const names = new Map(categories.map(({ _id, name }) => [String(_id), name]));
        const candidates = sort === 'new_arrivals'
          ? Product.aggregate([{ $match: filter }, ...arrivalOrder,
            { $project: { name: 1, sku: 1, category: 1, metalLabel: 1, tags: 1, isBridal: 1 } }]).cursor()
          : Product.find(filter).select('name sku category metalLabel tags isBridal').sort(sortOrder).lean().cursor();
        const ids = [];
        let total = 0;

        for await (const product of candidates) {
          const value = normalize([
            product.name, product.sku, names.get(String(product.category)),
            product.metalLabel, ...(product.tags || []), product.isBridal ? 'bridal' : '',
          ].join(' '));
          if (!value.includes(needle)) continue;
          if (total >= offset && ids.length < limit) ids.push(product._id);
          total++;
        }

        const found = await Product.find({ ...filter, _id: { $in: ids } }).select(fields)
          .populate('thumbnail', 'filename mimeType variants checksum').lean();
        const byId = new Map(found.map((product) => [String(product._id), product]));
        return paginated(res, { docs: ids.map((id) => safePublicProduct(byId.get(String(id)))).filter(Boolean), total, page, limit });
      }

      const [docs, total] = await Promise.all([
        Product.find(filter)
          .select(fields)
          .populate('thumbnail', 'filename mimeType variants checksum')
          .sort(sortOrder)
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        Product.countDocuments(filter),
      ]);

      return paginated(res, { docs: docs.map(safePublicProduct), total, page, limit });
    } catch (err) { next(err); }
  });

  router.get('/facets', async (_req, res, next) => {
    try {
      const priceFacets = Object.fromEntries(Object.entries(PRICE_RANGES).map(([key, range]) => [
        key, [{ $match: { pricePaise: range } }, { $count: 'count' }],
      ]));
      const [facets] = await Product.aggregate([
        { $match: await activeProductFilter(env) },
        { $facet: {
          ...priceFacets,
          karat18: [{ $match: karatMatch(18) }, { $count: 'count' }],
          karat22: [{ $match: karatMatch(22) }, { $count: 'count' }],
          yellow: [{ $match: colourMatch(['yellow']) }, { $count: 'count' }],
          rose: [{ $match: colourMatch(['rose']) }, { $count: 'count' }],
          white: [{ $match: colourMatch(['white']) }, { $count: 'count' }],
          ...Object.fromEntries(METAL_COMBOS.map(({ key, karat, colour }) => [key, [{ $match: comboMatch({ karat, colour }) }, { $count: 'count' }]])),
          tag: [{ $project: { tags: { $setUnion: [
            { $ifNull: ['$tags', []] }, { $cond: ['$isBridal', ['Bridal'], []] },
          ] } } },
            { $unwind: '$tags' }, { $group: { _id: '$tags', count: { $sum: 1 } } }],
        } },
      ]);
      const counts = (items) => Object.fromEntries(items.map(({ _id, count }) => [_id, count]));
      return success(res, {
        price: Object.fromEntries(Object.keys(PRICE_RANGES).map((key) => [key, facets[key][0]?.count ?? 0])),
        metal: {
          '18KT': facets.karat18[0]?.count ?? 0, '22KT': facets.karat22[0]?.count ?? 0,
          'Yellow Gold': facets.yellow[0]?.count ?? 0, 'Rose Gold': facets.rose[0]?.count ?? 0, 'White Gold': facets.white[0]?.count ?? 0,
          ...Object.fromEntries(METAL_COMBOS.map(({ key }) => [key, facets[key][0]?.count ?? 0])),
        },
        tag: counts(facets.tag),
      });
    } catch (err) { next(err); }
  });

  // ---- Public: single product ----
  router.get('/:slugOrCode', async (req, res, next) => {
    try {
      const key = req.params.slugOrCode;
      const filter = {
        $or: [{ slug: key.toLowerCase() }, { sku: key.toUpperCase() }],
        ...await activeProductFilter(env),
      };

      const product = await Product.findOne(filter)
        .populate('category', 'name slug lifestyleImage reelVideo')
        .populate('images.asset', 'filename mimeType variants checksum width height')
        .populate('thumbnail', 'filename mimeType variants checksum')
        .lean();

      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      const detail = safePublicProduct(product);
      // Expose recorded amounts only. Never derive components from the override price.
      for (const field of ['goldRatePerG', 'diamondRatePerCt', 'huidChargesPaise',
        'certificationChargesPaise', 'taxPercent', 'vaChargesPaise', 'subtotalPaise',
        'discountPaise', 'taxPaise']) {
        if (product[field] != null) detail[field] = product[field];
      }
      if (product.vaCharges?.type === 'percent') detail.vaPercent = product.vaCharges.value;
      if (product.discount?.type === 'percentage') detail.discountPercent = product.discount.value;
      if (product.priceChart?.length) detail.priceChart = product.priceChart.map((row) => ({
        ...row, weightG: row.weightG?.toString(),
      }));
      return success(res, detail);
    } catch (err) { next(err); }
  });

  router.get('/:slugOrCode/price-chart', async (req, res, next) => {
    try {
      const input = z.object({ karat: z.coerce.number().int().refine((value) => [18, 22].includes(value)) }).safeParse(req.query);
      if (!input.success) return fail(res, 'Choose 18 KT or 22 KT', 400, 'INVALID_KARAT');
      const product = await Product.findOne({
        $or: [{ slug: req.params.slugOrCode.toLowerCase() }, { sku: req.params.slugOrCode.toUpperCase() }],
        ...await activeProductFilter(env),
      }).select('goldWeightG grossWeightG netWeightG goldPricePaise diamondWeightCt diamondPricePaise diamondRatePerCt wastagePercent makingChargePerG taxPercent discount compareAtPaise vaChargesPaise huidChargesPaise certificationChargesPaise subtotalPaise discountPaise taxPaise pricePaise priceChart clarity color goldKarat purityOptions pricingMode category').lean();
      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      const offered = (product.purityOptions || []).filter((option) => option.enabled !== false).map(({ karat }) => karat);
      if (offered.length && !offered.includes(input.data.karat)) return fail(res, `This product is not available in ${input.data.karat} KT`, 400, 'INVALID_KARAT');
      return success(res, await buildPriceChartQuote(product, input.data.karat));
    } catch (error) { next(error); }
  });

  // ---- Admin: list and detail ----
  router.get('/admin/list', staffAuth, requirePermission('product.view'), async (req, res, next) => {
    try {
      const query = z.object({
        page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20),
        q: z.string().trim().max(120).optional(), cat: z.string().max(100).optional(),
        status: z.enum(['draft','published','archived']).optional(), active: z.enum(['true','false']).optional(),
        verification: z.enum(['pending','verified']).optional(), priceVerification: z.enum(['pending','verified']).optional(),
        sort: z.enum(['newest','oldest','name','sku']).default('newest'),
      }).strict();
      const queryValues = parseRequest(query, req.query, res, 'Invalid product list query');
      if (!queryValues) return;
      const { page, limit } = queryValues;
      const filter = queryValues.status === 'archived' ? { status: 'archived' } : { archivedAt: null };

      if (queryValues.status) filter.status = queryValues.status;
      if (queryValues.active) filter.isActive = queryValues.active === 'true';
      if (queryValues.verification) filter.verification = queryValues.verification;
      if (queryValues.priceVerification) filter.priceVerification = queryValues.priceVerification;
      if (queryValues.cat) {
        const c = await Category.findOne({ slug: queryValues.cat, archivedAt: null }).select('_id').lean();
        if (!c) return paginated(res, { docs: [], total: 0, page, limit });
        filter.category = c._id;
      }
      if (queryValues.q) {
        const escaped = queryValues.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [{ name: { $regex: escaped, $options: 'i' } }, { sku: { $regex: escaped, $options: 'i' } }];
      }
      const sort = { newest: { createdAt: -1, _id: 1 }, oldest: { createdAt: 1, _id: 1 }, name: { name: 1, _id: 1 }, sku: { sku: 1, _id: 1 } }[queryValues.sort];

      const [docs, total] = await Promise.all([
        Product.find(filter)
          .select('sku slug name pricePaise goldKarat goldWeightG goldPricePaise diamondWeightCt diamondPricePaise status isActive verification priceVerification category thumbnail images createdAt __v')
          .populate('category', 'name slug')
          .populate('thumbnail', 'filename mimeType variants')
          .sort(sort).skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        Product.countDocuments(filter),
      ]);
      return paginated(res, { docs, total, page, limit });
    } catch (err) { next(err); }
  });

  router.get('/admin/options', staffAuth, requirePermission('product.view'), async (_req, res, next) => {
    try {
      await ensureDefaultTags();
      const [categories, brands, tags] = await Promise.all([
        Category.find({ status: 'active', archivedAt: null }).select('name slug').sort({ name: 1, _id: 1 }).lean(),
        Brand.find({ status: 'active' }).select('name slug').sort({ name: 1, _id: 1 }).lean(),
        Tag.find({ status: 'active', archivedAt: null }).select('name slug').sort({ displayOrder: 1, name: 1, _id: 1 }).lean(),
      ]);
      return success(res, { categories, brands, tags });
    } catch (err) { next(err); }
  });

  router.get('/admin/sku', staffAuth, requirePermission('product.create'), async (_req, res, next) => {
    try {
      let sku;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = makeSku();
        if (!await Product.exists({ sku: candidate })) { sku = candidate; break; }
      }
      if (!sku) throw new AppError('Could not generate a unique product code', 503, 'SKU_GENERATION_FAILED');
      return success(res, { sku });
    } catch (err) { next(err); }
  });

  router.get('/admin/export', staffAuth, requirePermission('product.export'), async (req, res, next) => {
    try {
      const query = parseRequest(z.object({ q: z.string().trim().max(120).optional(), status: z.enum(['draft','published','archived']).optional() }).strict(), req.query, res, 'Invalid product export query');
      if (!query) return;
      const { q = '', status } = query;
      const filter = status === 'archived' ? { status: 'archived' } : { archivedAt: null, ...(status ? { status } : {}) };
      if (q) { const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); filter.$or = [{ name: { $regex: escaped, $options: 'i' } }, { sku: { $regex: escaped, $options: 'i' } }]; }
      const rows = await Product.find(filter).select('sku slug name status isActive pricePaise verification priceVerification').sort({ createdAt: -1, _id: 1 }).limit(5000).lean();
      await writeAuditEvent({ req, action: 'product.export', entity: 'product', diff: { rows: rows.length, truncatedAtLimit: rows.length === 5000 } });
      const cell = (value) => { const text = String(value ?? ''); return `"${(/^[\s]*[=+@\-\t\r]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`; };
      const fields = ['sku','slug','name','status','isActive','pricePaise','verification','priceVerification'];
      const csv = [fields.join(','), ...rows.map((row) => fields.map((field) => cell(row[field])).join(','))].join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="products.csv"');
      return res.send(`\uFEFF${csv}`);
    } catch (err) { next(err); }
  });

  router.get('/admin/:id', staffAuth, requirePermission('product.view'), async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid product ID', 400, 'INVALID_ID');
      const product = await Product.findById(req.params.id)
        .populate('category', 'name slug status').populate('brand', 'name slug')
        .populate('images.asset', 'filename mimeType variants width height').populate('thumbnail', 'filename mimeType variants width height')
        .lean();
      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      return success(res, product);
    } catch (err) { next(err); }
  });

  // ---- Admin: create product ----
  const createSchema = z.object({
    body: productBody,
    query: z.object({}).optional(),
    params: z.object({}),
  });

  router.post('/', staffAuth, requirePermission('product.create'), csrf.session, validate(createSchema), async (req, res, next) => {
    try {
      const data = req.validated.body;
      await validateProductAssets(data);
      if (data.tags !== undefined) data.tags = await resolveTagNames(data.tags);
      let product;
      for (let attempt = 0; attempt < 5; attempt++) {
       try { product = await withAuditedMutation(req, { action: 'product.create', entity: 'product' }, async (session) => {
        const category = await Category.findOneAndUpdate(
          { _id: data.category, status: 'active', archivedAt: null },
          { $inc: { relationshipVersion: 1 } },
          { returnDocument: 'after', session },
        );
        if (!category) return null;
        const sku = (data.sku || makeSku()).toUpperCase();
        const brand = data.brand ? await Brand.findOne({ _id: data.brand, status: 'active' }).session(session).select('_id').lean() : null;
        if (data.brand && !brand) throw new AppError('Brand is unavailable', 400, 'INVALID_BRAND');
        const base = slugBase(sku);
        const slug = await uniqueSlug(base, session);
        const values = { ...data, sku, slug, category: category._id, brand: brand?._id, status: 'draft', isActive: true,
          verification: 'pending', priceVerification: 'pending', pricePaise: data.priceOverridePaise ?? data.pricePaise ?? 0 };
        if (values.grossWeightG != null) {
          const net = Number(values.grossWeightG) - Number(values.diamondWeightCt || 0) / 5;
          if (!(net > 0)) throw new AppError('Gross weight must exceed diamond weight converted to grams', 400, 'PRICE_WEIGHT_INVALID');
          values.netWeightG = Number(net.toFixed(6)).toString(); values.goldWeightG = values.netWeightG;
        }
        if (data.priceOverridePaise !== undefined) values.pricingMode = 'override';
        // Formula products are priced automatically from the current admin gold and diamond rates.
        if (usesFormula(values)) { values.pricePaise = await formulaPricePaise(values); values.priceComputedAt = new Date(); }
        if (values.descriptionHtml) values.descriptionHtml = safeHtml(values.descriptionHtml);
        await validateProductAssets(data, session);
        const [createdProduct] = await Product.create([{
          ...values,
        }], { session });
        for (const image of data.images || []) await Asset.updateOne({ _id: image.asset }, { $addToSet: { usage: { model: 'Product', docId: createdProduct._id, field: 'images' } } }, { session });
        for (const [field, id] of [['thumbnail', data.thumbnail], ['metaImage', data.metaImage]]) if (id) await Asset.updateOne({ _id: id }, { $addToSet: { usage: { model: 'Product', docId: createdProduct._id, field } } }, { session });
        return createdProduct;
       }); break; } catch (err) {
         if (err.code === 11000 && (err.keyPattern?.sku || err.message?.includes('sku_1'))) throw new AppError('Product code already exists', 409, 'SKU_CONFLICT');
         if (err.code !== 11000 || attempt === 4) {
           if (err.code === 11000 && (err.keyPattern?.slug || err.message?.includes('slug_1'))) throw new AppError('A unique product URL could not be generated', 409, 'SLUG_CONFLICT');
           throw err;
         }
       }
      }
      if (!product) return fail(res, 'Category is missing, inactive, or archived', 400, 'INVALID_CATEGORY');
      return created(res, product);
    } catch (err) { next(err); }
  });

  // ---- Admin: update product ----
  router.put('/:id', staffAuth, requirePermission('product.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return fail(res, 'Invalid product ID', 400, 'INVALID_ID');
      }
      if (Object.hasOwn(req.body, 'status') || Object.hasOwn(req.body, 'isActive') || Object.hasOwn(req.body, 'verification') || Object.hasOwn(req.body, 'priceVerification') || Object.hasOwn(req.body, 'slug') || Object.hasOwn(req.body, 'sku') || Object.hasOwn(req.body, 'pricePaise')) {
        return fail(res, 'Lifecycle, verification, identity and final price fields require their dedicated workflows', 400, 'PROTECTED_FIELD');
      }
      const parsed = parseRequest(productBody.partial().extend({ version: z.number().int().min(0) }).strict(), req.body, res);
      if (!parsed) return;
      const { version, ...data } = parsed;
      await validateProductAssets(data);
      if (data.tags !== undefined) data.tags = await resolveTagNames(data.tags);
      if (data.descriptionHtml !== undefined) data.descriptionHtml = safeHtml(data.descriptionHtml);
      const product = await withAuditedMutation(req, { action: 'product.update', entity: 'product' }, async (session) => {
        const current = await Product.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!current) return null;
        if (version !== current.__v) throw new AppError('Product changed since it was loaded; reload and retry', 409, 'VERSION_CONFLICT');
        if (Object.hasOwn(req.body, 'category')) {
          if (!mongoose.Types.ObjectId.isValid(req.body.category)) return null;
          const category = await Category.findOneAndUpdate(
            { _id: req.body.category, status: 'active', archivedAt: null },
            { $inc: { relationshipVersion: 1 } },
            { returnDocument: 'after', session },
          );
          if (!category) return null;
          if (String(current.category) !== String(category._id)) await Category.updateOne({ _id: current.category, archivedAt: null }, { $inc: { relationshipVersion: 1 } }, { session });
        }
        if (data.brand) {
          const brand = await Brand.findOne({ _id: data.brand, status: 'active' }).session(session).select('_id').lean();
          if (!brand) throw new AppError('Brand is unavailable', 400, 'INVALID_BRAND');
        }
        // Metal type and label do not change the price (karat and weights do), so they keep the price verified.
        if (Object.keys(data).some((field) => !['category','brand','name','descriptionHtml','shortDescription','metaTitle','metaDescription','metaImage','thumbnail','images','youtubeUrl','tags','isBridal','metalColour','metalLabel'].includes(field))) current.priceVerification = 'pending';
        if (data.priceOverridePaise !== undefined) current.pricingMode = 'override';
        if (data.name && data.name !== current.name) current.verification = 'pending';
        for (const [field, nextId] of [['thumbnail', data.thumbnail], ['metaImage', data.metaImage]]) {
          const previousId = current[field];
          if (String(previousId || '') !== String(nextId || '')) {
            if (previousId) await Asset.updateOne({ _id: previousId }, { $pull: { usage: { model: 'Product', docId: current._id, field } } }, { session });
            if (nextId) await Asset.updateOne({ _id: nextId }, { $addToSet: { usage: { model: 'Product', docId: current._id, field } } }, { session });
          }
        }
        if (data.images) {
          const oldIds = current.images.map(({ asset }) => String(asset)); const nextIds = data.images.map(({ asset }) => String(asset));
          for (const id of oldIds.filter((id) => !nextIds.includes(id))) await Asset.updateOne({ _id: id }, { $pull: { usage: { model: 'Product', docId: current._id, field: 'images' } } }, { session });
          for (const id of nextIds.filter((id) => !oldIds.includes(id))) await Asset.updateOne({ _id: id }, { $addToSet: { usage: { model: 'Product', docId: current._id, field: 'images' } } }, { session });
        }
        Object.assign(current, data);
        if (current.grossWeightG != null && (data.grossWeightG !== undefined || data.diamondWeightCt !== undefined)) {
          const net = Number(current.grossWeightG.toString()) - Number(current.diamondWeightCt?.toString() || 0) / 5;
          if (!(net > 0)) throw new AppError('Gross weight must exceed diamond weight converted to grams', 400, 'PRICE_WEIGHT_INVALID');
          current.netWeightG = Number(net.toFixed(6)).toString(); current.goldWeightG = current.netWeightG;
        }
        if (usesFormula(current)) { current.pricePaise = await formulaPricePaise(current.toObject()); current.priceComputedAt = new Date(); }
        // Let Mongoose bump __v: editing arrays (tags, images, chart rows) makes it check the version itself,
        // and a hand-incremented __v would then match no document (VersionError → HTTP 500).
        current.increment(); await current.save({ session }); return current;
      });
      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      return success(res, product);
    } catch (err) { next(err); }
  });

  router.post('/:id/verification', staffAuth, requirePermission('product.verify'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid product ID', 400, 'INVALID_ID');
      const body = parseRequest(z.object({ kind: z.enum(['product','price']), verified: z.boolean(), version: z.number().int().min(0) }).strict(), req.body, res);
      if (!body) return;
      const field = body.kind === 'product' ? 'verification' : 'priceVerification';
      const product = await withAuditedMutation(req, { action: `product.${body.kind}_verification`, entity: 'product', diff: { verified: body.verified } }, async (session) => {
        const doc = await Product.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!doc) return null;
        if (doc.__v !== body.version) throw new AppError('Product changed since it was loaded; reload and retry', 409, 'VERSION_CONFLICT');
        if (body.kind === 'price' && body.verified) {
          let approvedPrice = doc.priceOverridePaise ?? doc.pricePaise;
          if (usesFormula(doc)) approvedPrice = await formulaPricePaise(doc.toObject());
          else if (doc.priceChart?.length) {
            if (![18, 22].includes(doc.goldKarat)) throw new AppError('Set the product Gold Karat to 18 or 22 before approving its chart', 409, 'PRICE_CHART_KARAT_REQUIRED');
            if (!doc.priceChart.some((row) => row.kind === 'gold') && !doc.goldWeightG) throw new AppError('Enter the product gold weight or add a gold row before approving its chart', 409, 'PRICE_CHART_WEIGHT_REQUIRED');
            const quote = await buildPriceChartQuote(doc, doc.goldKarat);
            if (!quote.complete) throw new AppError('Complete the product gold row before approving its chart', 409, 'PRICE_CHART_NOT_CONFIGURED');
            approvedPrice = quote.grandTotalPaise;
          }
          if (!Number.isInteger(approvedPrice) || approvedPrice <= 0) throw new AppError('A positive manual price must be present before price verification', 409, 'PRICE_UNAVAILABLE');
          doc.pricePaise = approvedPrice;
        }
        doc[field] = body.verified ? 'verified' : 'pending'; doc.__v += 1; await doc.save({ session }); return doc;
      });
      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      return success(res, product);
    } catch (err) { next(err); }
  });

  router.post('/:id/publish', staffAuth, requirePermission('product.publish'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid product ID', 400, 'INVALID_ID');
      const input = parseRequest(z.object({ version: z.number().int().min(0) }).strict(), req.body, res);
      if (!input) return;
      const { version } = input;
      const product = await withAuditedMutation(req, { action: 'product.publish', entity: 'product' }, async (session) => {
        const doc = await Product.findOne({ _id: req.params.id, archivedAt: null }).session(session).populate('category', 'status archivedAt').populate('thumbnail', 'status visibility');
        if (!doc) return null;
        if (doc.__v !== version) throw new AppError('Product changed since it was loaded; reload and retry', 409, 'VERSION_CONFLICT');
        const category = doc.category; const images = Array.isArray(doc.images) ? doc.images : [];
        const imageIds = [...new Set(images.map(({ asset }) => String(asset)))];
        const validImages = imageIds.length ? await Asset.countDocuments({ _id: { $in: imageIds }, status: 'active', visibility: 'public', mimeType: /^image\// }).session(session) : 0;
        const requirements = [];
        if (doc.verification !== 'verified') requirements.push('verify product details');
        if (doc.priceVerification !== 'verified' || !doc.pricePaise || doc.pricePaise <= 0) requirements.push('verify a positive selling price');
        if (!category || category.status !== 'active' || category.archivedAt) requirements.push('select an active category');
        if (!doc.thumbnail || doc.thumbnail.status !== 'active' || doc.thumbnail.visibility !== 'public') requirements.push('select a public active thumbnail');
        if (!images.length || validImages !== imageIds.length) requirements.push('add at least one public active product image');
        if (!doc.name || !doc.sku) requirements.push('add the product name and SKU');
        if (requirements.length) {
          throw new AppError(`Cannot publish: ${requirements.join('; ')}.`, 409, 'PUBLICATION_INELIGIBLE');
        }
        doc.status = 'published'; doc.isActive = true; doc.publishedAt = new Date(); doc.__v += 1; await doc.save({ session }); return doc;
      });
      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      return success(res, product);
    } catch (err) { next(err); }
  });

  router.post('/:id/status', staffAuth, requirePermission('product.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid product ID', 400, 'INVALID_ID');
      const input = parseRequest(z.object({ isActive: z.boolean(), version: z.number().int().min(0) }).strict(), req.body, res);
      if (!input) return;
      const { isActive, version } = input;
      const product = await withAuditedMutation(req, { action: 'product.status', entity: 'product', diff: { isActive } }, async (session) => {
        const doc = await Product.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!doc) return null;
        if (doc.__v !== version) throw new AppError('Product changed since it was loaded; reload and retry', 409, 'VERSION_CONFLICT');
        doc.isActive = isActive; doc.__v += 1; await doc.save({ session }); return doc;
      });
      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      return success(res, product);
    } catch (err) { next(err); }
  });

  // ---- Admin: archive product ----
  router.delete('/:id', staffAuth, requirePermission('product.archive'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return fail(res, 'Invalid product ID', 400, 'INVALID_ID');
      }
      const input = parseRequest(z.object({ version: z.number().int().min(0) }).strict(), req.body, res);
      if (!input) return;
      const { version } = input;
      const product = await withAuditedMutation(req, { action: 'product.archive', entity: 'product' }, async (session) => {
        const doc = await Product.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!doc) return null;
        if (doc.__v !== version) throw new AppError('Product changed since it was loaded; reload and retry', 409, 'VERSION_CONFLICT');
        doc.archivedAt = new Date(); doc.archivedBy = req.staff.sub; doc.status = 'archived'; doc.isActive = false; doc.__v += 1; await doc.save({ session }); return doc;
      });
      if (!product) return fail(res, 'Product not found', 404, 'NOT_FOUND');
      return success(res, { archived: true, sku: product.sku });
    } catch (err) { next(err); }
  });

  return router;
}

module.exports = { createRouter };
