const express = require('express');
const { z } = require('zod');
const Product = require('../models/Product');
const User = require('../models/User');
const Order = require('../models/Order');
const { requireStaff, requirePermission } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { success, fail } = require('../utils/response');

const DASHBOARD_ORDER_STATUSES = ['pending', 'confirmed', 'processing', 'delivered'];
const MAX_ANALYTICS_QUERY_MS = 2000;

function createRouter(env) {
  const router = express.Router();
  const dashboardQuerySchema = z.object({
    body: z.object({}).optional(),
    query: z.object({}).strict(),
    params: z.object({}),
  });

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  router.get('/analytics', requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' }), requirePermission('dashboard.view'), validate(dashboardQuerySchema), async (_req, res) => {
    try {
      const [totalProducts, totalCustomers, orderGroups] = await Promise.all([
        Product.countDocuments({ status: { $ne: 'archived' }, archivedAt: null }).maxTimeMS(MAX_ANALYTICS_QUERY_MS),
        User.countDocuments({ status: 'active' }).maxTimeMS(MAX_ANALYTICS_QUERY_MS),
        Order.aggregate([
          { $match: { status: { $in: DASHBOARD_ORDER_STATUSES } } },
          { $group: { _id: '$status', value: { $sum: 1 } } },
        ]).option({ maxTimeMS: MAX_ANALYTICS_QUERY_MS }),
      ]);
      const orderCounts = Object.fromEntries(DASHBOARD_ORDER_STATUSES.map((status) => [status, 0]));
      for (const group of orderGroups) orderCounts[group._id] = group.value;

      return success(res, {
        asOf: new Date().toISOString(),
        period: { kind: 'all_time_snapshot' },
        metrics: {
          totalSale: {
            availability: 'unavailable',
            value: null,
            reason: 'financial_rules_deferred',
          },
          totalProducts: { availability: 'available', value: totalProducts },
          totalCustomers: { availability: 'available', value: totalCustomers },
          orders: Object.fromEntries(DASHBOARD_ORDER_STATUSES.map((status) => [status, {
            availability: 'available',
            value: orderCounts[status],
          }])),
        },
      });
    } catch (_error) {
      return fail(res, 'Dashboard analytics are temporarily unavailable', 503, 'ANALYTICS_UNAVAILABLE');
    }
  });

  return router;
}

module.exports = { createRouter, DASHBOARD_ORDER_STATUSES };
