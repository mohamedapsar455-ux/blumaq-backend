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

function createApp(env) {
  const app = express();
  const origins = [env.USER_SITE_URL, env.ADMIN_PANEL_URL];

  app.use(
    helmet({
      contentSecurityPolicy: env.NODE_ENV === 'production' ? undefined : false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && !origins.includes(origin)) {
      return res.status(403).json({ success: false, error: { code: 'ORIGIN_DENIED', message: 'Request origin is not allowed' } });
    }
    next();
  });

  app.use(
    cors({
      origin(origin, cb) {
        if (!origin || origins.includes(origin)) return cb(null, true);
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
    res.json({
      success: true,
      data: {
        status: 'online',
        env: env.NODE_ENV,
        timestamp: new Date().toISOString(),
      },
    });
  });

  mountRoutes(app, env);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
