function hasDollarKeys(obj) {
  if (typeof obj !== 'object' || obj === null) return false;
  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.')) return true;
    if (typeof obj[key] === 'object' && hasDollarKeys(obj[key])) return true;
  }
  return false;
}

function sanitize(req, res, next) {
  for (const target of [req.body, req.query, req.params]) {
    if (target && typeof target === 'object' && hasDollarKeys(target)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_INPUT', message: 'Illegal keys in request' },
      });
    }
  }
  next();
}

module.exports = { sanitize };
