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

function createApp(env) {
  const app = express();
  const routeEnv = {
    ...env,
    LOCAL_ADMIN_AUTH_BYPASS:
      env.NODE_ENV === 'development' && env.LOCAL_ADMIN_AUTH_BYPASS === 'true' && !process.env.VERCEL
        ? 'true'
        : 'false',
  };
  app.set('trust proxy', 1);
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

  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: env.NODE_ENV === 'production' ? 300 : 5000,
      standardHeaders: true,
      legacyHeaders: false,
      message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many requests' } },
    })
  );

  app.use(express.json({ limit: '1mb' }));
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
