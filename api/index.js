require('dotenv').config();

const { loadEnv } = require('../src/config/environment');
const { connectDB } = require('../src/config/database');
const { createApp } = require('../src/app');

let handler;

module.exports = async (req, res) => {
  if (!handler) {
    // The serverless entry point is never the loopback-only development server.
    const env = { ...loadEnv(), LOCAL_ADMIN_AUTH_BYPASS: 'false' };
    await connectDB(env.MONGODB_URI, env.MONGODB_DB_NAME);
    handler = createApp(env);
  }
  return handler(req, res);
};
