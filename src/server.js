require('dotenv').config();

const { loadEnv } = require('./config/environment');
const { connectDB } = require('./config/database');
const { createApp } = require('./app');
const { logger } = require('./utils/logger');

async function start() {
  const env = loadEnv();
  const app = createApp(env);
  app.listen(env.PORT, '0.0.0.0', () => {
    logger.info(`Blumaq Diamonds API listening on port ${env.PORT} [${env.NODE_ENV}]`);
  });

  const connectWithRetry = () => {
    connectDB(env.MONGODB_URI, env.MONGODB_DB_NAME)
      .then(() => logger.info('Database connection ready'))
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
