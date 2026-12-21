// Customer email templates: each returns { subject, text, html }. Every dynamic value is HTML-escaped.
// Layout: one centred column (max 600px) with inline styles so it reads well in mobile mail apps.
const BRAND = 'Blumaq Diamonds';
const NAVY = '#16233a';
const GOLD = '#a7834b';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const rupees = (paise) => `₹${(Math.round(Number(paise) || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';
const label = (status) => String(status || '').replace(/_/g, ' ').replace(/^\w/, (char) => char.toUpperCase());
const safeUrl = (url) => (/^https?:\/\//i.test(String(url || '')) ? String(url) : '');

function layout({ preheader, heading, bodyHtml, action, footerNote }) {
  const button = action?.url
    ? `<tr><td style="padding:8px 0 24px"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:13px 24px;border-radius:6px;background:${NAVY};color:#ffffff;font-weight:600;text-decoration:none">${escapeHtml(action.label)}</a></td></tr>`
    : '';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(heading)}</title></head>
<body style="margin:0;padding:0;background:#f6f4f0;font-family:Arial,Helvetica,sans-serif;color:#2b2b2b">
<span style="display:none;max-height:0;overflow:hidden">${escapeHtml(preheader || '')}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f4f0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:10px;overflow:hidden">
<tr><td style="padding:22px 24px;background:${NAVY};color:#ffffff;font:600 18px Georgia,serif;letter-spacing:.08em">${BRAND.toUpperCase()}</td></tr>
<tr><td style="padding:26px 24px 4px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="padding-bottom:14px;font:600 21px/1.3 Georgia,serif;color:${NAVY}">${escapeHtml(heading)}</td></tr>
<tr><td style="font-size:15px;line-height:1.6">${bodyHtml}</td></tr>
${button}
</table></td></tr>
<tr><td style="padding:18px 24px;border-top:1px solid #eee;font-size:12px;line-height:1.5;color:#777">${escapeHtml(footerNote || 'This is an automated message from Blumaq Diamonds, Madurai. Please do not reply to this email.')}</td></tr>
</table></td></tr></table></body></html>`;
}

function itemsTable(items = []) {
  const rows = items.map((item) => {
    const options = [item.purity, item.colour, item.diamondQuality, item.size && `Size ${item.size}`].filter(Boolean).join(' · ');
    return `<tr><td style="padding:10px 0;border-bottom:1px solid #eee;font-size:14px"><strong>${escapeHtml(item.name || item.sku)}</strong><br><span style="color:#777;font-size:12px">${escapeHtml(item.sku || '')}${options ? ` · ${escapeHtml(options)}` : ''} · Qty ${escapeHtml(item.qty)}</span></td><td align="right" style="padding:10px 0;border-bottom:1px solid #eee;font-size:14px;white-space:nowrap">${escapeHtml(rupees(item.lineTotalPaise))}</td></tr>`;
  }).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 14px">${rows}</table>`;
}

function itemsText(items = []) {
  return items.map((item) => `- ${item.name || item.sku} (${item.sku || ''}) x${item.qty}: ${rupees(item.lineTotalPaise)}`).join('\n');
}

function addressLines(order) {
  if (order.storePickup) return ['Store pickup — Blumaq Diamonds, Madurai'];
  const a = order.shippingAddress || {};
  return [a.name, a.line1, a.line2, [a.city, a.state].filter(Boolean).join(', '), [a.pincode, a.country].filter(Boolean).join(', ')].filter(Boolean);
}

function accountOrdersUrl(siteUrl, tab = 'orders') {
  return siteUrl ? `${siteUrl.replace(/\/$/, '')}/account?tab=${tab}` : '';
}

function passwordReset({ name, code, resetUrl, minutes }) {
  const subject = 'Reset your Blumaq Diamonds password';
  const text = [
    `Hello ${firstName(name)},`, '',
    'We received a request to reset the password for your Blumaq Diamonds account.', '',
    resetUrl ? `Open this link to choose a new password:\n${resetUrl}\n` : '',
    `Or enter this one-time code on the website: ${code}`, '',
    `The link and code expire in ${minutes} minutes and can be used only once.`,
    'If you did not request a reset, you can ignore this email; your password will not change.', '', BRAND,
  ].filter((line) => line !== '').join('\n');
  const html = layout({
    preheader: `Your password reset code expires in ${minutes} minutes.`,
    heading: 'Reset your password',
    bodyHtml: `<p style="margin:0 0 14px">Hello ${escapeHtml(firstName(name))},</p>
<p style="margin:0 0 14px">We received a request to reset the password for your account. Use the button below, or enter this one-time code on the website:</p>
<p style="margin:0 0 18px;font:700 28px/1 'Courier New',monospace;letter-spacing:.3em;color:${NAVY}">${escapeHtml(code)}</p>
<p style="margin:0 0 6px;color:#555;font-size:13px">The link and code expire in ${escapeHtml(minutes)} minutes and can be used only once.</p>`,
    action: safeUrl(resetUrl) ? { url: resetUrl, label: 'Choose a new password' } : null,
    footerNote: 'If you did not request a password reset, ignore this email — your password will not change.',
  });
  return { subject, text, html };
}

function passwordChanged({ name, siteUrl, at = new Date() }) {
  const when = at.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  const subject = 'Your Blumaq Diamonds password was changed';
  const text = [
    `Hello ${firstName(name)},`, '',
    `The password for your Blumaq Diamonds account was changed on ${when} IST.`,
    'If you made this change, no action is needed.',
    'If you did not, reset your password from the sign-in page straight away and contact the store.', '', BRAND,
  ].join('\n');
  const html = layout({
    preheader: 'Your account password was changed.',
    heading: 'Your password was changed',
    bodyHtml: `<p style="margin:0 0 14px">Hello ${escapeHtml(firstName(name))},</p>
<p style="margin:0 0 14px">The password for your account was changed on <strong>${escapeHtml(when)} IST</strong>.</p>
<p style="margin:0 0 14px">If you made this change, no action is needed. If you did not, reset your password from the sign-in page straight away and contact the store.</p>`,
    action: safeUrl(siteUrl) ? { url: `${siteUrl.replace(/\/$/, '')}/account`, label: 'Go to my account' } : null,
  });
  return { subject, text, html };
}

function orderConfirmed({ order, siteUrl }) {
  const name = order.customerSnapshot?.name;
  const total = rupees(order.totals?.grandTotal);
  const subject = `Order ${order.orderNo} confirmed — ${BRAND}`;
  const address = addressLines(order);
  const discount = Number(order.totals?.discount) > 0 ? `Discount${order.coupon?.code ? ` (${order.coupon.code})` : ''}: -${rupees(order.totals.discount)}\n` : '';
  const text = [
    `Hello ${firstName(name)},`, '',
    `Thank you for your order. We have received your payment for order ${order.orderNo}.`, '',
    itemsText(order.items), '',
    `${discount}Total paid: ${total} (GST included)`, '',
    order.storePickup ? 'Collection:' : 'Delivering to:', ...address, '',
    'Our team will contact you to confirm delivery details. You can follow your order in your account:',
    accountOrdersUrl(siteUrl, 'tracking'), '', BRAND,
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n');
  const html = layout({
    preheader: `Order ${order.orderNo} — ${total} paid.`,
    heading: 'Thank you for your order',
    bodyHtml: `<p style="margin:0 0 14px">Hello ${escapeHtml(firstName(name))},</p>
<p style="margin:0 0 6px">We have received your payment. Your order number is <strong>${escapeHtml(order.orderNo)}</strong>.</p>
${itemsTable(order.items)}
${discount ? `<p style="margin:0 0 4px;font-size:14px">${escapeHtml(discount.trim())}</p>` : ''}
<p style="margin:0 0 18px;font-size:16px"><strong>Total paid: ${escapeHtml(total)}</strong> <span style="color:#777;font-size:12px">(GST included)</span></p>
<p style="margin:0 0 4px;font-weight:600;color:${NAVY}">${order.storePickup ? 'Collection' : 'Delivering to'}</p>
<p style="margin:0 0 18px;font-size:14px;color:#555">${address.map(escapeHtml).join('<br>')}</p>
<p style="margin:0 0 14px">Our team will contact you to confirm delivery details.</p>`,
    action: safeUrl(siteUrl) && order.user ? { url: accountOrdersUrl(siteUrl, 'tracking'), label: 'Track my order' } : null,
  });
  return { subject, text, html };
}

const STATUS_COPY = {
  confirmed: 'Your order has been confirmed and will move into production.',
  processing: 'Your jewellery is being prepared.',
  out_for_delivery: 'Your order is out for delivery.',
  delivered: 'Your order has been delivered. We hope you love it.',
  cancelled: 'Your order has been cancelled. If a payment was collected, our team will contact you about the refund.',
  returned: 'Your return has been recorded. Our team will contact you about the next steps.',
};

function orderStatusUpdate({ order, siteUrl }) {
  const name = order.customerSnapshot?.name;
  const status = order.status;
  const note = [...(order.statusHistory || [])].reverse().find((entry) => entry.status === status)?.note;
  const shipment = order.shipment || {};
  const subject = `Order ${order.orderNo}: ${label(status)}`;
  const tracking = shipment.trackingNo ? `Tracking number: ${shipment.trackingNo}${shipment.carrier ? ` (${shipment.carrier})` : ''}` : '';
  const text = [
    `Hello ${firstName(name)},`, '',
    `Update on order ${order.orderNo}: ${label(status)}.`, STATUS_COPY[status] || '',
    note ? `Note from our team: ${note}` : '', tracking, safeUrl(shipment.trackingUrl) ? `Track with carrier: ${shipment.trackingUrl}` : '', '',
    order.user ? `View your order: ${accountOrdersUrl(siteUrl, 'tracking')}` : '', '', BRAND,
  ].filter(Boolean).join('\n');
  const html = layout({
    preheader: `Order ${order.orderNo} is now ${label(status).toLowerCase()}.`,
    heading: `Order ${label(status).toLowerCase()}`,
    bodyHtml: `<p style="margin:0 0 14px">Hello ${escapeHtml(firstName(name))},</p>
<p style="margin:0 0 14px">Update on order <strong>${escapeHtml(order.orderNo)}</strong>: <strong>${escapeHtml(label(status))}</strong>.</p>
${STATUS_COPY[status] ? `<p style="margin:0 0 14px">${escapeHtml(STATUS_COPY[status])}</p>` : ''}
${note ? `<p style="margin:0 0 14px;padding:10px 12px;background:#f6f4f0;border-left:3px solid ${GOLD}">${escapeHtml(note)}</p>` : ''}
${tracking ? `<p style="margin:0 0 14px">${escapeHtml(tracking)}</p>` : ''}
${safeUrl(shipment.trackingUrl) ? `<p style="margin:0 0 14px"><a href="${escapeHtml(shipment.trackingUrl)}" style="color:${NAVY}">Track with carrier</a></p>` : ''}`,
    action: safeUrl(siteUrl) && order.user ? { url: accountOrdersUrl(siteUrl, 'tracking'), label: 'View my order' } : null,
  });
  return { subject, text, html };
}

function shipmentUpdate({ order, siteUrl }) {
  const name = order.customerSnapshot?.name;
  const shipment = order.shipment || {};
  const subject = `Order ${order.orderNo} has shipped`;
  const text = [
    `Hello ${firstName(name)},`, '',
    `Order ${order.orderNo} has been handed to ${shipment.carrier || 'our delivery partner'}.`,
    shipment.trackingNo ? `Tracking number: ${shipment.trackingNo}` : '',
    safeUrl(shipment.trackingUrl) ? `Track your parcel: ${shipment.trackingUrl}` : '', '',
    order.user ? `View your order: ${accountOrdersUrl(siteUrl, 'tracking')}` : '', '', BRAND,
  ].filter(Boolean).join('\n');
  const html = layout({
    preheader: `Tracking details for order ${order.orderNo}.`,
    heading: 'Your order is on its way',
    bodyHtml: `<p style="margin:0 0 14px">Hello ${escapeHtml(firstName(name))},</p>
<p style="margin:0 0 14px">Order <strong>${escapeHtml(order.orderNo)}</strong> has been handed to ${escapeHtml(shipment.carrier || 'our delivery partner')}.</p>
${shipment.trackingNo ? `<p style="margin:0 0 14px">Tracking number: <strong>${escapeHtml(shipment.trackingNo)}</strong></p>` : ''}`,
    action: safeUrl(shipment.trackingUrl) ? { url: shipment.trackingUrl, label: 'Track my parcel' } : (safeUrl(siteUrl) && order.user ? { url: accountOrdersUrl(siteUrl, 'tracking'), label: 'View my order' } : null),
  });
  return { subject, text, html };
}

module.exports = { passwordReset, passwordChanged, orderConfirmed, orderStatusUpdate, shipmentUpdate, escapeHtml };
