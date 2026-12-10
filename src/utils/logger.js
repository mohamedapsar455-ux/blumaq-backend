const pino = require('pino');

const isProduction = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';
const isVercel = !!process.env.VERCEL;

const logger = pino({
  level: isTest
    ? 'silent'
    : isProduction || isVercel
      ? 'info'
      : 'debug',

  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'password',
      'otp',
      'token',
      'refreshToken',
      'secret',
      'secretConfig',
    ],
    censor: '[REDACTED]',
  },
});

module.exports = { logger };
