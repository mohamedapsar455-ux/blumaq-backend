const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const { logger } = require('./utils/logger');
const { sanitize } = require('./middleware/sanitize');
const { notFound } = require('./middleware/notFound');
const { errorHandler } = require('./middleware/errorHandler');
const { mountRoutes } = require('./routes');

const firstPartyOrigins = [
  'https://blumaquser.vercel.app',
  'https://blumaq-usersite.vercel.app',
  'https://blumaq-admin.vercel.app',
  'https://dear-floralwhite-swan-57.hostingersite.com',
  'https://restored-red-mantis-19.hostingersite.com',
];

function parseTrustProxy(value) {
  const raw = String(value ?? 'true').trim();
  if (raw === '' || raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function createApp(env) {
  const app = express();
  const routeEnv = {
    ...env,
    LOCAL_ADMIN_AUTH_BYPASS:
      env.NODE_ENV === 'development' && env.LOCAL_ADMIN_AUTH_BYPASS === 'true' && !process.env.VERCEL
        ? 'true'
        : 'false',
  };
  // Hostinger serves the API through its CDN plus an internal proxy; trusting a single hop made
  // every visitor share the CDN's IP and one rate-limit bucket. TRUST_PROXY sets the trusted chain.
  app.set('trust proxy', parseTrustProxy(env.TRUST_PROXY));
  const corsOrigins = (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const origins = [...new Set([env.USER_SITE_URL, env.ADMIN_PANEL_URL, ...firstPartyOrigins, ...corsOrigins].filter(Boolean))];

  function isAllowedOrigin(origin) {
    if (!origin) return true;
    if (origins.includes(origin)) return true;
    for (const allowed of origins) {
      try {
        const a = new URL(allowed);
        const o = new URL(origin);
        if (a.protocol !== o.protocol || a.hostname.endsWith('.vercel.app')) continue;
        if (o.hostname.endsWith(`.${a.hostname}`)) return true;
      } catch { /* skip malformed */ }
    }
    return false;
  }

  app.use(
    helmet({
      contentSecurityPolicy: env.NODE_ENV === 'production' ? undefined : false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && !isAllowedOrigin(origin)) {
      logger.warn({ origin, allowed: origins }, 'origin denied');
      return res.status(403).json({ success: false, error: { code: 'ORIGIN_DENIED', message: 'Request origin is not allowed' } });
    }
    next();
  });

  app.use(
    cors({
      origin(origin, cb) {
        if (isAllowedOrigin(origin)) return cb(null, true);
        cb(null, false);
      },
      credentials: true,
      exposedHeaders: ['ETag', 'Content-Range', 'Accept-Ranges'],
    })
  );

  // Browsing the catalogue fires many GETs per page, so reads get a larger bucket than writes.
  const isRead = (req) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
  const limiterOptions = {
    windowMs: 15 * 60 * 1000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many requests' } },
  };
  const isProd = env.NODE_ENV === 'production';
  app.use(rateLimit({ ...limiterOptions, max: isProd ? Number(env.RATE_LIMIT_READ_MAX) || 3000 : 20000, skip: (req) => !isRead(req) }));
  app.use(rateLimit({ ...limiterOptions, max: isProd ? Number(env.RATE_LIMIT_WRITE_MAX) || 300 : 5000, skip: isRead }));

  // Keep the exact bytes of Razorpay webhooks: their signature is an HMAC of the raw body.
  app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/customer/payment/razorpay/webhook')) req.rawBody = Buffer.from(buf); } }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(cookieParser());
  app.use(sanitize);

  app.use((req, _res, next) => {
    logger.debug({ method: req.method, url: req.originalUrl }, 'request');
    next();
  });

  app.get('/api/health', (_req, res) => {
    const mongoose = require('mongoose');
    res.json({
      success: true,
      data: {
        status: 'online',
        env: env.NODE_ENV,
        db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
        timestamp: new Date().toISOString(),
      },
    });
  });

  mountRoutes(app, routeEnv);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
