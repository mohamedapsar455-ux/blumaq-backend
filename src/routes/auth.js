const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const Staff = require('../models/Staff');
const Role = require('../models/Role');
const Session = require('../models/Session');
const { validate } = require('../middleware/validate');
const { requireStaff, effectivePermissions } = require('../middleware/auth');
const { createCsrf } = require('../middleware/csrf');
const { writeAuditEvent, withAuditedMutation } = require('../services/audit.service');
const { success, fail } = require('../utils/response');

function createRouter(env) {
  const router = express.Router();
  const csrf = createCsrf(env);
  const staffAuth = requireStaff(env.JWT_STAFF_SECRET, { localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const passwordChangeAuth = requireStaff(env.JWT_STAFF_SECRET, { allowMustChange: true, localAdminAuthBypass: env.LOCAL_ADMIN_AUTH_BYPASS === 'true' });
  const accessCookie = { httpOnly: true, secure: env.NODE_ENV === 'production', sameSite: 'strict', path: '/api', maxAge: 10 * 60 * 1000 };
  const refreshCookie = { httpOnly: true, secure: env.NODE_ENV === 'production', sameSite: 'strict', path: '/api/admin/auth', maxAge: 7 * 24 * 60 * 60 * 1000 };
  const csrfContextCookie = { httpOnly: true, secure: env.NODE_ENV === 'production', sameSite: 'strict', path: '/api/admin', maxAge: 7 * 24 * 60 * 60 * 1000 };
  const csrfTokenCookie = { httpOnly: false, secure: env.NODE_ENV === 'production', sameSite: 'strict', path: '/api', maxAge: 7 * 24 * 60 * 60 * 1000 };
  const clearCookie = (res, name, options) => res.clearCookie(name, { path: options.path, httpOnly: options.httpOnly, secure: options.secure, sameSite: options.sameSite });
  const tokenHash = (token) => crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(token).digest('hex');
  const audit = (action, req, staff, diff = {}, session, actorType = 'staff') => writeAuditEvent({
    req, action, entity: 'staff_session', entityId: staff?._id || staff?.sub,
    staff, actorType,
    diff: { outcome: diff.outcome, accountRef: diff.accountRef, reason: diff.reason },
  }, session);
  const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: env.AUTH_LOGIN_LIMIT || 8, standardHeaders: true, legacyHeaders: false,
    message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many requests' } } });
  const accountLoginLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: env.AUTH_ACCOUNT_LOGIN_LIMIT || 5,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET)
      .update(req.validated.body.email.trim().toLowerCase()).digest('hex'),
    message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many requests' } },
  });
  const refreshLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: env.AUTH_REFRESH_LIMIT || 30, standardHeaders: true, legacyHeaders: false,
    message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many requests' } } });
  const loginSchema = z.object({ body: z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) }), query: z.object({}).optional(), params: z.object({}) });
  const profileSchema = z.object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().regex(/^\+?[0-9 ()-]{7,24}$/).nullable().optional(),
    __v: z.number().int().min(0),
  }).strict();

  router.get('/csrf', (req, res) => success(res, { csrfToken: csrf.bootstrap(req, res) }));
  router.get('/csrf/session', passwordChangeAuth, (req, res) => success(res, { csrfToken: csrf.bootstrap(req, res, req.authSession._id) }));
  router.get('/csrf/refresh', resolveRefresh, (req, res) => success(res, { csrfToken: csrf.bootstrap(req, res, req.authSession._id) }));

  router.post('/login', loginLimit, csrf.preAuth, validate(loginSchema), accountLoginLimit, async (req, res, next) => {
    try {
      const email = req.validated.body.email.toLowerCase().trim();
      const { password } = req.validated.body;
      const staff = await Staff.findOne({ email }).select('+passwordHash');
      const hash = staff?.passwordHash || '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
      const match = await bcrypt.compare(password, hash);
      let role = null;
      if (staff?.role) role = await Role.findOne({ _id: staff.role, status: 'active', archivedAt: null }).select('name permissions').lean();
      const permittedAccount = staff && staff.status === 'active' && (staff.isSuperAdmin || role);
      if (!match || !permittedAccount) {
        const accountRef = crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(email).digest('hex').slice(0, 20);
        try { await audit('staff.login.failed', req, null, { outcome: 'denied', accountRef, reason: 'invalid_credentials' }, null, 'system'); }
        catch (_auditError) { return fail(res, 'Authentication service unavailable', 503, 'AUDIT_UNAVAILABLE'); }
        return fail(res, 'Invalid credentials', 401, 'INVALID_CREDENTIALS');
      }

      const rawRefresh = crypto.randomBytes(48).toString('base64url');
      const transaction = await mongoose.startSession();
      let sessionRecord;
      let loginStaff;
      let loginRole;
      try {
        await transaction.withTransaction(async () => {
          loginStaff = await Staff.findById(staff._id).session(transaction);
          loginRole = loginStaff?.role ? await Role.findOne({ _id: loginStaff.role, status: 'active', archivedAt: null }).session(transaction) : null;
          if (!loginStaff || loginStaff.status !== 'active' || (!loginStaff.isSuperAdmin && !loginRole)) {
            const denied = new Error('Login state changed');
            denied.code = 'LOGIN_STATE_CHANGED';
            throw denied;
          }
          [sessionRecord] = await Session.create([{
            subjectType: 'staff', subject: loginStaff._id, refreshTokenHash: tokenHash(rawRefresh),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), userAgent: String(req.get('user-agent') || '').slice(0, 300),
            ipHash: crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(req.ip || '').digest('hex'),
            tokenVersion: loginStaff.tokenVersion,
          }], { session: transaction });
          await Staff.updateOne({ _id: loginStaff._id }, { $set: { lastLoginAt: new Date() } }, { session: transaction });
          await audit('staff.login.success', req, loginStaff, { outcome: 'success' }, transaction);
        });
      } catch (error) {
        if (error.code === 'LOGIN_STATE_CHANGED') {
          const accountRef = crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(email).digest('hex').slice(0, 20);
          try { await audit('staff.login.failed', req, null, { outcome: 'denied', accountRef, reason: 'invalid_credentials' }, null, 'system'); }
          catch (_auditError) { return fail(res, 'Authentication service unavailable', 503, 'AUDIT_UNAVAILABLE'); }
          return fail(res, 'Invalid credentials', 401, 'INVALID_CREDENTIALS');
        }
        return fail(res, 'Authentication service unavailable', 503, 'AUTH_UNAVAILABLE');
      } finally { await transaction.endSession(); }

      const access = jwt.sign({ sub: String(loginStaff._id), sid: String(sessionRecord._id), ver: loginStaff.tokenVersion, type: 'staff' }, env.JWT_STAFF_SECRET,
        { algorithm: 'HS256', expiresIn: '10m', issuer: 'blumaq-admin', audience: 'blumaq-admin' });
      res.cookie('staff_token', access, accessCookie);
      res.cookie('staff_refresh', rawRefresh, refreshCookie);
      clearCookie(res, 'csrf_context', csrfContextCookie);
      return success(res, { staff: { id: loginStaff._id, name: loginStaff.name, email: loginStaff.email, isSuperAdmin: loginStaff.isSuperAdmin,
        permissions: loginStaff.isSuperAdmin ? [] : effectivePermissions(loginRole) } });
    } catch (err) { next(err); }
  });

  async function resolveRefresh(req, res, next) {
    try {
      const raw = req.cookies?.staff_refresh;
      if (!raw) return fail(res, 'Authentication required', 401, 'UNAUTHORIZED');
      const hashed = tokenHash(raw);
      const session = await Session.findOne({ subjectType: 'staff', $or: [{ refreshTokenHash: hashed }, { previousRefreshTokenHash: hashed }, { usedRefreshTokenHashes: hashed }] });
      if (!session) return fail(res, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      req.authSession = session;
      req.refreshRaw = raw;
      req.refreshHash = hashed;
      req.refreshIsReplay = session.refreshTokenHash !== hashed && (session.previousRefreshTokenHash === hashed || session.usedRefreshTokenHashes?.includes(hashed));
      next();
    } catch (err) { next(err); }
  }

  async function revokeAndAudit(req, session, action, reason) {
    await Session.updateOne({ _id: session._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    await audit(action, req, { sub: session.subject, _id: session.subject }, { outcome: 'revoked', reason });
  }

  router.post('/refresh', refreshLimit, resolveRefresh, csrf.session, async (req, res, next) => {
    try {
      const session = req.authSession;
      if (req.refreshIsReplay) {
        try { await revokeAndAudit(req, session, 'staff.refresh.reuse', 'token_reuse'); }
        catch (_auditError) {
          clearCookie(res, 'staff_token', accessCookie); clearCookie(res, 'staff_refresh', refreshCookie);
          return fail(res, 'Session was revoked but its audit record could not be saved', 503, 'AUDIT_UNAVAILABLE');
        }
        clearCookie(res, 'staff_token', accessCookie); clearCookie(res, 'staff_refresh', refreshCookie);
        return fail(res, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      }
      if (session.revokedAt || session.expiresAt <= new Date()) return fail(res, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      const staff = await Staff.findById(session.subject).select('name email role isSuperAdmin status tokenVersion').lean();
      const role = staff?.role ? await Role.findOne({ _id: staff.role, status: 'active', archivedAt: null }).select('permissions').lean() : null;
      if (!staff || staff.status !== 'active' || staff.tokenVersion !== session.tokenVersion || (!staff.isSuperAdmin && !role)) {
        try { await revokeAndAudit(req, session, 'staff.session.revoked', 'staff_or_role_inactive'); }
        catch (_auditError) { return fail(res, 'Session was revoked but its audit record could not be saved', 503, 'AUDIT_UNAVAILABLE'); }
        return fail(res, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      }
      const replacement = crypto.randomBytes(48).toString('base64url');
      const transaction = await mongoose.startSession();
      let rotated;
      try {
        await transaction.withTransaction(async () => {
          rotated = await Session.findOneAndUpdate({ _id: session._id, refreshTokenHash: req.refreshHash, revokedAt: null, expiresAt: { $gt: new Date() } },
            { $set: { previousRefreshTokenHash: req.refreshHash, refreshTokenHash: tokenHash(replacement) }, $addToSet: { usedRefreshTokenHashes: req.refreshHash } },
            { returnDocument: 'after', session: transaction });
          if (rotated) await audit('staff.refresh.rotated', req, staff, { outcome: 'success' }, transaction);
        });
      } catch (_auditError) {
        return fail(res, 'Session refresh could not be safely recorded', 503, 'AUDIT_UNAVAILABLE');
      } finally { await transaction.endSession(); }
      if (!rotated) {
        const latest = await Session.findById(session._id).select('refreshTokenHash usedRefreshTokenHashes revokedAt').lean();
        if (latest && latest.refreshTokenHash !== req.refreshHash && latest.usedRefreshTokenHashes?.includes(req.refreshHash)) {
          try { await revokeAndAudit(req, session, 'staff.refresh.reuse', 'concurrent_replay'); }
          catch (_auditError) { return fail(res, 'Session was revoked but its audit record could not be saved', 503, 'AUDIT_UNAVAILABLE'); }
        }
        return fail(res, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      }
      const access = jwt.sign({ sub: String(staff._id), sid: String(session._id), ver: staff.tokenVersion, type: 'staff' }, env.JWT_STAFF_SECRET,
        { algorithm: 'HS256', expiresIn: '10m', issuer: 'blumaq-admin', audience: 'blumaq-admin' });
      res.cookie('staff_token', access, accessCookie);
      res.cookie('staff_refresh', replacement, refreshCookie);
      return success(res, { refreshed: true });
    } catch (err) { next(err); }
  });

  router.post('/logout', resolveRefresh, csrf.session, async (req, res, next) => {
    try {
      await Session.updateOne({ _id: req.authSession._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
      clearCookie(res, 'staff_token', accessCookie); clearCookie(res, 'staff_refresh', refreshCookie);
      clearCookie(res, 'csrf_token', csrfTokenCookie); clearCookie(res, 'csrf_context', csrfContextCookie);
      try { await audit('staff.logout', req, { sub: req.authSession.subject, _id: req.authSession.subject }, { outcome: 'success' }); }
      catch (_auditError) { return fail(res, 'Session was revoked but its audit record could not be saved', 503, 'AUDIT_UNAVAILABLE'); }
      return success(res, { loggedOut: true });
    } catch (err) { next(err); }
  });

  router.post('/change-password', passwordChangeAuth, csrf.session, async (req, res, next) => {
    try {
      const input = z.object({
        currentPassword: z.string().min(1).max(200),
        newPassword: z.string().min(12).max(72).refine((value) => Buffer.byteLength(value, 'utf8') <= 72),
      }).strict().parse(req.body);
      const staff = await Staff.findById(req.staff.sub).select('+passwordHash __v mustChangePassword');
      if (!staff || !await bcrypt.compare(input.currentPassword, staff.passwordHash)) return fail(res, 'Current password is incorrect', 400, 'INVALID_CURRENT_PASSWORD');
      const passwordHash = await bcrypt.hash(input.newPassword, 12);
      const updated = await withAuditedMutation(req, { action: 'staff.password.change', entity: 'staff', diff: { passwordChanged: true, forcedChangeCompleted: Boolean(staff.mustChangePassword), otherSessionsRevoked: true } }, async (session) => {
        const result = await Staff.findOneAndUpdate(
          { _id: staff._id, __v: staff.__v },
          { $set: { passwordHash, mustChangePassword: false, passwordChangedAt: new Date() }, $inc: { __v: 1 } },
          { returnDocument: 'after', session },
        );
        if (result) await Session.updateMany({ _id: { $ne: req.authSession._id }, subjectType: 'staff', subject: staff._id, revokedAt: null }, { $set: { revokedAt: new Date() } }, { session });
        return result;
      });
      if (!updated) return fail(res, 'Account changed; sign in again and retry', 409, 'VERSION_CONFLICT');
      return success(res, { passwordChanged: true, mustChangePassword: false });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'New password must contain 12 to 72 characters and be at most 72 UTF-8 bytes', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.get('/me', passwordChangeAuth, async (req, res) => {
    if (env.LOCAL_ADMIN_AUTH_BYPASS === 'true') return success(res, {
      id: req.staffRecord._id, name: req.staffRecord.name, email: '', phone: null,
      image: null, isSuperAdmin: true, __v: 0, mustChangePassword: false, role: null, permissions: [],
    });
    return success(res, {
    id: req.staffRecord._id, name: req.staffRecord.name, email: req.staffRecord.email, phone: req.staffRecord.phone,
    image: req.staffRecord.image, isSuperAdmin: req.staff.isSuperAdmin,
    __v: req.staffRecord.__v,
    mustChangePassword: Boolean(req.staffRecord.mustChangePassword),
    role: req.staffRole ? { name: req.staffRole.name } : null,
    permissions: req.staff.isSuperAdmin ? [] : effectivePermissions(req.staffRole),
    });
  });

  router.put('/profile', passwordChangeAuth, csrf.session, async (req, res, next) => {
    try {
      const input = profileSchema.parse(req.body);
      const updated = await withAuditedMutation(req, {
        action: 'staff.profile.update', entity: 'staff', diff: { fields: ['name', ...(input.phone === undefined ? [] : ['phone'])] },
      }, async (session) => {
        const staff = await Staff.findOne({ _id: req.staff.sub, __v: input.__v }).session(session);
        if (!staff) return null;
        staff.name = input.name;
        if (input.phone !== undefined) staff.phone = input.phone || undefined;
        staff.__v += 1;
        await staff.save({ session, validateModifiedOnly: true });
        return staff;
      });
      if (!updated) return fail(res, 'Profile changed; reload before saving', 409, 'VERSION_CONFLICT');
      return success(res, {
        id: updated._id, name: updated.name, email: updated.email, phone: updated.phone,
        isSuperAdmin: updated.isSuperAdmin, mustChangePassword: Boolean(updated.mustChangePassword), __v: updated.__v,
      });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid staff profile details', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  return router;
}

module.exports = { createRouter };
