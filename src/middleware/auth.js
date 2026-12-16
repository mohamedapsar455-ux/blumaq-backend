const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { fail } = require('../utils/response');
const Staff = require('../models/Staff');
const Role = require('../models/Role');
const Session = require('../models/Session');
const { writeAuditEvent } = require('../services/audit.service');

function requireStaff(secret, { allowMustChange = false, localAdminAuthBypass = false } = {}) {
  if (localAdminAuthBypass && (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production')) {
    localAdminAuthBypass = false;
  }
  return async (req, res, next) => {
    const remoteAddress = req.socket?.remoteAddress || '';
    const isLoopback = remoteAddress === '127.0.0.1' || remoteAddress === '::1'
      || remoteAddress.startsWith('::ffff:127.');
    const isLocalHost = ['localhost', '127.0.0.1', '[::1]'].includes(req.hostname);
    if (localAdminAuthBypass && isLoopback && isLocalHost) {
      const localAdminId = '000000000000000000000001';
      req.staff = { sub: localAdminId, role: null, ver: 0, type: 'staff', isSuperAdmin: true, mustChangePassword: false };
      req.staffRecord = { _id: localAdminId, name: 'Local Admin', email: '', phone: null, isSuperAdmin: true, mustChangePassword: false, __v: 0 };
      req.staffRole = null;
      req.authSession = { _id: localAdminId };
      return next();
    }
    const token = req.cookies?.staff_token;
    if (!token) return fail(res, 'Authentication required', 401, 'UNAUTHORIZED');
    try {
      const payload = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: 'blumaq-admin', audience: 'blumaq-admin' });
      if (payload.type !== 'staff' || !payload.sid || !mongoose.isValidObjectId(payload.sub)) throw new Error('Invalid token');
      const [staff, session] = await Promise.all([
        Staff.findById(payload.sub).select('name email phone role isSuperAdmin image status tokenVersion mustChangePassword __v').lean(),
        Session.findOne({ _id: payload.sid, subject: payload.sub, subjectType: 'staff', revokedAt: null, expiresAt: { $gt: new Date() } }).lean(),
      ]);
      if (!staff || staff.status !== 'active' || !session || staff.tokenVersion !== payload.ver || session.tokenVersion !== payload.ver) throw new Error('Inactive session');
      let role = null;
      if (staff.role) role = await Role.findOne({ _id: staff.role, status: 'active', archivedAt: null }).select('name permissions').lean();
      if (!staff.isSuperAdmin && !role) throw new Error('Inactive role');
      if (staff.mustChangePassword && !allowMustChange) return fail(res, 'Change your temporary password before continuing', 403, 'PASSWORD_CHANGE_REQUIRED');
      req.staff = { sub: String(staff._id), role: staff.role ? String(staff.role) : null, ver: staff.tokenVersion, type: 'staff', isSuperAdmin: staff.isSuperAdmin };
      req.staff.mustChangePassword = Boolean(staff.mustChangePassword);
      req.staffRecord = staff;
      req.staffRole = role;
      req.authSession = session;
      next();
    } catch (_err) {
      return fail(res, 'Invalid or expired session', 401, 'UNAUTHORIZED');
    }
  };
}

function requirePermission(permission) {
  return async (req, res, next) => {
    const allowed = req.staff?.isSuperAdmin || effectivePermissions(req.staffRole).includes(permission);
    if (!allowed) {
      try {
        await writeAuditEvent({ req, action: 'authorization.denied', entity: 'permission', diff: { permission, outcome: 'denied' } });
      } catch (_error) {
        return fail(res, 'Authorization audit is unavailable', 503, 'AUDIT_UNAVAILABLE');
      }
      return fail(res, 'You do not have permission to perform this action', 403, 'FORBIDDEN');
    }
    req.requiredPermission = permission;
    next();
  };
}

const MODULE_PERMISSIONS = {
  dashboard: ['dashboard.view'],
  order_management: ['order.view', 'order.update_status', 'order.update_shipment', 'order.invoice', 'order.export'],
  product_management: ['category.view', 'category.create', 'category.update', 'category.delete', 'product.view', 'product.create', 'product.update', 'product.archive', 'product.export', 'product.import', 'pricing.view', 'pricing.update', 'bulk.view', 'bulk.create', 'bulk.update', 'bulk.delete', 'enquiry.view', 'enquiry.resolve', 'blog.view', 'blog.create', 'blog.update', 'blog.delete', 'blog.publish', 'wishlist.view', 'wishlist.export', 'coupon.view', 'coupon.create', 'coupon.update', 'coupon.delete', 'asset.view', 'asset.upload', 'asset.update', 'asset.delete'],
  promotion_management: ['banner.view', 'banner.create', 'banner.update', 'banner.delete', 'banner.publish', 'promotion.deal_manage', 'promotion.announcement', 'promotion.home_sections', 'asset.view', 'asset.upload', 'asset.delete'],
  help_support: ['support.view'],
  reports_analytics: ['reports.view'],
  user_management: ['customer.view', 'customer.update_status', 'customer.export', 'role.view', 'role.create', 'role.update', 'role.delete', 'role.export', 'employee.view', 'employee.create', 'employee.update', 'employee.update_status'],
  system_settings: ['settings.business', 'settings.maintenance', 'settings.integrations', 'page.view', 'page.update', 'page.publish', 'social.manage', 'system.sitemap', 'system.analytics', 'system.currency', 'system.language', 'system.environment_view'],
  custom_jewellery_management: ['custom_order_settings.view', 'custom_order_settings.update', 'custom_order.view', 'custom_order.update', 'custom_order.export'],
};

function effectivePermissions(role) {
  if (!role) return [];
  return [...new Set([...(role.permissions || []), ...(role.modules || []).flatMap((module) => MODULE_PERMISSIONS[module] || [])])];
}

function optionalStaff(secret) {
  return (req, _res, next) => {
    const token = req.cookies?.staff_token;
    if (!token) return next();
    try {
      const payload = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: 'blumaq-admin', audience: 'blumaq-admin' });
      if (payload.type === 'staff') req.staff = payload;
    } catch (_e) { /* Public endpoints remain available without a valid optional session. */ }
    next();
  };
}

module.exports = { requireStaff, requirePermission, optionalStaff, effectivePermissions, MODULE_PERMISSIONS };
