function notFound(req, res, _next) {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `${req.method} ${req.originalUrl} not found` },
  });
}

module.exports = { notFound };
