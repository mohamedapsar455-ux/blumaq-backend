require('dotenv').config();
// Outgoing connections (Brevo email, Razorpay, Cloudinary) use IPv4 first. Hostinger's IPv6 source address can
// change, and Brevo blocks each new IP until it is authorized; the IPv4 address (authorized in Brevo) is fixed.
require('node:dns').setDefaultResultOrder(process.env.DNS_RESULT_ORDER === 'verbatim' ? 'verbatim' : 'ipv4first');

const { loadEnv } = require('./config/environment');
const { connectDB } = require('./config/database');
const { createApp } = require('./app');
const { logger } = require('./utils/logger');
const { repriceFormulaProducts } = require('./services/product-pricing.service');
const { importLegacyBlogs } = require('./services/legacy-blogs.service');
const { applyProductNames } = require('./services/product-names.service');
const { repairLegacyPaymentProviderIndex } = require('./services/payment-index.service');
const { mailMode, verifySmtp } = require('./services/mailer.service');

// Listing prices are stored on each product. Recalculate them from the formula when the server starts
// (so a deploy with a pricing change takes effect at once) and every 15 minutes, which also picks up
// gold and diamond rates that were saved with a later effective time.
const REPRICE_EVERY_MS = 15 * 60 * 1000;
let repricing = false;
async function repriceStoredPrices(reason) {
  if (repricing) return;
  repricing = true;
  try {
    const result = await repriceFormulaProducts();
    if (result.updated || result.failed) logger.info({ ...result, reason }, 'Recalculated stored product prices');
  } catch (error) {
    logger.error({ err: error.message, reason }, 'Recalculating stored product prices failed');
  } finally { repricing = false; }
}

async function start() {
  const env = loadEnv();
  const app = createApp(env);
  app.listen(env.PORT, '0.0.0.0', () => {
    logger.info(`Blumaq Diamonds API listening on port ${env.PORT} [${env.NODE_ENV}]`);
  });

  // One mail check at start-up (sends nothing), so the runtime log says whether email can work on this host.
  const mode = mailMode(env);
  if (mode === 'none') logger.warn('Email is not configured: set BREVO_API_KEY (or SMTP_HOST, SMTP_USER, SMTP_PASS)');
  else if (env.NODE_ENV !== 'test') {
    verifySmtp(env)
      .then(() => logger.info({ mode }, 'Email check OK: the mail provider accepted the credentials'))
      .catch((error) => logger.error({ mode, reason: error.message, ...(error.smtpText ? { providerReply: error.smtpText } : {}) }, 'Email check failed'));
  }

  const connectWithRetry = () => {
    connectDB(env.MONGODB_URI, env.MONGODB_DB_NAME)
      .then(() => {
        logger.info('Database connection ready');
        repairLegacyPaymentProviderIndex()
          .then((changed) => { if (changed) logger.info('Repaired unique payments provider/payment ID index'); })
          .catch((error) => logger.error({ err: error.message }, 'Repairing payment indexes failed'));
        repriceStoredPrices('startup');
        // Adds the previous website's blog posts once; posts already imported are skipped.
        importLegacyBlogs()
          .then((result) => { if (result.imported || result.failed.length) logger.info({ ...result, failed: result.failed.length }, 'Imported legacy blog posts'); })
          .catch((error) => logger.error({ err: error.message }, 'Importing legacy blog posts failed'));
        // Gives each product its descriptive name once; names staff have changed are kept.
        applyProductNames()
          .then((result) => { if (result.renamed) logger.info(result, 'Applied descriptive product names'); })
          .catch((error) => logger.error({ err: error.message }, 'Applying product names failed'));
        setInterval(() => repriceStoredPrices('schedule'), REPRICE_EVERY_MS).unref();
      })
      .catch((error) => {
        logger.error({ errorName: error?.name, errorCode: error?.code }, 'Database unavailable; retrying connection');
        const retry = setTimeout(connectWithRetry, 10000);
        retry.unref();
      });
  };
  connectWithRetry();
}

if (!process.env.VERCEL) {
  start().catch((err) => {
    logger.fatal({ err }, 'Failed to start server');
    process.exit(1);
  });
}
