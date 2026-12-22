// Customer emails that follow an action which has already succeeded (payment, status change, password change).
// They never throw: a mail outage must not undo or fail the order/account operation. Failures are logged
// with the event and order number only — no addresses, tokens, codes or credentials.
const Order = require('../models/Order');
const { logger } = require('../utils/logger');
const { mailAvailable, sendMail } = require('./mailer.service');
const templates = require('./email-templates');

const ORDER_FIELDS = 'orderNo user customerSnapshot shippingAddress storePickup items.sku items.name items.purity items.colour items.diamondQuality items.size items.qty items.lineTotalPaise coupon totals status statusHistory shipment';

async function deliver(env, event, to, message, context = {}) {
  if (!to) return false;
  if (!mailAvailable(env)) {
    logger.debug({ event, ...context }, 'customer email skipped: SMTP not configured');
    return false;
  }
  try {
    await sendMail(env, { to, ...message });
    logger.info({ event, ...context }, 'customer email sent');
    return true;
  } catch (error) {
    logger.warn({ event, ...context, reason: error.smtpCode ? `SMTP ${error.smtpCode}` : error.message, ...(error.smtpText ? { smtpReply: error.smtpText } : {}) }, 'customer email failed');
    return false;
  }
}

async function loadOrder(orderOrId) {
  if (orderOrId && typeof orderOrId === 'object' && orderOrId.orderNo && orderOrId.customerSnapshot) return orderOrId.toObject ? orderOrId.toObject() : orderOrId;
  return Order.findById(orderOrId?._id || orderOrId).select(ORDER_FIELDS).lean();
}

async function notifyOrderConfirmed(env, orderOrId) {
  try {
    const order = await loadOrder(orderOrId);
    if (!order) return false;
    return deliver(env, 'order.confirmed', order.customerSnapshot?.email, templates.orderConfirmed({ order, siteUrl: env.USER_SITE_URL }), { orderNo: order.orderNo });
  } catch (error) { logger.warn({ event: 'order.confirmed', reason: error.message }, 'customer email failed'); return false; }
}

async function notifyOrderStatus(env, orderOrId) {
  try {
    const order = await loadOrder(orderOrId);
    if (!order || order.status === 'pending') return false;
    return deliver(env, 'order.status', order.customerSnapshot?.email, templates.orderStatusUpdate({ order, siteUrl: env.USER_SITE_URL }), { orderNo: order.orderNo, status: order.status });
  } catch (error) { logger.warn({ event: 'order.status', reason: error.message }, 'customer email failed'); return false; }
}

async function notifyShipment(env, orderOrId) {
  try {
    const order = await loadOrder(orderOrId);
    if (!order?.shipment?.trackingNo) return false;
    return deliver(env, 'order.shipment', order.customerSnapshot?.email, templates.shipmentUpdate({ order, siteUrl: env.USER_SITE_URL }), { orderNo: order.orderNo });
  } catch (error) { logger.warn({ event: 'order.shipment', reason: error.message }, 'customer email failed'); return false; }
}

async function notifyPasswordChanged(env, user) {
  return deliver(env, 'account.password_changed', user?.email, templates.passwordChanged({ name: user?.name, siteUrl: env.USER_SITE_URL }), { user: String(user?._id || '') });
}

module.exports = { notifyOrderConfirmed, notifyOrderStatus, notifyShipment, notifyPasswordChanged };
