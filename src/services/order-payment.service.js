// Payment state for website orders. The order is saved (status "pending", paymentStatus "pending") before the
// customer pays; these helpers move it to paid / failed / cancelled from verified provider results only.
// "paid" is final here: no later failure or cancellation report can overwrite it.
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { notifyOrderConfirmed } = require('./customer-notifications.service');

const FINAL_PAYMENT = ['paid', 'refunded', 'partially_refunded'];
const currentStatus = async (orderId) => (await Order.findById(orderId).select('status').lean())?.status || 'pending';
const short = (value, max = 300) => String(value || '').replace(/[\r\n]+/g, ' ').slice(0, max) || undefined;

// Returns true when this call changed the order to paid (so side effects such as email run exactly once).
async function markOrderPaid(env, { orderId, payment, providerPaymentId, source }) {
  if (payment) {
    await Payment.updateOne({ _id: payment._id }, {
      $set: { status: 'paid', signatureVerified: source === 'checkout' ? true : payment.signatureVerified, ...(providerPaymentId ? { providerPaymentId } : {}) },
      $unset: { failureReason: 1 },
    });
  }
  const result = await Order.updateOne(
    { _id: orderId, paymentStatus: { $nin: FINAL_PAYMENT } },
    {
      $set: { paymentStatus: 'paid', paymentMethod: 'razorpay' },
      $push: { statusHistory: { status: await currentStatus(orderId), at: new Date(), note: `Payment received via Razorpay (${source === 'webhook' ? 'provider webhook' : 'verified checkout'}). Awaiting confirmation by the store.` } },
    },
  );
  if (result.modifiedCount === 1) {
    // Do not hold the customer's response on SMTP; the helper logs its own failures.
    notifyOrderConfirmed(env, orderId).catch(() => {});
    return true;
  }
  return false;
}

// status: 'failed' (provider reported a failed attempt) or 'cancelled' (customer closed checkout; nothing charged).
async function markOrderPaymentUnsuccessful({ orderId, payment, status, reason }) {
  if (!['failed', 'cancelled'].includes(status)) throw new Error('Unsupported payment status');
  if (payment && payment.status !== 'paid') {
    await Payment.updateOne({ _id: payment._id, status: { $ne: 'paid' } }, { $set: { status, failureReason: short(reason) } });
  }
  const note = status === 'failed'
    ? `Payment failed${reason ? `: ${short(reason, 200)}` : ''}. Order kept for follow-up; the customer can retry.`
    : 'Customer closed the payment window before paying. Order kept for follow-up; the customer can retry.';
  const result = await Order.updateOne(
    { _id: orderId, paymentStatus: { $nin: FINAL_PAYMENT } },
    { $set: { paymentStatus: status }, $push: { statusHistory: { status: await currentStatus(orderId), at: new Date(), note } } },
  );
  return result.modifiedCount === 1;
}

module.exports = { markOrderPaid, markOrderPaymentUnsuccessful, FINAL_PAYMENT };
