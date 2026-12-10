const crypto = require('node:crypto');
const { fail } = require('../utils/response');

function createCsrf(env) {
  const isProduction = env.NODE_ENV === 'production';
  const authCookie = { httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', path: '/api/admin', maxAge: 7 * 24 * 60 * 60 * 1000 };
  const csrfCookie = { ...authCookie, httpOnly: false, path: '/api' };
  const sign = (binding, nonce) => {
    const value = `${binding}.${nonce}`;
    const signature = crypto.createHmac('sha256', env.CSRF_SECRET).update(value).digest('base64url');
    return `${value}.${signature}`;
  };
  const equal = (a, b) => {
    const left = Buffer.from(String(a || ''));
    const right = Buffer.from(String(b || ''));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  };
  function bootstrap(req, res, sessionId) {
    let context = req.cookies?.csrf_context;
    if (!sessionId && !context) {
      context = crypto.randomBytes(32).toString('base64url');
      res.cookie('csrf_context', context, authCookie);
    }
    const token = sign(sessionId ? String(sessionId) : context, crypto.randomBytes(24).toString('base64url'));
    res.cookie('csrf_token', token, csrfCookie);
    return token;
  }
  function verify(bindingForRequest) {
    return (req, res, next) => {
      const cookie = req.cookies?.csrf_token;
      const header = req.get('x-csrf-token');
      if (!cookie || !header || !equal(cookie, header)) return fail(res, 'CSRF validation failed', 403, 'CSRF_INVALID');
      const parts = cookie.split('.');
      if (parts.length !== 3) return fail(res, 'CSRF validation failed', 403, 'CSRF_INVALID');
      const [binding, nonce, signature] = parts;
      const expected = crypto.createHmac('sha256', env.CSRF_SECRET).update(`${binding}.${nonce}`).digest('base64url');
      if (!equal(signature, expected) || !equal(binding, bindingForRequest(req))) return fail(res, 'CSRF validation failed', 403, 'CSRF_INVALID');
      next();
    };
  }
  const preAuth = verify((req) => req.cookies?.csrf_context || '');
  const session = verify((req) => req.authSession?._id?.toString() || '');
  return { bootstrap, preAuth, session };
}

module.exports = { createCsrf };
