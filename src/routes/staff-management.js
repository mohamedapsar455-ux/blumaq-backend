const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const { z } = require('zod');
const Staff = require('../models/Staff');
const Role = require('../models/Role');
const { MODULES } = require('../models/Role');
const { requireStaff, requirePermission, effectivePermissions, MODULE_PERMISSIONS } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { withAuditedMutation } = require('../services/audit.service');
const { success, created, paginated, fail } = require('../utils/response');

const allPermissions = [...new Set(Object.values(MODULE_PERMISSIONS).flat())].sort();
const roleStatus = z.enum(['active', 'inactive']);
const pageSchema = z.object({ q: z.string().trim().max(100).optional(), status: z.enum(['active', 'inactive']).optional(), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) }).strict();
const safeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const roleFields = z.object({
  name: z.string().trim().min(2).max(80), modules: z.array(z.enum(MODULES)).max(MODULES.length),
  permissions: z.array(z.string().min(1).max(80)).max(100).refine((list) => new Set(list).size === list.length).refine((list) => list.every((permission) => allPermissions.includes(permission)), 'Unknown permission'),
  status: roleStatus.optional(),
}).strict();
const staffFields = z.object({
  name: z.string().trim().min(1).max(120), email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  phone: z.string().trim().max(30).optional(), role: z.string().refine(mongoose.Types.ObjectId.isValid),
}).strict();
const staffProjection = 'name email phone role image status mustChangePassword lastLoginAt createdAt updatedAt __v';
const passwordInput = z.string().min(12).max(72).refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be at most 72 UTF-8 bytes');

function grantsFor(modules = [], explicit = []) {
  return new Set([...explicit, ...modules.flatMap((module) => MODULE_PERMISSIONS[module] || [])]);
}
function actorCanGrant(req, modules, permissions) {
  if (req.staff?.isSuperAdmin) return true;
  const allowed = new Set(effectivePermissions(req.staffRole));
  return [...grantsFor(modules, permissions)].every((permission) => allowed.has(permission));
}
function createRouter(env) {
  const router = express.Router(); const auth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' }); const csrf = createCsrf(env);
  const listQuery = z.object({ body: z.any().optional(), query: pageSchema, params: z.object({}).strict() }).strict();
  const emptyQuery = z.object({ body: z.any().optional(), query: z.object({}).strict(), params: z.object({}).strict() }).strict();

  router.get('/permissions', auth, requirePermission('role.view'), (_req, res) => success(res, { modules: MODULES, permissions: allPermissions }));
  router.get('/roles', auth, requirePermission('role.view'), async (_req, res, next) => {
    try { const rows = await Role.find({ archivedAt: null }).select('name modules permissions status isSystem createdAt updatedAt __v').sort({ name: 1 }).lean(); return success(res, rows); }
    catch (error) { next(error); }
  });
  router.get('/roles/assignable', auth, async (req, res, next) => {
    try {
      if (!req.staff.isSuperAdmin && !effectivePermissions(req.staffRole).includes('employee.create')) return fail(res, 'You do not have permission to assign staff roles', 403, 'FORBIDDEN');
      const rows = await Role.find({ status: 'active', archivedAt: null }).select('name modules permissions status isSystem').sort({ name: 1 }).lean();
      return success(res, rows.filter((role) => actorCanGrant(req, role.modules, role.permissions)));
    } catch (error) { next(error); }
  });
  router.post('/roles', auth, requirePermission('role.create'), csrf.session, async (req, res, next) => {
    try {
      const input = roleFields.parse(req.body);
      if (!actorCanGrant(req, input.modules, input.permissions)) return fail(res, 'You cannot grant permissions that your role does not have', 403, 'PERMISSION_ESCALATION');
      const saved = await withAuditedMutation(req, { action: 'role.create', entity: 'role', diff: { fields: ['name', 'modules', 'permissions', 'status'] } }, async (session) => {
        const [role] = await Role.create([{ ...input, createdBy: req.staff.sub, isSystem: false }], { session }); return role;
      });
      return created(res, saved);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid role data', 400, 'VALIDATION_ERROR'); if (error.code === 11000) return fail(res, 'A role with this name already exists', 409, 'ROLE_EXISTS'); next(error); }
  });
  router.put('/roles/:id', auth, requirePermission('role.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid role ID', 400, 'INVALID_ID');
      const input = roleFields.extend({ version: z.number().int().min(0) }).parse(req.body);
      if (!actorCanGrant(req, input.modules, input.permissions)) return fail(res, 'You cannot grant permissions that your role does not have', 403, 'PERMISSION_ESCALATION');
      const { version, ...patch } = input;
      const role = await withAuditedMutation(req, { action: 'role.update', entity: 'role', diff: { fields: Object.keys(patch) } }, async (session) => {
        return Role.findOneAndUpdate({ _id: req.params.id, archivedAt: null, isSystem: false, __v: version }, { $set: patch, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true, session });
      });
      if (!role) {
        const exists = await Role.exists({ _id: req.params.id, archivedAt: null });
        const system = exists && await Role.exists({ _id: req.params.id, archivedAt: null, isSystem: true });
        return fail(res, !exists ? 'Role not found' : system ? 'System roles cannot be changed' : 'Role changed; refresh and try again', !exists ? 404 : 409, !exists ? 'NOT_FOUND' : system ? 'SYSTEM_ROLE' : 'VERSION_CONFLICT');
      }
      return success(res, role);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid role data', 400, 'VALIDATION_ERROR'); if (error.code === 11000) return fail(res, 'A role with this name already exists', 409, 'ROLE_EXISTS'); next(error); }
  });
  router.delete('/roles/:id', auth, requirePermission('role.delete'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid role ID', 400, 'INVALID_ID');
      const body = z.object({ version: z.number().int().min(0) }).strict().parse(req.body);
      const role = await withAuditedMutation(req, { action: 'role.archive', entity: 'role', diff: { status: 'archived' } }, async (session) => {
        const current = await Role.findOne({ _id: req.params.id, archivedAt: null }).session(session);
        if (!current || current.isSystem || current.__v !== body.version || await Staff.exists({ role: current._id }).session(session)) return null;
        return Role.findOneAndUpdate({ _id: current._id, isSystem: false, __v: body.version, archivedAt: null }, { $set: { archivedAt: new Date(), archivedBy: req.staff.sub, status: 'inactive' }, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true, session });
      });
      if (!role) return fail(res, 'Role is missing, changed, protected, or assigned to an active employee', 409, 'ROLE_NOT_ARCHIVABLE');
      return success(res, { archived: true });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid role data', 400, 'VALIDATION_ERROR'); next(error); }
  });

  router.get('/employees', auth, requirePermission('employee.view'), async (req, res, next) => {
    try {
      const { q = '', status, page, limit } = pageSchema.parse(req.query); const filter = {};
      if (status) filter.status = status;
      if (q) { const term = safeRegex(q); filter.$or = [{ name: { $regex: term, $options: 'i' } }, { email: { $regex: term, $options: 'i' } }, { phone: { $regex: term, $options: 'i' } }]; }
      const [docs, total] = await Promise.all([Staff.find(filter).select(staffProjection).populate('role', 'name status').sort({ createdAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(), Staff.countDocuments(filter)]);
      return paginated(res, { docs, total, page, limit });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid employee query', 400, 'VALIDATION_ERROR'); next(error); }
  });
  router.post('/employees', auth, requirePermission('employee.create'), csrf.session, async (req, res, next) => {
    try {
      const input = staffFields.extend({ password: passwordInput }).strict().parse(req.body);
      const role = await Role.findOne({ _id: input.role, status: 'active', archivedAt: null }).select('_id').lean();
      if (!role) return fail(res, 'Select an active role', 400, 'INVALID_ROLE');
      const hash = await bcrypt.hash(input.password, 12);
      const { password, ...fields } = input;
      const saved = await withAuditedMutation(req, { action: 'employee.create', entity: 'staff', diff: { fields: Object.keys(fields), passwordSet: true } }, async (session) => {
        const [staff] = await Staff.create([{ ...fields, role: role._id, passwordHash: hash, mustChangePassword: true, passwordChangedAt: new Date() }], { session }); return staff;
      });
      return created(res, await Staff.findById(saved._id).select(staffProjection).populate('role', 'name status').lean());
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid employee data', 400, 'VALIDATION_ERROR'); if (error.code === 11000) return fail(res, 'An employee already uses this email', 409, 'EMPLOYEE_EXISTS'); next(error); }
  });
  router.put('/employees/:id', auth, requirePermission('employee.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid employee ID', 400, 'INVALID_ID');
      const input = staffFields.extend({ version: z.number().int().min(0) }).strict().parse(req.body); const { version, ...patch } = input;
      const target = await Staff.findById(req.params.id).select('isSuperAdmin __v').lean();
      if (target?.isSuperAdmin && !req.staff.isSuperAdmin) return fail(res, 'Super admin accounts cannot be changed here', 403, 'PROTECTED_ACCOUNT');
      if (!await Role.exists({ _id: patch.role, status: 'active', archivedAt: null })) return fail(res, 'Select an active role', 400, 'INVALID_ROLE');
      const updated = await withAuditedMutation(req, { action: 'employee.update', entity: 'staff', diff: { fields: Object.keys(patch) } }, async (session) => Staff.findOneAndUpdate({ _id: req.params.id, __v: version, isSuperAdmin: false }, { $set: patch, $inc: { __v: 1 } }, { returnDocument: 'after', runValidators: true, session }).select(staffProjection).populate('role', 'name status'));
      if (!updated) return fail(res, 'Employee not found, protected, or changed; refresh and try again', 409, 'VERSION_CONFLICT');
      return success(res, updated);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid employee data', 400, 'VALIDATION_ERROR'); if (error.code === 11000) return fail(res, 'An employee already uses this email', 409, 'EMPLOYEE_EXISTS'); next(error); }
  });
  router.patch('/employees/:id/status', auth, requirePermission('employee.update_status'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid employee ID', 400, 'INVALID_ID');
      const input = z.object({ status: roleStatus, version: z.number().int().min(0) }).strict().parse(req.body);
      if (String(req.params.id) === req.staff.sub) return fail(res, 'You cannot change your own account status', 400, 'SELF_STATUS_CHANGE');
      const target = await Staff.findById(req.params.id).select('isSuperAdmin').lean();
      if (target?.isSuperAdmin && !req.staff.isSuperAdmin) return fail(res, 'Super admin accounts cannot be changed here', 403, 'PROTECTED_ACCOUNT');
      const saved = await withAuditedMutation(req, { action: 'employee.status', entity: 'staff', diff: { status: input.status } }, async (session) => Staff.findOneAndUpdate({ _id: req.params.id, __v: input.version, isSuperAdmin: false }, { $set: { status: input.status }, $inc: { __v: 1, tokenVersion: 1 } }, { returnDocument: 'after', runValidators: true, session }).select(staffProjection));
      if (!saved) return fail(res, 'Employee not found, protected, or changed; refresh and try again', 409, 'VERSION_CONFLICT');
      return success(res, saved);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid employee status', 400, 'VALIDATION_ERROR'); next(error); }
  });
  router.post('/employees/:id/password', auth, requirePermission('employee.update'), csrf.session, async (req, res, next) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return fail(res, 'Invalid employee ID', 400, 'INVALID_ID');
      const input = z.object({ password: passwordInput, version: z.number().int().min(0) }).strict().parse(req.body);
      const target = await Staff.findById(req.params.id).select('isSuperAdmin').lean();
      if (target?.isSuperAdmin && !req.staff.isSuperAdmin) return fail(res, 'Super admin credentials cannot be changed here', 403, 'PROTECTED_ACCOUNT');
      const passwordHash = await bcrypt.hash(input.password, 12);
      const saved = await withAuditedMutation(req, { action: 'employee.password.reset', entity: 'staff', diff: { passwordReset: true, sessionsRevoked: true } }, async (session) => Staff.findOneAndUpdate({ _id: req.params.id, __v: input.version, isSuperAdmin: false }, { $set: { passwordHash, mustChangePassword: true, passwordChangedAt: new Date() }, $inc: { __v: 1, tokenVersion: 1 } }, { returnDocument: 'after', session }));
      if (!saved) return fail(res, 'Employee not found, protected, or changed; refresh and try again', 409, 'VERSION_CONFLICT');
      return success(res, { passwordReset: true, mustChangePassword: true });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid password reset', 400, 'VALIDATION_ERROR'); next(error); }
  });

  return router;
}
module.exports = { createRouter, allPermissions };
