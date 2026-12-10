require('dotenv').config();

const { loadEnv } = require('./config/environment');
const { connectDB } = require('./config/database');
const { createApp } = require('./app');
const { logger } = require('./utils/logger');

async function start() {
  const env = loadEnv();
  const app = createApp(env);

  await connectDB(env.MONGODB_URI, env.MONGODB_DB_NAME);

  const onListen = () => logger.info(`Blumaq Diamonds API listening on port ${env.PORT} [${env.NODE_ENV}]`);
  if (env.LOCAL_ADMIN_AUTH_BYPASS === 'true') app.listen(env.PORT, '127.0.0.1', onListen);
  else app.listen(env.PORT, onListen);
}

if (!process.env.VERCEL) {
  start().catch((err) => {
    logger.fatal({ err }, 'Failed to start server');
    process.exit(1);
  });
}
