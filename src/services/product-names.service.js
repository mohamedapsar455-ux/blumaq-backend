// One-time rename of the catalogue from generic names ("Traditional Ring") to names that describe each
// piece's design (data/product-names.json, written from the product photos). A product is renamed only
// while it still has its original generic name, and each product is recorded in the migration map, so a
// name staff change later is never overwritten. SKUs and web addresses are not touched.
const fs = require('fs');
const path = require('path');
const Product = require('../models/Product');
const MigrationMap = require('../models/MigrationMap');

const DATA_FILE = path.resolve(__dirname, '..', '..', 'data', 'product-names.json');
const sourceKey = (sku) => `product-name:${sku}`;

function loadProductNames(file = DATA_FILE) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

async function applyProductNames({ file = DATA_FILE, dryRun = false } = {}) {
  const rows = loadProductNames(file);
  const result = { total: rows.length, renamed: 0, alreadyDone: 0, keptStaffName: 0, missing: 0 };
  if (!rows.length) return result;
  const done = new Set((await MigrationMap.find({ source: 'static', sourceKey: { $in: rows.map(({ sku }) => sourceKey(sku)) } })
    .select('sourceKey').lean()).map((row) => row.sourceKey));

  for (const { sku, oldName, name } of rows) {
    if (done.has(sourceKey(sku))) { result.alreadyDone += 1; continue; }
    const product = await Product.findOne({ sku }).select('_id name images').lean();
    if (!product) { result.missing += 1; continue; }
    const generic = product.name === oldName;
    if (generic) result.renamed += 1; else result.keptStaffName += 1;
    if (dryRun) continue;
    if (generic) {
      // Picture descriptions that were built from the old name follow the new one.
      const images = (product.images || []).map((image) => (
        image.alt === `${oldName} ${sku}` || image.alt === oldName ? { ...image, alt: `${name} ${sku}` } : image));
      await Product.updateOne({ _id: product._id, name: oldName }, { $set: { name, images } });
    }
    await MigrationMap.create({ source: 'static', sourceKey: sourceKey(sku), targetModel: 'Product', targetId: product._id, runId: 'product-names' });
  }
  return result;
}

module.exports = { applyProductNames, loadProductNames };
