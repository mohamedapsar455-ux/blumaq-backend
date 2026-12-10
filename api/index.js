require('dotenv').config();

const { loadEnv } = require('../src/config/environment');
const { connectDB } = require('../src/config/database');
const { createApp } = require('../src/app');

let handler;

module.exports = async (req, res) => {
  if (!handler) {
    const env = loadEnv();
    await connectDB(env.MONGODB_URI, env.MONGODB_DB_NAME);
    handler = createApp(env);
  }
  return handler(req, res);
};
