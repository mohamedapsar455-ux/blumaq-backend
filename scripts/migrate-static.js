/* Backend/scripts/migrate-static.js
 * One-time migration: blumaq-store/ static data → MongoDB + GridFS.
 * Idempotent via MigrationMap (source='static'). Safe to re-run.
 *
 * Usage:
 *   MONGODB_URI=... node scripts/migrate-static.js
 *   node scripts/migrate-static.js              # uses mongodb-memory-server
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const mongoose = require('mongoose');

const STORE_DIR = path.resolve(__dirname, '../../blumaq-store');
const ASSETS_DIR = path.join(STORE_DIR, 'assets');

const MIME_MAP = {
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
};

const UNREFERENCED = new Set([
  'b/about.webp', 'b/dosham.webp', 'b/earring-hero.webp', 'b/enquiry.webp',
  'b/guide.webp', 'b/igi.webp', 'c/bangles-v.webp', 'c/bangles.webp',
  'c/bracelet-v.webp', 'c/bracelet.webp', 'c/dia-3.webp', 'c/dia-4.webp',
  'c/dia-rays.webp', 'c/earring.webp', 'c/earrings-pair.webp',
  'c/necklace-blue.webp', 'c/necklace-emerald.webp', 'c/necklace-sapphire.webp',
  'c/pendant.webp', 'c/ring-cluster.webp', 'c/ring-rose.webp', 'img/icon-512.png',
]);

const BENTO_IMAGES = {
  rings: 'b:ring-teal',
  earrings: 'b:earrings-black',
  necklaces: 'b:bridal-necklace',
  jhumkas: 'b:jhumka-hero',
  bangles: 'b:hands-teal',
  bracelets: 'b:bracelet-teal',
  pendants: 'BD-P06-1',
  nosepins: 'BD-NP02-1',
};

const TILE_SIZES = { rings: 'big', earrings: 'tall' };

const REEL_CATEGORY_MAP = {
  'reel-rings': 'rings',
  'reel-earrings': 'earrings',
  'reel-jhumka': 'jhumkas',
  'reel-necklace': 'necklaces',
};

const REEL_CAPTIONS = {
  'reel-diamond': 'The Blumaq sparkle',
  'reel-jhumka': 'Diamond jhumkas, up close',
  'reel-bridal': 'Bridal edit 2026',
  'reel-rings': 'Rings that say forever',
  'reel-necklace': 'Necklaces, hand-set',
  'reel-earrings': 'Everyday earrings',
};

const REEL_ORDER = [
  'reel-diamond', 'reel-jhumka', 'reel-bridal',
  'reel-rings', 'reel-necklace', 'reel-earrings',
];

const LOGO_TYPES = {
  'icon-192.png': 'favicon',
  'icon-512.png': 'app_logo',
  'logo-ink.png': 'logo_header',
  'logo-white.png': 'logo_footer',
};

function mimeFromPath(p) {
  return MIME_MAP[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

function parseMetalLabel(label) {
  const m = label.match(/(\d+)K/);
  const karat = m ? parseInt(m[1]) : 18;
  let colour = 'yellow';
  if (/rose/i.test(label)) colour = 'rose';
  else if (/white/i.test(label)) colour = 'white';
  return { karat, colour };
}

function loadDataJs() {
  const code = fs.readFileSync(path.join(ASSETS_DIR, 'js', 'data.js'), 'utf-8');
  const sandbox = { window: {} };
  sandbox.window.BQ = {};
  sandbox.BQ = sandbox.window.BQ;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.BQ;
}

// ============================================================
//  Main migration
// ============================================================

async function runMigration(options = {}) {
  const log = options.log || console.log;
  const runId = `static-${Date.now()}`;

  const report = {
    runId,
    startedAt: new Date().toISOString(),
    assets: { uploaded: 0, skipped: 0, errors: [] },
    categories: { created: 0, skipped: 0 },
    products: { created: 0, skipped: 0 },
    metalRates: { created: 0, skipped: 0 },
    businessSettings: false,
    unreferenced: { marked: 0 },
  };

  const Asset = require('../src/models/Asset');
  const Category = require('../src/models/Category');
  const Product = require('../src/models/Product');
  const MetalRate = require('../src/models/MetalRate');
  const Banner = require('../src/models/Banner');
  const HomepageSection = require('../src/models/HomepageSection');
  const BusinessSettings = require('../src/models/BusinessSettings');
  const Announcement = require('../src/models/Announcement');
  const SocialMediaLink = require('../src/models/SocialMediaLink');
  const MigrationMap = require('../src/models/MigrationMap');
  const assetService = require('../src/services/asset.service');

  const assetMap = new Map();
  const categoryMap = new Map();

  // ---- asset upload helper ----
  async function importAsset(logicalKey, filePath, assetType, alt, opts = {}) {
    const sourceKey = `asset:${logicalKey}`;

    const existing = await MigrationMap.findOne({ source: 'static', sourceKey });
    if (existing) {
      const asset = await Asset.findById(existing.targetId);
      if (asset) {
        assetMap.set(logicalKey, asset);
        report.assets.skipped++;
        return asset;
      }
    }

    try {
      const buffer = fs.readFileSync(filePath);
      const asset = await assetService.uploadAsset({
        buffer,
        originalFilename: path.basename(filePath),
        mimeType: mimeFromPath(filePath),
        assetType,
        alt: alt || '',
        visibility: opts.visibility || 'public',
        uploadedBy: 'migration',
      });

      const relPath = 'assets/' + path.relative(ASSETS_DIR, filePath).replace(/\\/g, '/');
      if (!asset.originalPath) {
        await Asset.findByIdAndUpdate(asset._id, { originalPath: relPath });
      }

      await MigrationMap.findOneAndUpdate(
        { source: 'static', sourceKey },
        { source: 'static', sourceKey, targetModel: 'Asset', targetId: asset._id, runId },
        { upsert: true },
      );

      assetMap.set(logicalKey, asset);
      report.assets.uploaded++;
      return asset;
    } catch (err) {
      report.assets.errors.push({ key: logicalKey, error: err.message });
      return null;
    }
  }

  // ==== STEP 1  Load data.js ====
  log('Loading data.js…');
  const BQ = loadDataJs();
  log(`  ${BQ.PRODUCTS.length} products, ${BQ.CATS.length} categories`);

  const productImageKeys = new Set();
  for (const p of BQ.PRODUCTS) {
    for (const k of p.im) productImageKeys.add(k);
  }
  log(`  ${productImageKeys.size} unique product image keys`);

  // ==== STEP 2  Product images ====
  log('Uploading product images…');
  let imgDone = 0;
  for (const key of productImageKeys) {
    const filePath = path.join(ASSETS_DIR, 'p', `${key}-l.webp`);
    if (!fs.existsSync(filePath)) {
      report.assets.errors.push({ key, error: 'File not found' });
      continue;
    }
    await importAsset(key, filePath, 'product_image', key);
    imgDone++;
    if (imgDone % 25 === 0) log(`  ${imgDone}/${productImageKeys.size}…`);
  }
  log(`  product images done (${imgDone})`);

  // ==== STEP 3  Brand / lifestyle images (b/) ====
  log('Uploading brand images…');
  for (const file of fs.readdirSync(path.join(ASSETS_DIR, 'b'))) {
    if (!file.endsWith('.webp')) continue;
    const name = file.replace('.webp', '');
    const isUnref = UNREFERENCED.has(`b/${file}`);
    await importAsset(`b:${name}`, path.join(ASSETS_DIR, 'b', file), 'lifestyle',
      name.replace(/-/g, ' '), isUnref ? { visibility: 'private' } : {});
  }

  // ==== STEP 4  Content / decorative images (c/) ====
  log('Uploading content images…');
  for (const file of fs.readdirSync(path.join(ASSETS_DIR, 'c'))) {
    if (!file.endsWith('.webp')) continue;
    const name = file.replace('.webp', '');
    const isUnref = UNREFERENCED.has(`c/${file}`);
    await importAsset(`c:${name}`, path.join(ASSETS_DIR, 'c', file), 'decorative',
      name.replace(/-/g, ' '), isUnref ? { visibility: 'private' } : {});
  }

  // ==== STEP 5  Videos (v/) ====
  log('Uploading videos…');
  for (const file of fs.readdirSync(path.join(ASSETS_DIR, 'v'))) {
    const ext = path.extname(file).toLowerCase();
    if (ext !== '.mp4' && ext !== '.jpg') continue;
    const assetType = ext === '.mp4' ? 'video' : 'video_thumbnail';
    await importAsset(`v:${file}`, path.join(ASSETS_DIR, 'v', file), assetType,
      path.basename(file, ext).replace(/-/g, ' '));
  }

  // ==== STEP 6  Logos / icons (img/) ====
  log('Uploading logos…');
  for (const [file, assetType] of Object.entries(LOGO_TYPES)) {
    const fp = path.join(ASSETS_DIR, 'img', file);
    if (!fs.existsSync(fp)) continue;
    const name = file.replace(/\.\w+$/, '');
    const isUnref = UNREFERENCED.has(`img/${file}`);
    await importAsset(`img:${name}`, fp, assetType, name.replace(/-/g, ' '),
      isUnref ? { visibility: 'private' } : {});
  }

  log(`Assets total: ${report.assets.uploaded} new, ${report.assets.skipped} skipped, ${report.assets.errors.length} errors`);

  // ==== STEP 7  Mark unreferenced assets ====
  log('Marking unreferenced assets…');
  for (const relPath of UNREFERENCED) {
    const r = await Asset.findOneAndUpdate(
      { originalPath: `assets/${relPath}`, status: { $ne: 'unmapped' } },
      { status: 'unmapped', visibility: 'private' },
    );
    if (r) report.unreferenced.marked++;
  }
  log(`  ${report.unreferenced.marked} marked unmapped`);

  // ==== STEP 8  Categories ====
  log('Creating categories…');
  for (let i = 0; i < BQ.CATS.length; i++) {
    const cat = BQ.CATS[i];
    const sourceKey = `cat:${cat.id}`;

    const em = await MigrationMap.findOne({ source: 'static', sourceKey });
    if (em) {
      const ec = await Category.findById(em.targetId);
      if (ec) { categoryMap.set(cat.id, ec._id); report.categories.skipped++; continue; }
    }

    const bannerAsset = assetMap.get(cat.img.startsWith('b:') ? cat.img : cat.img);
    const thumbAsset = assetMap.get(cat.thumb);
    const lifeKey = BQ.LIFE[cat.id];
    const lifeAsset = lifeKey ? assetMap.get(lifeKey) : null;
    const bentoKey = BENTO_IMAGES[cat.id];
    const homeAsset = bentoKey ? assetMap.get(bentoKey) : null;
    let reelAsset = null;
    for (const [rn, cs] of Object.entries(REEL_CATEGORY_MAP)) {
      if (cs === cat.id) { reelAsset = assetMap.get(`v:${rn}.mp4`); break; }
    }

    try {
      const doc = await Category.create({
        name: cat.name,
        slug: cat.id,
        bannerImage: bannerAsset?._id,
        thumbImage: thumbAsset?._id,
        homeImage: homeAsset?._id,
        lifestyleImage: lifeAsset?._id,
        reelVideo: reelAsset?._id,
        homeTileSize: TILE_SIZES[cat.id] || 'normal',
        displayOrder: i,
        status: 'active',
        showOnHome: true,
        stats: { productCount: cat.count, minPricePaise: cat.min * 100 },
        sourceRef: `static:${cat.id}`,
      });
      categoryMap.set(cat.id, doc._id);

      const links = [
        [bannerAsset, 'bannerImage'], [thumbAsset, 'thumbImage'],
        [homeAsset, 'homeImage'], [lifeAsset, 'lifestyleImage'],
        [reelAsset, 'reelVideo'],
      ];
      for (const [a, f] of links) {
        if (a) await assetService.linkUsage(a._id, 'Category', doc._id, f);
      }

      await MigrationMap.create({ source: 'static', sourceKey, targetModel: 'Category', targetId: doc._id, runId });
      report.categories.created++;
    } catch (err) {
      if (err.code === 11000) {
        const ec = await Category.findOne({ slug: cat.id });
        if (ec) categoryMap.set(cat.id, ec._id);
        report.categories.skipped++;
      } else throw err;
    }
  }
  log(`Categories: ${report.categories.created} created, ${report.categories.skipped} skipped`);

  // ==== STEP 9  Products ====
  log('Creating products…');
  const VALID_TAGS = new Set(Product.TAGS);
  for (let i = 0; i < BQ.PRODUCTS.length; i++) {
    const p = BQ.PRODUCTS[i];
    const sourceKey = `prod:${p.c}`;

    const em = await MigrationMap.findOne({ source: 'static', sourceKey });
    if (em) {
      const ep = await Product.findById(em.targetId);
      if (ep) { report.products.skipped++; continue; }
    }

    const { karat, colour } = parseMetalLabel(p.m);
    const catId = categoryMap.get(p.cat);
    if (!catId) {
      report.assets.errors.push({ key: p.c, error: `Category ${p.cat} not found` });
      continue;
    }

    const images = [];
    for (let j = 0; j < p.im.length; j++) {
      const a = assetMap.get(p.im[j]);
      if (a) images.push({ asset: a._id, order: j, alt: p.n });
    }

    const tags = [];
    if (p.t && VALID_TAGS.has(p.t)) tags.push(p.t);

    const isVerified = p.c === '22NP3276';

    try {
      const doc = await Product.create({
        sku: p.c,
        slug: slugify(p.c),
        name: p.n,
        shortDescription: p.d,
        category: catId,
        tags,
        isBridal: p.br,
        metalLabel: p.m,
        metalColour: colour,
        goldKarat: karat,
        pricingMode: 'override',
        priceOverridePaise: p.p * 100,
        pricePaise: p.p * 100,
        images,
        thumbnail: images[0]?.asset,
        status: 'draft',
        isActive: true,
        verification: 'pending',
        priceVerification: isVerified ? 'verified' : 'pending',
        sourceRef: `static:${p.c}`,
      });

      for (const img of images) {
        await assetService.linkUsage(img.asset, 'Product', doc._id, 'images');
      }
      if (images[0]) {
        await assetService.linkUsage(images[0].asset, 'Product', doc._id, 'thumbnail');
      }

      await MigrationMap.create({ source: 'static', sourceKey, targetModel: 'Product', targetId: doc._id, runId });
      report.products.created++;
    } catch (err) {
      if (err.code === 11000) {
        report.products.skipped++;
      } else throw err;
    }

    if ((i + 1) % 25 === 0) log(`  ${i + 1}/${BQ.PRODUCTS.length}…`);
  }
  log(`Products: ${report.products.created} created, ${report.products.skipped} skipped`);

  // ==== STEP 10  Metal rates ====
  log('Creating metal rates…');
  const rateDate = new Date(BQ.RATES.date);
  const rateRows = [
    { metal: 'gold', karat: 24, ratePerG: BQ.RATES.gold24 },
    { metal: 'gold', karat: 22, ratePerG: BQ.RATES.gold22 },
    { metal: 'gold', karat: 18, ratePerG: BQ.RATES.gold18 },
    { metal: 'silver', karat: 0, ratePerG: BQ.RATES.silver },
  ];
  for (const r of rateRows) {
    const sk = `rate:${r.metal}:${r.karat}`;
    if (await MigrationMap.findOne({ source: 'static', sourceKey: sk })) {
      report.metalRates.skipped++;
      continue;
    }
    try {
      const doc = await MetalRate.create({
        metal: r.metal,
        karat: r.karat,
        ratePerG: mongoose.Types.Decimal128.fromString(String(r.ratePerG)),
        effectiveFrom: rateDate,
        source: 'migration',
      });
      await MigrationMap.create({ source: 'static', sourceKey: sk, targetModel: 'MetalRate', targetId: doc._id, runId });
      report.metalRates.created++;
    } catch (err) {
      if (err.code !== 11000) throw err;
      report.metalRates.skipped++;
    }
  }
  log(`Metal rates: ${report.metalRates.created} created`);

  // ==== STEP 11  Business settings ====
  if (!(await BusinessSettings.findOne({ key: 'business' }))) {
    const hl = assetMap.get('img:logo-ink');
    const fl = assetMap.get('img:logo-white');
    const fav = assetMap.get('img:icon-192');
    await BusinessSettings.create({
      key: 'business',
      company: { name: 'Blumaq Diamonds' },
      whatsapp: BQ.WA,
      branding: { headerLogo: hl?._id, footerLogo: fl?._id, favicon: fav?._id },
    });
    report.businessSettings = true;
    log('Business settings created');
  }

  // ==== STEP 12  Announcement ====
  if (!(await Announcement.findOne({}))) {
    await Announcement.create({
      status: 'active',
      text: 'Free shipping on all orders above ₹50,000 · BIS-hallmarked 18K gold · IGI-certified natural diamonds',
      backgroundColor: '#0c1b2f',
      textColor: '#ffffff',
    });
    log('Announcement created');
  }

  // ==== STEP 13  Social links ====
  for (const sl of [
    { name: 'whatsapp', link: `https://wa.me/${BQ.WA}` },
    { name: 'instagram', link: 'https://instagram.com/blumaqdiamonds' },
  ]) {
    try { await SocialMediaLink.create(sl); } catch (e) { if (e.code !== 11000) throw e; }
  }
  log('Social links done');

  // ==== STEP 14  Homepage sections ====
  const reelVideos = [];
  for (const name of REEL_ORDER) {
    const vid = assetMap.get(`v:${name}.mp4`);
    const poster = assetMap.get(`v:${name}.jpg`);
    if (vid || poster) {
      reelVideos.push({ video: vid?._id, poster: poster?._id, caption: REEL_CAPTIONS[name] || '' });
    }
  }
  const sections = [
    { key: 'reels', heading: 'Watch the sparkle', kicker: '@blumaqdiamonds', videos: reelVideos, order: 12 },
    { key: 'bento', heading: 'Shop by category', kicker: 'Find your sparkle',
      description: 'Eight collections, one promise — certified natural diamonds in 18K gold.', order: 2 },
    { key: 'know_4cs', heading: 'The 4Cs, simply explained', kicker: 'Know your diamond',
      items: ['4c-cut', '4c-colour', '4c-clarity', '4c-carat'].map(n => ({
        image: assetMap.get(`b:${n}`)?._id, label: n.replace('4c-', ''),
      })), order: 11 },
    { key: 'stories', heading: 'Shop by category', order: 1 },
    { key: 'trending', heading: 'Trending now', kicker: 'What’s hot', order: 3 },
    { key: 'promo_duo', order: 4 },
    { key: 'posters', heading: 'Our collections', kicker: 'Handpicked for you', order: 5 },
    { key: 'promise_band', order: 6 },
    { key: 'prices', heading: 'Shop by price', order: 7 },
    { key: 'gifts', heading: 'Gifts under ₹50,000', kicker: 'Gifting made easy', order: 8 },
    { key: 'recommended', heading: 'You may also like', order: 9 },
    { key: 'usp', order: 10 },
    { key: 'store_block', heading: 'Visit our store', order: 13 },
    { key: 'seo_block', order: 14 },
    { key: 'promo_strip', order: 0 },
  ];
  for (const s of sections) {
    try {
      await HomepageSection.create({ ...s, enabled: true });
    } catch (e) { if (e.code !== 11000) throw e; }
  }
  log('Homepage sections created');

  // ==== STEP 15  Hero banners ====
  const heroBannerCount = await Banner.countDocuments({ type: 'hero' });
  if (heroBannerCount === 0) {
    const slides = [
      {
        type: 'hero', displayOrder: 0, published: true,
        bigTitle: 'Blumaq Diamonds', smallTitle: 'Natural diamond jewellery',
        description: 'Handcrafted in 18K gold, certified by IGI.',
        button1: { name: 'Shop now', link: '/shop' },
        layout: { theme: 'navy', gemImage: assetMap.get('c:dia-1')?._id, scatterImage: assetMap.get('c:dia-scatter')?._id },
      },
      {
        type: 'hero', displayOrder: 1, published: true,
        bigTitle: 'Bridal Collection', smallTitle: 'Made for the moments',
        description: 'Necklace sets, jhumkas & bangles for the bride.',
        button1: { name: 'Explore bridal', link: '/shop?tag=Bridal' },
        image: assetMap.get('c:necklace-bridal')?._id,
        layout: { theme: 'teal' },
      },
      {
        type: 'hero', displayOrder: 2, published: true,
        bigTitle: 'The Blumaq Sparkle', smallTitle: 'Every stone hand-picked',
        description: 'Diamonds you can wear with peace of mind.',
        button1: { name: 'Explore', link: '/shop' },
        image: assetMap.get('b:model-saree')?._id,
        layout: { theme: 'photo', objectPosition: '70% 22%' },
      },
    ];
    for (const s of slides) {
      const b = await Banner.create(s);
      await MigrationMap.create({ source: 'static', sourceKey: `banner:hero:${s.displayOrder}`, targetModel: 'Banner', targetId: b._id, runId });
    }
    log('Hero banners created');
  }

  // ==== Report ====
  report.finishedAt = new Date().toISOString();
  report.duration = `${((new Date(report.finishedAt) - new Date(report.startedAt)) / 1000).toFixed(1)}s`;

  log('\n=== Migration Report ===');
  log(`Run ID:          ${report.runId}`);
  log(`Duration:        ${report.duration}`);
  log(`Assets:          ${report.assets.uploaded} new, ${report.assets.skipped} skipped, ${report.assets.errors.length} errors`);
  log(`Categories:      ${report.categories.created} created, ${report.categories.skipped} skipped`);
  log(`Products:        ${report.products.created} created, ${report.products.skipped} skipped`);
  log(`Metal rates:     ${report.metalRates.created} created, ${report.metalRates.skipped} skipped`);
  log(`Settings:        ${report.businessSettings ? 'created' : 'existed'}`);
  log(`Unreferenced:    ${report.unreferenced.marked} marked unmapped`);
  if (report.assets.errors.length) {
    log('\nErrors:');
    report.assets.errors.forEach(e => log(`  ${e.key}: ${e.error}`));
  }

  return report;
}

// ---- CLI runner ----
if (require.main === module) {
  (async () => {
    let mms;
    try {
      if (!process.env.MONGODB_URI) {
        console.log('No MONGODB_URI — starting mongodb-memory-server…');
        const { MongoMemoryReplSet } = require('mongodb-memory-server');
        mms = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(mms.getUri());
      } else {
        const opts = {};
        if (process.env.MONGODB_DB_NAME) opts.dbName = process.env.MONGODB_DB_NAME;
        await mongoose.connect(process.env.MONGODB_URI, opts);
        console.log(`Connected to: ${mongoose.connection.db.databaseName}`);
      }

      const report = await runMigration();

      const reportPath = path.join(__dirname, '..', 'migration-report.json');
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(`\nReport saved to ${reportPath}`);
    } catch (err) {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    } finally {
      await mongoose.disconnect();
      if (mms) await mms.stop();
    }
  })();
}

module.exports = { runMigration };
