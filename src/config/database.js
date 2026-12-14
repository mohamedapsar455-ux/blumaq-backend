const mongoose = require('mongoose');
const { logger } = require('../utils/logger');

const connectionOptions = {
  maxPoolSize: 5,
  minPoolSize: 0,
  maxConnecting: 2,
  maxIdleTimeMS: 60000,
  serverSelectionTimeoutMS: 10000,
  waitQueueTimeoutMS: 10000,
};

let connectionPromise = null;

mongoose.connection.on('connected', () => {
  logger.info('MongoDB connected');
});

mongoose.connection.on('error', (error) => {
  logger.error({
    errorName: error?.name,
    errorCode: error?.code,
  }, 'MongoDB connection error');
});

mongoose.connection.on('disconnected', () => {
  logger.warn('MongoDB disconnected');
});

function connectDB(uri, dbName) {
  if (connectionPromise) return connectionPromise;
  if (mongoose.connection.readyState === 1) return Promise.resolve(mongoose.connection);

  mongoose.set('strictQuery', true);

  connectionPromise = Promise.resolve()
    .then(() => mongoose.connect(uri, { dbName, ...connectionOptions }))
    .then(() => mongoose.connection)
    .catch((error) => {
      connectionPromise = null;
      throw error;
    });

  return connectionPromise;
}

async function disconnectDB() {
  if (mongoose.connection.readyState === 0 && !connectionPromise) return;
  try {
    await mongoose.disconnect();
  } finally {
    connectionPromise = null;
  }
}

function getConnection() {
  return mongoose.connection;
}

module.exports = { connectDB, disconnectDB, getConnection };
