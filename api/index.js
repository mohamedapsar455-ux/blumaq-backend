require('dotenv').config();

const { loadEnv } = require('../src/config/environment');
const { connectDB } = require('../src/config/database');
const { createApp } = require('../src/app');

let handlerPromise;

module.exports = async (req, res) => {
  if (!handlerPromise) {
    handlerPromise = Promise.resolve()
      .then(async () => {
        const env = { ...loadEnv(), LOCAL_ADMIN_AUTH_BYPASS: 'false' };
        await connectDB(env.MONGODB_URI, env.MONGODB_DB_NAME);
        return createApp(env);
      })
      .catch((error) => {
        handlerPromise = null;
        throw error;
      });
  }
  const handler = await handlerPromise;
  return handler(req, res);
};
