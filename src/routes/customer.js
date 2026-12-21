const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const User = require('../models/User');
const Session = require('../models/Session');
const Cart = require('../models/Cart');
const Wishlist = require('../models/Wishlist');
const GuestWishlist = require('../models/GuestWishlist');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { repairLegacyPaymentProviderIndex } = require('../services/payment-index.service');
const { AppError } = require('../utils/AppError');
const Product = require('../models/Product');
const { success, created, fail, paginated } = require('../utils/response');
const { buildPriceChartQuote } = require('../services/product-pricing.service');
const { evaluateCoupon, redeemCoupon, releaseCoupon, listLiveCoupons, normalizeCode } = require('../services/coupon.service');
const { configured: passwordResetEmailConfigured, sendCustomerPasswordReset } = require('../services/customer-password-reset.service');

const publicProduct = { status: 'published', isActive: true, archivedAt: null, verification: 'verified', priceVerification: 'verified', pricePaise: { $gt: 0 } };
const addressSchema = z.object({ label: z.string().trim().max(40).optional(), name: z.string().trim().min(1).max(120), phone: z.string().trim().min(7).max(30), line1: z.string().trim().min(1).max(200), line2: z.string().trim().max(200).optional(), city: z.string().trim().min(1).max(100), state: z.string().trim().min(1).max(100), pincode: z.string().trim().min(3).max(20), country: z.string().trim().min(1).max(80).default('India'), isDefault: z.boolean().optional() }).strict();
const cartItemSchema = z.object({ product: z.string().regex(/^[a-f\d]{24}$/i), purity: z.string().max(30).optional(), colour: z.string().max(30).optional(), diamondQuality: z.string().max(30).optional(), size: z.string().max(30).optional(), qty: z.number().int().min(1).max(5) }).strict();
const orderListQuery = z.object({ page: z.coerce.number().int().min(1).max(100_000).default(1), limit: z.coerce.number().int().min(1).max(50).default(10) }).strict();
const keyOf = (item) => [item.product, item.purity || '', item.colour || '', item.diamondQuality || '', item.size || ''].join('|');
const customerPhone = z.string().trim().regex(/^[6-9]\d{9}$/);
const customerPan = z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/);

const karatOf = (value) => {
  const match = String(value || '').match(/(?:^|\D)(14|18|22|24)\s*(?:k|kt)?(?:\D|$)/i);
  return match ? Number(match[1]) : null;
};
const colourOf = (value) => ({ yellow: 'yellow', gold: 'yellow', rose: 'rose', 'rose gold': 'rose', white: 'white', 'white gold': 'white' }[String(value || '').trim().toLowerCase()] || String(value || '').trim().toLowerCase());
const sameText = (left, right) => String(left || '').trim().toLowerCase() === String(right || '').trim().toLowerCase();

function cartOptionError(item, product) {
  if (item.purity) {
    const configured = product.purityOptions || [];
    if (configured.length) {
      const karat = karatOf(item.purity);
      if (!karat || !configured.some((option) => option.enabled !== false && option.karat === karat)) return 'Cart contains an unsupported purity';
    // No purity list in Admin: like the product page and GET /products/:code/price-chart, allow 18 KT and 22 KT.
    } else if (![18, 22].includes(karatOf(item.purity))) return 'Cart contains an unsupported purity';

  }
  if (item.colour) {
    const configured = (product.metalColourOptions?.length ? product.metalColourOptions : product.metalColour ? [product.metalColour] : []).map(colourOf);
    if (configured.length && !configured.includes(colourOf(item.colour))) return 'Cart contains an unsupported metal colour';
  }
  if (item.diamondQuality && product.diamondQualityOptions?.length && !product.diamondQualityOptions.some((quality) => sameText(quality, item.diamondQuality))) return 'Cart contains an unsupported diamond quality';
  const sizes = [...(product.sizeOptions || []), ...(product.category?.sizeOptions || [])];
  if (item.size && sizes.length && !sizes.some((size) => sameText(size, item.size))) return 'Cart contains an unsupported size';
  return null;
}

function createRouter(env) {
  const router = express.Router();
  const isProduction = env.NODE_ENV === 'production';
  const sameSite = isProduction ? 'none' : 'strict';
  // Partitioned (CHIPS): the API is on another domain, so browsers that block third-party cookies keep this one.
  const customerCookie = { httpOnly: true, secure: isProduction, sameSite, partitioned: isProduction, path: '/api/customer', maxAge: 24 * 60 * 60 * 1000 };
  const clearCookie = (res) => res.clearCookie('customer_token', { path: customerCookie.path, httpOnly: true, secure: customerCookie.secure, sameSite: customerCookie.sameSite, partitioned: customerCookie.partitioned });
  const tokenHash = (token) => crypto.createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(token).digest('hex');
  const panHash = (pan) => crypto.createHmac('sha256', env.CREDENTIAL_ENCRYPTION_KEY).update(pan).digest('hex');
  const loginLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(env.AUTH_LOGIN_LIMIT) || 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: { code: 'AUTH_RATE_LIMIT', message: 'Too many sign-in attempts from this network. Please wait a few minutes and try again.' } },
  });
  const registerLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(env.CUSTOMER_REGISTER_LIMIT) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: { code: 'REGISTRATION_RATE_LIMIT', message: 'Too many account creation attempts from this network. Please wait a few minutes and try again.' } },
  });
  const passwordResetLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: { code: 'RESET_RATE_LIMIT', message: 'Too many reset requests. Please wait a few minutes and try again.' } },
  });
  // The customer site is served on both the bare domain and www, so accept either form of USER_SITE_URL.
  const siteOrigins = new Set([env.USER_SITE_URL]);
  try {
    const site = new URL(env.USER_SITE_URL);
    const twin = site.hostname.startsWith('www.') ? site.hostname.slice(4) : `www.${site.hostname}`;
    if (site.hostname !== 'localhost' && !/^[\d.]+$/.test(site.hostname)) siteOrigins.add(`${site.protocol}//${twin}${site.port ? `:${site.port}` : ''}`);
  } catch { /* USER_SITE_URL is validated at startup */ }
  router.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = req.get('origin');
      if (origin && !siteOrigins.has(origin)) return fail(res, 'Request origin is not allowed', 403, 'ORIGIN_DENIED');
      if (!isProduction && req.get('sec-fetch-site') === 'cross-site') return fail(res, 'Request origin is not allowed', 403, 'ORIGIN_DENIED');
    }
    next();
  });

  async function resolveLiveCustomerOwner(req) {
    const token = req.cookies?.customer_token;
    if (!token) return null;
    try {
      const payload = jwt.verify(token, env.JWT_CUSTOMER_SECRET, { algorithms: ['HS256'], issuer: 'blumaq-store', audience: 'blumaq-customer' });
      if (payload.type !== 'user' || !payload.sid || !mongoose.isValidObjectId(payload.sub)) return null;
      const [user, session] = await Promise.all([
        User.findOne({ _id: payload.sub, status: 'active', tokenVersion: payload.ver }).select('_id').lean(),
        Session.findOne({ _id: payload.sid, subjectType: 'user', subject: payload.sub, tokenVersion: payload.ver, revokedAt: null, expiresAt: { $gt: new Date() } }).select('_id').lean(),
      ]);
      return user && session ? { user: user._id } : null;
    } catch (_error) { return null; }
  }

  async function customerAuth(req, res, next) {
    const token = req.cookies?.customer_token;
    if (!token) return fail(res, 'Authentication required', 401, 'UNAUTHORIZED');
    try {
      const payload = jwt.verify(token, env.JWT_CUSTOMER_SECRET, { algorithms: ['HS256'], issuer: 'blumaq-store', audience: 'blumaq-customer' });
      if (payload.type !== 'user' || !mongoose.isValidObjectId(payload.sub) || !payload.sid) throw new Error('Invalid token');
      const [user, session] = await Promise.all([
        User.findById(payload.sub).select('name email phone addresses status tokenVersion').lean(),
        Session.findOne({ _id: payload.sid, subjectType: 'user', subject: payload.sub, revokedAt: null, expiresAt: { $gt: new Date() } }).lean(),
      ]);
      if (!user || user.status !== 'active' || !session || user.tokenVersion !== payload.ver || session.tokenVersion !== payload.ver) throw new Error('Inactive session');
      req.customer = user; req.customerSession = session; next();
    } catch (_error) { return fail(res, 'Invalid or expired session', 401, 'UNAUTHORIZED'); }
  }

  router.post('/register', registerLimit, async (req, res, next) => {
    try {
      const input = z.object({ name: z.string().trim().min(1).max(120), email: z.string().email().max(200).transform((v) => v.toLowerCase()), phone: customerPhone, pan: customerPan, password: z.string().min(8).max(200) }).strict().parse(req.body);
      const user = await User.create({ name: input.name, email: input.email, phone: input.phone, panHash: panHash(input.pan), passwordHash: await bcrypt.hash(input.password, 12), status: 'active' });
      return created(res, { id: user._id, name: user.name, email: user.email });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid registration details', 400, 'VALIDATION_ERROR');
      if (error.code === 11000) return fail(res, 'An account already exists with this email, mobile or PAN. Please sign in.', 409, 'ACCOUNT_EXISTS');
      next(error);
    }
  });

  router.post('/forgot-password', async (req, res, next) => {
    try {
      const input = z.object({ email: z.string().trim().email().max(200).transform((value) => value.toLowerCase()) }).strict().parse(req.body);
      if (!passwordResetEmailConfigured(env)) return fail(res, 'Password reset email is not configured. Please contact the store.', 503, 'RESET_EMAIL_UNAVAILABLE');
      const user = await User.findOne({ email: input.email, status: 'active' }).select('_id name email');
      if (user) {
        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        const codeHash = crypto.createHash('sha256').update(`${input.email}:${code}`).digest('hex');
        user.passwordResetCodeHash = codeHash;
        user.passwordResetExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
        await user.save({ validateModifiedOnly: true });
        try { await sendCustomerPasswordReset(env, { email: user.email, name: user.name, code }); }
        catch (error) {
          await User.updateOne({ _id: user._id, passwordResetCodeHash: codeHash }, { $unset: { passwordResetCodeHash: 1, passwordResetExpiresAt: 1 } });
          console.error('Customer password reset email failed:', error.message);
          return fail(res, 'We could not send the reset email. Please try again later or contact the store.', 503, 'RESET_EMAIL_FAILED');
        }
      }
      return success(res, { message: 'If an account exists for this email, a password reset code has been sent.' });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Enter a valid email address', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.post('/verify-reset-code', passwordResetLimit, async (req, res, next) => {
    try {
      const input = z.object({ email: z.string().trim().email().max(200).transform((value) => value.toLowerCase()), code: z.string().regex(/^\d{6}$/) }).strict().parse(req.body);
      const codeHash = crypto.createHash('sha256').update(`${input.email}:${input.code}`).digest('hex');
      const user = await User.findOne({ email: input.email, passwordResetCodeHash: codeHash, passwordResetExpiresAt: { $gt: new Date() }, status: 'active' }).select('_id');
      if (!user) return fail(res, 'This code is incorrect or has expired. Request a new code and try again.', 400, 'RESET_CODE_INVALID');
      return success(res, { verified: true });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Enter the six-digit code sent to your email.', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.post('/reset-password', passwordResetLimit, async (req, res, next) => {
    try {
      const input = z.object({ email: z.string().trim().email().max(200).transform((value) => value.toLowerCase()), code: z.string().regex(/^\d{6}$/), newPassword: z.string().min(8).max(200) }).strict().parse(req.body);
      const codeHash = crypto.createHash('sha256').update(`${input.email}:${input.code}`).digest('hex');
      const passwordHash = await bcrypt.hash(input.newPassword, 12);
      const user = await User.findOneAndUpdate(
        { email: input.email, passwordResetCodeHash: codeHash, passwordResetExpiresAt: { $gt: new Date() }, status: 'active' },
        { $set: { passwordHash }, $unset: { passwordResetCodeHash: 1, passwordResetExpiresAt: 1 }, $inc: { tokenVersion: 1 } },
        { returnDocument: 'after', projection: { _id: 1 } },
      );
      if (!user) return fail(res, 'This code is invalid or has expired. Request a new code.', 400, 'RESET_CODE_INVALID');
      await Session.updateMany({ subjectType: 'user', subject: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
      clearCookie(res);
      return success(res, { message: 'Password updated. Please sign in with your new password.' });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Enter the six-digit code and a password with at least 8 characters.', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.post('/login', loginLimit, async (req, res, next) => {
    try {
      // Customers sign in with email and password only; phone and PAN are collected at sign-up.
      const input = z.object({ email: z.string().trim().email().max(200), password: z.string().min(1).max(200) }).strip().parse(req.body);
      const email = input.email.toLowerCase();
      const user = await User.findOne({ email }).select('+passwordHash name email phone status tokenVersion');
      const hash = user?.passwordHash || '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
      const matches = await bcrypt.compare(input.password, hash);
      if (!matches || !user || user.status !== 'active' || !user.passwordHash) return fail(res, 'Invalid credentials', 401, 'INVALID_CREDENTIALS');
      const raw = crypto.randomBytes(48).toString('base64url');
      const session = await Session.create({ subjectType: 'user', subject: user._id, refreshTokenHash: tokenHash(raw), tokenVersion: user.tokenVersion, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), userAgent: String(req.get('user-agent') || '').slice(0, 300) });
      const token = jwt.sign({ sub: String(user._id), sid: String(session._id), ver: user.tokenVersion, type: 'user' }, env.JWT_CUSTOMER_SECRET, { algorithm: 'HS256', expiresIn: '24h', issuer: 'blumaq-store', audience: 'blumaq-customer' });
      res.cookie('customer_token', token, customerCookie);
      return success(res, { id: user._id, name: user.name, email: user.email, phone: user.phone });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Enter your email and password', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  router.post('/logout', customerAuth, async (req, res, next) => {
    try { await Session.updateOne({ _id: req.customerSession._id }, { $set: { revokedAt: new Date() } }); clearCookie(res); return success(res, { loggedOut: true }); }
    catch (error) { next(error); }
  });
  router.get('/me', customerAuth, (req, res) => success(res, req.customer));
  router.put('/profile', customerAuth, async (req, res, next) => {
    try {
      const input = z.object({ name: z.string().trim().min(1).max(120), phone: customerPhone }).strict().parse(req.body);
      const user = await User.findByIdAndUpdate(req.customer._id, { $set: input }, { returnDocument: 'after', runValidators: true }).select('name email phone addresses').lean();
      return success(res, user);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid profile details', 400, 'VALIDATION_ERROR'); if (error.code === 11000) return fail(res, 'Phone number is already in use', 409, 'ACCOUNT_EXISTS'); next(error); }
  });

  router.post('/change-password', customerAuth, async (req, res, next) => {
    try {
      const input = z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(8).max(200) }).strict().parse(req.body);
      if (input.currentPassword === input.newPassword) return fail(res, 'New password must differ from the current password', 400, 'SAME_PASSWORD');
      const user = await User.findById(req.customer._id).select('+passwordHash tokenVersion');
      if (!user || !user.passwordHash) return fail(res, 'Account not found', 404, 'NOT_FOUND');
      const matches = await bcrypt.compare(input.currentPassword, user.passwordHash);
      if (!matches) return fail(res, 'Current password is incorrect', 401, 'INVALID_CREDENTIALS');
      user.passwordHash = await bcrypt.hash(input.newPassword, 12);
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      await user.save({ validateModifiedOnly: true });
      await Session.updateMany({ subjectType: 'user', subject: user._id, revokedAt: null, _id: { $ne: req.customerSession._id } }, { $set: { revokedAt: new Date() } });
      return success(res, { changed: true });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid password change input', 400, 'VALIDATION_ERROR'); next(error); }
  });

  router.post('/addresses', customerAuth, async (req, res, next) => {
    try {
      const address = addressSchema.parse(req.body);
      const user = await User.findById(req.customer._id);
      if (user.addresses.length >= 10) return fail(res, 'Maximum 10 addresses allowed', 400, 'ADDRESS_LIMIT');
      if (address.isDefault || !user.addresses.length) user.addresses.forEach((item) => { item.isDefault = false; });
      user.addresses.push({ ...address, isDefault: address.isDefault ?? !user.addresses.length });
      await user.save(); return created(res, user.addresses.at(-1));
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid address', 400, 'VALIDATION_ERROR'); next(error); }
  });
  router.put('/addresses/:id', customerAuth, async (req, res, next) => {
    try {
      const address = addressSchema.parse(req.body); const user = await User.findById(req.customer._id);
      const target = user.addresses.id(req.params.id); if (!target) return fail(res, 'Address not found', 404, 'NOT_FOUND');
      if (address.isDefault) user.addresses.forEach((item) => { item.isDefault = false; });
      target.set({ ...address, isDefault: address.isDefault ?? target.isDefault }); await user.save(); return success(res, target);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid address', 400, 'VALIDATION_ERROR'); next(error); }
  });
  router.delete('/addresses/:id', customerAuth, async (req, res, next) => {
    try {
      const user = await User.findById(req.customer._id); const target = user.addresses.id(req.params.id);
      if (!target) return fail(res, 'Address not found', 404, 'NOT_FOUND'); const wasDefault = target.isDefault; target.deleteOne();
      if (wasDefault && user.addresses.length) user.addresses[0].isDefault = true; await user.save(); return success(res, { deleted: true });
    } catch (error) { next(error); }
  });

  router.get('/wishlist', customerAuth, async (req, res, next) => {
    try { const list = await Wishlist.findOne({ user: req.customer._id }).populate({ path: 'items.product', match: publicProduct, select: 'sku slug name pricePaise thumbnail images status isActive' }).lean(); return success(res, (list?.items || []).filter((item) => item.product)); }
    catch (error) { next(error); }
  });
  // Visitors who are not signed in: store their wishlist under a random browser ID so the admin
  // "Product In Wishlist" report counts it. An empty list removes the record (e.g. after sign-in).
  const guestWishlistLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: Number(env.GUEST_WISHLIST_LIMIT) || 120, standardHeaders: true, legacyHeaders: false });
  router.put('/wishlist/guest', guestWishlistLimit, async (req, res, next) => {
    try {
      const input = z.object({
        guestId: z.string().regex(/^[A-Za-z0-9-]{20,80}$/),
        products: z.array(z.string().regex(/^[a-f\d]{24}$/i)).max(200),
      }).strict().parse(req.body);
      const unique = [...new Set(input.products)];
      if (!unique.length) { await GuestWishlist.deleteOne({ guestId: input.guestId }); return success(res, { saved: 0 }); }
      const available = await Product.find({ _id: { $in: unique }, ...publicProduct }).select('_id').lean();
      const availableIds = new Set(available.map((product) => String(product._id)));
      const current = await GuestWishlist.findOne({ guestId: input.guestId }).select('items').lean();
      const addedAt = new Map((current?.items || []).map((item) => [String(item.product), item.addedAt]));
      const items = unique.filter((id) => availableIds.has(id)).map((product) => ({ product, addedAt: addedAt.get(product) || new Date() }));
      await GuestWishlist.updateOne({ guestId: input.guestId }, { $set: { items, expiresAt: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000) } }, { upsert: true, runValidators: true });
      return success(res, { saved: items.length });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid wishlist', 400, 'VALIDATION_ERROR'); next(error); }
  });
  router.put('/wishlist', customerAuth, async (req, res, next) => {
    try {
      const ids = z.array(z.string().regex(/^[a-f\d]{24}$/i)).max(200).parse(req.body?.products);
      const unique = [...new Set(ids)]; const count = await Product.countDocuments({ _id: { $in: unique }, ...publicProduct });
      if (count !== unique.length) return fail(res, 'Wishlist contains an unavailable product', 400, 'INVALID_PRODUCT');
      const list = await Wishlist.findOneAndUpdate({ user: req.customer._id }, { $set: { items: unique.map((product) => ({ product })) } }, { upsert: true, returnDocument: 'after', runValidators: true }).populate('items.product', 'sku slug name pricePaise thumbnail images');
      return success(res, list.items);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid wishlist', 400, 'VALIDATION_ERROR'); next(error); }
  });

  router.get('/cart', async (req, res, next) => {
    try {
      let owner = await resolveLiveCustomerOwner(req);
      if (!owner) {
        let guestId = req.cookies?.cart_guest;
        if (!guestId || !/^[a-f\d]{64}$/i.test(guestId)) { guestId = crypto.randomBytes(32).toString('hex'); res.cookie('cart_guest', guestId, { httpOnly: true, secure: isProduction, sameSite, path: '/api', maxAge: 30 * 24 * 60 * 60 * 1000 }); }
        owner = { guestId };
      }
      const cart = await Cart.findOne(owner).populate({ path: 'items.product', match: publicProduct, select: 'sku slug name pricePaise compareAtPaise thumbnail images' }).lean();
      return success(res, { ...(cart || { items: [] }), items: (cart?.items || []).filter((item) => item.product) });
    } catch (error) { next(error); }
  });
  router.put('/cart', async (req, res, next) => {
    try {
      const items = z.array(cartItemSchema).max(50).parse(req.body?.items);
      let owner = await resolveLiveCustomerOwner(req);
      if (!owner) { const guestId = req.cookies?.cart_guest; if (!guestId || !/^[a-f\d]{64}$/i.test(guestId)) return fail(res, 'Load the cart before saving changes', 400, 'CART_SESSION_REQUIRED'); owner = { guestId }; }
      const unique = new Map(); for (const item of items) { const key = keyOf(item); const prior = unique.get(key); unique.set(key, { ...item, qty: Math.min(5, (prior?.qty || 0) + item.qty) }); }
      const values = [...unique.values()]; const ids = [...new Set(values.map((item) => item.product))];
      const products = await Product.find({ _id: { $in: ids }, ...publicProduct })
        .select('_id goldKarat metalColour purityOptions diamondQualityOptions metalColourOptions sizeOptions category')
        .populate('category', 'sizeOptions').lean();
      if (products.length !== ids.length) return fail(res, 'Cart contains an unavailable product', 400, 'INVALID_PRODUCT');
      const productsById = new Map(products.map((product) => [String(product._id), product]));
      const optionError = values.map((item) => cartOptionError(item, productsById.get(item.product))).find(Boolean);
      if (optionError) return fail(res, optionError, 400, 'INVALID_PRODUCT_OPTION');
      const saved = await Cart.findOneAndUpdate(owner, { $set: { items: values, expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) } }, { upsert: true, returnDocument: 'after', runValidators: true }).populate({ path: 'items.product', select: 'sku slug name pricePaise compareAtPaise thumbnail images' });
      return success(res, saved);
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid cart', 400, 'VALIDATION_ERROR'); next(error); }
  });
  // Server-side cart total. Prices each line for its chosen karat with the same quote as the product page
  // (GST included); client prices are never used. Stateless, so it needs no login or cart cookie.
  const QUOTE_FIELDS = 'goldWeightG grossWeightG netWeightG goldPricePaise diamondWeightCt diamondPricePaise diamondRatePerCt wastagePercent makingChargePerG taxPercent discount compareAtPaise vaChargesPaise huidChargesPaise certificationChargesPaise subtotalPaise discountPaise taxPaise pricePaise priceChart clarity color goldKarat purityOptions pricingMode metalColour metalColourOptions diamondQualityOptions sizeOptions category';
  // Prices each line on the server. Returns { lines } or { error: [message, status, code] }.
  async function priceCartItems(items) {
    const ids = [...new Set(items.map((item) => item.product))];
    const products = await Product.find({ _id: { $in: ids }, ...publicProduct }).select(`${QUOTE_FIELDS} sku name thumbnail images`).populate('category', 'sizeOptions').lean();
    const byId = new Map(products.map((product) => [String(product._id), product]));
    const lines = [];
    for (const item of items) {
      const product = byId.get(item.product);
      if (!product) return { error: ['Cart contains an unavailable product', 400, 'INVALID_PRODUCT'] };
      const optionError = cartOptionError(item, product);
      if (optionError) return { error: [optionError, 400, 'INVALID_PRODUCT_OPTION'] };
      const chosen = karatOf(item.purity);
      const karat = [18, 22].includes(chosen) ? chosen : (product.goldKarat || 18);
      let unitPricePaise;
      try { unitPricePaise = (await buildPriceChartQuote(product, karat)).grandTotalPaise; }
      catch { unitPricePaise = null; }
      // Without a live chart, the verified stored price is only valid for the product's own karat.
      if (!(unitPricePaise > 0)) unitPricePaise = !chosen || chosen === product.goldKarat ? product.pricePaise : null;
      if (!(unitPricePaise > 0)) return { error: [`A price is not available for ${karat} KT on this product yet`, 409, 'PRICE_UNAVAILABLE'] };
      lines.push({ product, item, unitPricePaise, lineTotalPaise: unitPricePaise * item.qty });
    }
    return { lines };
  }

  // Offers customers can apply in the cart (active, in date, not used up).
  router.get('/coupons', async (_req, res, next) => {
    try { return success(res, await listLiveCoupons()); } catch (error) { next(error); }
  });

  router.post('/cart/quote', async (req, res, next) => {
    try {
      const { items, couponCode } = z.object({
        items: z.array(cartItemSchema).min(1).max(50),
        couponCode: z.string().trim().max(64).optional(),
      }).strip().parse(req.body || {});
      const priced = await priceCartItems(items);
      if (priced.error) return fail(res, ...priced.error);
      const lines = priced.lines.map(({ item, unitPricePaise, lineTotalPaise }) => ({ product: item.product, purity: item.purity || null, qty: item.qty, unitPricePaise, lineTotalPaise }));
      const subtotalPaise = lines.reduce((sum, line) => sum + line.lineTotalPaise, 0);
      let discountPaise = 0; let coupon = null; let couponError = null;
      if (couponCode) {
        const applied = await evaluateCoupon(couponCode, priced.lines);
        if (applied.error) couponError = applied.error;
        else { discountPaise = applied.discountPaise; coupon = { code: applied.coupon.code, title: applied.coupon.title || '' }; }
      }
      return success(res, { currency: 'INR', items: lines, subtotalPaise, discountPaise, coupon, couponError, deliveryPaise: 0, taxIncluded: true, totalPaise: subtotalPaise - discountPaise });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid cart', 400, 'VALIDATION_ERROR'); next(error); }
  });

  // Checkout without online payment: the cart becomes a pending order (Admin > Orders) and the team
  // contacts the customer to confirm. Works for guests and signed-in customers; prices come from the server.
  const orderEnquiryLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: Number(env.ORDER_ENQUIRY_LIMIT) || 10, standardHeaders: true, legacyHeaders: false });
  const orderEnquirySchema = z.object({
    items: z.array(cartItemSchema).min(1).max(50),
    contact: z.object({
      name: z.string().trim().min(1).max(120),
      phone: customerPhone,
      email: z.string().trim().email().max(200).transform((value) => value.toLowerCase()),
    }).strict(),
    storePickup: z.boolean().default(false),
    address: z.object({
      line1: z.string().trim().max(200).optional(),
      city: z.string().trim().max(100).optional(),
      pincode: z.string().trim().regex(/^\d{6}$/).optional(),
    }).strict().optional(),
    giftMessage: z.object({ to: z.string().trim().max(120).optional(), message: z.string().trim().max(500).optional(), from: z.string().trim().max(120).optional() }).strict().optional(),
    couponCode: z.string().trim().max(64).optional(),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9-]{16,80}$/),
  }).strict().refine((input) => input.storePickup || (input.address?.line1 && input.address?.city && input.address?.pincode), { message: 'Delivery address is required' });
  const newOrderNo = () => {
    const now = new Date(Date.now() + 5.5 * 60 * 60 * 1000); // IST date in the order number
    return `BD${now.toISOString().slice(2, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  };

  router.post('/order-enquiry', orderEnquiryLimit, async (req, res, next) => {
    try {
      const input = orderEnquirySchema.parse(req.body);
      const existing = await Order.findOne({ idempotencyKey: input.idempotencyKey }).select('orderNo').lean();
      if (existing) return success(res, { orderNo: existing.orderNo });
      const priced = await priceCartItems(input.items);
      if (priced.error) return fail(res, ...priced.error);
      const owner = await resolveLiveCustomerOwner(req);
      const items = priced.lines.map(({ product, item, unitPricePaise, lineTotalPaise }) => ({
        product: product._id, sku: product.sku, name: product.name, image: product.thumbnail || product.images?.[0]?.asset || undefined,
        purity: item.purity, colour: item.colour, diamondQuality: item.diamondQuality, size: item.size,
        qty: item.qty, unitPricePaise, lineTotalPaise,
      }));
      const subtotal = items.reduce((sum, line) => sum + line.lineTotalPaise, 0);
      const { contact } = input;
      let applied = null;
      if (input.couponCode && normalizeCode(input.couponCode)) {
        applied = await evaluateCoupon(input.couponCode, priced.lines, { phone: contact.phone });
        if (applied.error) return fail(res, applied.error, 400, 'COUPON_INVALID');
        if (!(await redeemCoupon(applied.coupon))) return fail(res, 'This coupon has been fully redeemed', 409, 'COUPON_INVALID');
      }
      const discount = applied?.discountPaise || 0;
      const gift = input.giftMessage?.to || input.giftMessage?.message ? input.giftMessage : undefined;
      let order;
      for (let attempt = 0; attempt < 3 && !order; attempt += 1) {
        try {
          order = await Order.create({
            orderNo: newOrderNo(),
            user: owner?.user,
            customerSnapshot: { name: contact.name, email: contact.email, phone: contact.phone },
            storePickup: input.storePickup,
            shippingAddress: input.storePickup
              ? { name: contact.name, phone: contact.phone, line1: 'Store pickup', country: 'India' }
              : { name: contact.name, phone: contact.phone, line1: input.address.line1, city: input.address.city, pincode: input.address.pincode, country: 'India' },
            items,
            giftMessage: gift,
            ...(applied ? { coupon: { code: applied.coupon.code, discountPaise: discount } } : {}),
            totals: { subtotal, discount, tax: 0, shipping: 0, grandTotal: subtotal - discount },
            paymentMethod: 'enquiry',
            status: 'pending',
            statusHistory: [{ status: 'pending', note: 'Order enquiry placed on the website; payment not collected.' }],
            idempotencyKey: input.idempotencyKey,
          });
        } catch (error) {
          if (error.code !== 11000) { if (applied) await releaseCoupon(applied.coupon); throw error; }
          if (error.keyPattern?.idempotencyKey) {
            if (applied) await releaseCoupon(applied.coupon);
            const placed = await Order.findOne({ idempotencyKey: input.idempotencyKey }).select('orderNo').lean();
            return success(res, { orderNo: placed.orderNo });
          }
        }
      }
      if (!order) { if (applied) await releaseCoupon(applied.coupon); throw new Error('Could not allocate an order number'); }
      if (owner) await Cart.updateOne({ user: owner.user }, { $set: { items: [] } });
      else if (/^[a-f\d]{64}$/i.test(req.cookies?.cart_guest || '')) await Cart.updateOne({ guestId: req.cookies.cart_guest }, { $set: { items: [] } });
      return created(res, { orderNo: order.orderNo, discountPaise: discount, totalPaise: subtotal - discount });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Please check your contact and delivery details', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });

  const razorpayConfigured = Boolean(env.RAZORPAY_KEY && env.RAZORPAY_SECRET);
  router.post('/payment/razorpay/order', async (req, res, next) => {
    try {
      if (!razorpayConfigured) return fail(res, 'Online payment is not configured. Please contact the store.', 503, 'PAYMENT_UNAVAILABLE');
      await repairLegacyPaymentProviderIndex();
      const { idempotencyKey } = z.object({ idempotencyKey: z.string().regex(/^[A-Za-z0-9-]{16,80}$/) }).strict().parse(req.body);
      const order = await Order.findOne({ idempotencyKey }).select('_id orderNo totals.grandTotal paymentStatus paymentMethod').lean();
      if (!order) return fail(res, 'Order not found. Please place the order again.', 404, 'ORDER_NOT_FOUND');
      if (order.paymentStatus === 'paid') return fail(res, 'This order has already been paid.', 409, 'ALREADY_PAID');
      const existingPayment = await Payment.findOne({ order: order._id, status: 'pending' }).sort({ createdAt: -1 }).lean();
      if (existingPayment?.providerOrderId) return success(res, { key: env.RAZORPAY_KEY, razorpayOrderId: existingPayment.providerOrderId, amountPaise: existingPayment.amountPaise, orderNo: order.orderNo });
      const amountPaise = Number(order.totals?.grandTotal);
      if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) return fail(res, 'Order total is invalid.', 400, 'INVALID_ORDER_TOTAL');
      const response = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${env.RAZORPAY_KEY}:${env.RAZORPAY_SECRET}`).toString('base64')}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt: order.orderNo, notes: { orderId: String(order._id) } }),
      });
      if (!response.ok) throw new AppError('Payment provider could not create an order. Please retry.', 502, 'PAYMENT_PROVIDER_ERROR');
      const providerOrder = await response.json();
      await Payment.create({ order: order._id, provider: 'razorpay', providerOrderId: providerOrder.id, amountPaise, status: 'pending' });
      await Order.updateOne({ _id: order._id }, { $set: { paymentMethod: 'razorpay' } });
      return success(res, { key: env.RAZORPAY_KEY, razorpayOrderId: providerOrder.id, amountPaise, orderNo: order.orderNo });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid payment request.', 400, 'VALIDATION_ERROR'); next(error); }
  });

  router.post('/payment/razorpay/verify', async (req, res, next) => {
    try {
      if (!razorpayConfigured) return fail(res, 'Online payment is not configured.', 503, 'PAYMENT_UNAVAILABLE');
      const input = z.object({ idempotencyKey: z.string().regex(/^[A-Za-z0-9-]{16,80}$/), razorpay_order_id: z.string().min(1).max(100), razorpay_payment_id: z.string().min(1).max(100), razorpay_signature: z.string().regex(/^[a-f\d]{64}$/i) }).strict().parse(req.body);
      const order = await Order.findOne({ idempotencyKey: input.idempotencyKey }).select('_id orderNo paymentStatus').lean();
      if (!order) return fail(res, 'Order not found.', 404, 'ORDER_NOT_FOUND');
      const payment = await Payment.findOne({ order: order._id, provider: 'razorpay', providerOrderId: input.razorpay_order_id });
      if (!payment) return fail(res, 'Payment does not match this order.', 400, 'PAYMENT_MISMATCH');
      const expected = crypto.createHmac('sha256', env.RAZORPAY_SECRET).update(`${input.razorpay_order_id}|${input.razorpay_payment_id}`).digest();
      const provided = Buffer.from(input.razorpay_signature, 'hex');
      if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) return fail(res, 'Payment verification failed.', 400, 'PAYMENT_SIGNATURE_INVALID');
      const providerResponse = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(input.razorpay_payment_id)}`, {
        headers: { Authorization: `Basic ${Buffer.from(`${env.RAZORPAY_KEY}:${env.RAZORPAY_SECRET}`).toString('base64')}` },
      });
      if (!providerResponse.ok) throw new AppError('Payment status could not be confirmed. Please contact the store before retrying.', 502, 'PAYMENT_STATUS_UNAVAILABLE');
      const providerPayment = await providerResponse.json();
      if (providerPayment.order_id !== input.razorpay_order_id || providerPayment.amount !== payment.amountPaise || providerPayment.status !== 'captured') {
        return fail(res, 'Razorpay has not confirmed a captured payment for this order.', 409, 'PAYMENT_NOT_CAPTURED');
      }
      payment.providerPaymentId = input.razorpay_payment_id; payment.signatureVerified = true; payment.status = 'paid'; await payment.save();
      await Order.updateOne({ _id: order._id }, { $set: { paymentStatus: 'paid', paymentMethod: 'razorpay' } });
      return success(res, { orderNo: order.orderNo, paymentStatus: 'paid' });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid payment verification details.', 400, 'VALIDATION_ERROR'); next(error); }
  });
  router.post('/cart/merge', customerAuth, async (req, res, next) => {
    try {
      const guestId = req.cookies?.cart_guest; if (!guestId) return success(res, { merged: false });
      const [guest, account] = await Promise.all([Cart.findOne({ guestId }), Cart.findOne({ user: req.customer._id })]);
      if (!guest) return success(res, { merged: false });
      const candidates = [...(account?.items || []), ...guest.items];
      const availableIds = new Set((await Product.find({ _id: { $in: candidates.map((item) => item.product) }, ...publicProduct }).select('_id').lean()).map((product) => String(product._id)));
      const merged = new Map(); for (const item of candidates) { const entry = item.toObject(); if (!availableIds.has(String(entry.product))) continue; const key = keyOf(entry); const prior = merged.get(key); merged.set(key, { ...entry, qty: Math.min(5, (prior?.qty || 0) + entry.qty) }); }
      await Cart.findOneAndUpdate({ user: req.customer._id }, { $set: { items: [...merged.values()], expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) } }, { upsert: true, runValidators: true });
      await Cart.deleteOne({ _id: guest._id }); res.clearCookie('cart_guest', { path: '/api', httpOnly: true, secure: isProduction, sameSite });
      return success(res, { merged: true });
    } catch (error) { next(error); }
  });
  router.post('/checkout/validate', customerAuth, async (req, res, next) => {
    try {
      const { addressId } = z.object({ addressId: z.string().regex(/^[a-f\d]{24}$/i) }).strict().parse(req.body);
      const address = req.customer.addresses?.find((entry) => String(entry._id) === addressId);
      if (!address || !address.name || !address.phone || !address.line1 || !address.city || !address.state || !address.pincode || !address.country) return fail(res, 'Select a complete saved delivery address', 400, 'INVALID_ADDRESS');

      const cart = await Cart.findOne({ user: req.customer._id }).select('items').lean();
      if (!cart?.items?.length) return fail(res, 'Your cart is empty', 400, 'EMPTY_CART');
      const quantities = new Map();
      for (const item of cart.items) quantities.set(String(item.product), (quantities.get(String(item.product)) || 0) + item.qty);
      const productIds = [...quantities.keys()];
      const products = await Product.find({ _id: { $in: productIds }, ...publicProduct })
        .select('sku name goldKarat metalColour purityOptions diamondQualityOptions metalColourOptions sizeOptions minOrderQty stock category')
        .populate('category', 'sizeOptions').lean();
      if (products.length !== productIds.length) return fail(res, 'The cart contains a product that is unavailable or has an unverified price', 409, 'PRODUCT_NOT_CHECKOUT_READY');
      const productsById = new Map(products.map((product) => [String(product._id), product]));
      for (const item of cart.items) {
        const product = productsById.get(String(item.product));
        const optionError = cartOptionError(item, product);
        if (optionError) return fail(res, optionError, 400, 'INVALID_PRODUCT_OPTION');
      }
      for (const product of products) {
        const quantity = quantities.get(String(product._id));
        if (quantity < (product.minOrderQty || 1)) return fail(res, `Minimum quantity for ${product.sku} is ${product.minOrderQty || 1}`, 400, 'MINIMUM_QUANTITY');
        if (product.stock?.mode === 'tracked' && quantity > (product.stock.qty || 0)) return fail(res, `${product.sku} is not available in the requested quantity`, 409, 'INSUFFICIENT_STOCK');
      }
      return success(res, {
        validationStatus: 'ready_for_pricing_rules',
        orderCreationEnabled: false,
        addressId,
        items: cart.items.map((item) => {
          const product = productsById.get(String(item.product));
          return { product: product._id, sku: product.sku, name: product.name, qty: item.qty };
        }),
      });
    } catch (error) {
      if (error instanceof z.ZodError) return fail(res, 'Invalid checkout validation request', 400, 'VALIDATION_ERROR');
      next(error);
    }
  });
  router.get('/orders', customerAuth, async (req, res, next) => {
    try {
      const { page, limit } = orderListQuery.parse(req.query);
      const [docs, total] = await Promise.all([Order.find({ user: req.customer._id }).select('orderNo status paymentStatus totals.grandTotal currency items.sku items.name items.image items.qty items.size items.purity items.lineTotalPaise createdAt updatedAt').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), Order.countDocuments({ user: req.customer._id })]);
      return paginated(res, { docs, total, page, limit });
    } catch (error) { if (error instanceof z.ZodError) return fail(res, 'Invalid order history query', 400, 'VALIDATION_ERROR'); next(error); }
  });

  router.get('/orders/:id', customerAuth, async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 'Invalid order ID', 400, 'INVALID_ID');
      const order = await Order.findOne({ _id: req.params.id, user: req.customer._id }).select(
        'orderNo shippingAddress items.sku items.name items.image items.purity items.colour items.diamondQuality items.size items.qty items.unitPricePaise items.discountPaise items.taxPercent items.taxPaise items.shippingPaise items.lineTotalPaise coupon.code coupon.discountPaise giftMessage.to giftMessage.message giftMessage.from totals currency paymentMethod paymentStatus status statusHistory.status statusHistory.at statusHistory.note shipment.carrier shipment.trackingNo shipment.trackingUrl shipment.shippedAt shipment.deliveredAt invoice.number invoice.assetId invoice.issuedAt createdAt updatedAt',
      ).lean();
      if (!order) return fail(res, 'Order not found', 404, 'NOT_FOUND');
      return success(res, order);
    } catch (error) { next(error); }
  });

  return router;
}

module.exports = { createRouter };
