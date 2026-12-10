function success(res, data, statusCode = 200) {
  const body = { success: true };
  if (data !== undefined) body.data = data;
  return res.status(statusCode).json(body);
}

function created(res, data) {
  return success(res, data, 201);
}

function paginated(res, { docs, total, page, limit }) {
  return res.status(200).json({
    success: true,
    data: docs,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    },
  });
}

function fail(res, message, statusCode = 400, code = 'BAD_REQUEST') {
  return res.status(statusCode).json({
    success: false,
    error: { code, message },
  });
}

module.exports = { success, created, paginated, fail };
