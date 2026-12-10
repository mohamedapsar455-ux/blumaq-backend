function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse({
      body: req.body,
      query: req.query,
      params: req.params,
    });
    if (!result.success) {
      const messages = result.error.issues.map(
        (i) => `${i.path.slice(1).join('.')}: ${i.message}`
      );
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: messages.join('. ') },
      });
    }
    req.validated = result.data;
    next();
  };
}

module.exports = { validate };
