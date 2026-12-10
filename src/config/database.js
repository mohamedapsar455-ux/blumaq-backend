const mongoose = require('mongoose');
const { logger } = require('../utils/logger');

let isConnected = false;

async function connectDB(uri, dbName) {
  if (isConnected) return;

  mongoose.set('strictQuery', true);

  mongoose.connection.on('connected', () => {
    isConnected = true;
    logger.info('MongoDB connected');
  });

  mongoose.connection.on('error', (err) => {
    logger.error({ err }, 'MongoDB connection error');
  });

  mongoose.connection.on('disconnected', () => {
    isConnected = false;
    logger.warn('MongoDB disconnected');
  });

  await mongoose.connect(uri, { dbName });
}

async function disconnectDB() {
  if (!isConnected) return;
  await mongoose.disconnect();
}

function getConnection() {
  return mongoose.connection;
}

module.exports = { connectDB, disconnectDB, getConnection };
