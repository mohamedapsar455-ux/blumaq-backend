// Transactional email over SMTP (Gmail, Brevo or any provider) without a third-party mail library.
// Credentials come only from the environment. Errors carry SMTP reply codes, never credentials or content.
const net = require('node:net');
const tls = require('node:tls');
const os = require('node:os');
const crypto = require('node:crypto');

const TIMEOUT_MS = 20_000;

function isGmailHost(host) {
  return /(^|\.)(gmail|googlemail)\.com$/i.test(String(host || '').trim());
}

function smtpSettings(env) {
  const host = String(env.SMTP_HOST || '').trim();
  const port = Number(env.SMTP_PORT) || 465;
  // SMTP_SECURE=true: TLS from the first byte (port 465). false: plain connect, then mandatory STARTTLS (587).
  const secure = env.SMTP_SECURE === undefined || env.SMTP_SECURE === ''
    ? port === 465
    : String(env.SMTP_SECURE).toLowerCase() === 'true';
  // Google shows app passwords in groups of four ("abcd efgh ijkl mnop"); the spaces are not part of it.
  const pass = isGmailHost(host) ? String(env.SMTP_PASS || '').replace(/\s+/g, '') : String(env.SMTP_PASS || '');
  const user = String(env.SMTP_USER || '').trim();
  const fromAddress = String(env.SMTP_FROM || user).trim().replace(/[\r\n<>"]/g, '');
  const fromName = String(env.SMTP_FROM_NAME || 'Blumaq Diamonds').replace(/[\r\n<>"]/g, '').trim();
  return { host, port, secure, user, pass, fromAddress, fromName };
}

function configured(env) {
  return Boolean(env?.SMTP_HOST && env?.SMTP_USER && env?.SMTP_PASS);
}

function cleanAddress(value) {
  const address = String(value || '').trim();
  if (!/^[^\s@<>"\r\n]+@[^\s@<>"\r\n]+\.[^\s@<>"\r\n]+$/.test(address)) throw new Error('Invalid recipient address');
  return address;
}

// RFC 2047 encoded-word for headers that may contain non-ASCII text (names, ₹ in subjects).
function encodeHeader(value) {
  const text = String(value || '').replace(/[\r\n]+/g, ' ');
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function base64Lines(text) {
  return Buffer.from(String(text || ''), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

// Builds a multipart/alternative message. Bodies are base64, so no line in DATA can start with "." or exceed limits.
function buildMessage({ fromName, fromAddress, to, subject, text, html, date = new Date(), messageId }) {
  const boundary = `bq-${crypto.randomBytes(12).toString('hex')}`;
  const domain = fromAddress.split('@')[1] || 'localhost';
  const headers = [
    `From: ${encodeHeader(fromName)} <${fromAddress}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${messageId || `${crypto.randomUUID()}@${domain}`}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
  ];
  if (!html) {
    return [...headers, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', base64Lines(text)].join('\r\n');
  }
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', base64Lines(text),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', base64Lines(html),
    `--${boundary}--`,
  ].join('\r\n');
}

function smtpSession(socket) {
  let buffered = '';
  let responseLines = [];
  const replies = [];
  const waiters = [];
  socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('SMTP connection timed out')));
  socket.on('data', (chunk) => {
    buffered += chunk.toString('utf8');
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() || '';
    for (const line of lines) {
      responseLines.push(line);
      if (/^\d{3} /.test(line)) {
        const reply = responseLines.join('\n');
        responseLines = [];
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(reply); else replies.push(reply);
      }
    }
  });
  socket.on('error', (error) => { while (waiters.length) waiters.shift().reject(error); });
  socket.on('close', () => { while (waiters.length) waiters.shift().reject(new Error('SMTP connection closed')); });
  return {
    read() { return replies.length ? Promise.resolve(replies.shift()) : new Promise((resolve, reject) => waiters.push({ resolve, reject })); },
    async command(value, expected, label) {
      if (value) socket.write(`${value}\r\n`);
      const reply = await this.read();
      if (!reply.startsWith(String(expected))) {
        const error = new Error(`SMTP ${label || 'command'} failed (${reply.slice(0, 3)})`);
        error.smtpCode = reply.slice(0, 3);
        // Server's explanation (e.g. "Unauthorized IP address"); never contains our credentials.
        error.smtpText = reply.split('\n').pop().slice(4, 160);
        throw error;
      }
      return reply;
    },
  };
}

function waitFor(socket, event) {
  return new Promise((resolve, reject) => {
    socket.once(event, resolve);
    socket.once('error', reject);
  });
}

function ehloName() {
  return String(os.hostname() || 'localhost').replace(/[^a-zA-Z0-9.-]/g, '').slice(0, 200) || 'localhost';
}

// With { verifyOnly: true } it connects, upgrades to TLS and logs in, then quits without sending anything.
async function sendViaSmtp(env, message, { verifyOnly = false } = {}) {
  const settings = smtpSettings(env);
  const to = verifyOnly ? null : cleanAddress(message.to);
  let socket = settings.secure
    ? tls.connect({ host: settings.host, port: settings.port, servername: settings.host })
    : net.connect({ host: settings.host, port: settings.port });
  try {
    await waitFor(socket, settings.secure ? 'secureConnect' : 'connect');
    let smtp = smtpSession(socket);
    await smtp.command(null, 220, 'greeting');
    const greeting = await smtp.command(`EHLO ${ehloName()}`, 250, 'EHLO');
    if (!settings.secure) {
      // Never send credentials over plain text: refuse servers that do not offer STARTTLS.
      if (!/STARTTLS/i.test(greeting)) throw new Error('SMTP server does not offer STARTTLS');
      await smtp.command('STARTTLS', 220, 'STARTTLS');
      socket.removeAllListeners('data');
      socket = tls.connect({ socket, servername: settings.host });
      await waitFor(socket, 'secureConnect');
      smtp = smtpSession(socket);
      await smtp.command(`EHLO ${ehloName()}`, 250, 'EHLO');
    }
    await smtp.command('AUTH LOGIN', 334, 'AUTH');
    await smtp.command(Buffer.from(settings.user).toString('base64'), 334, 'AUTH');
    await smtp.command(Buffer.from(settings.pass).toString('base64'), 235, 'AUTH');
    if (verifyOnly) { await smtp.command('QUIT', 221, 'QUIT').catch(() => {}); return; }
    await smtp.command(`MAIL FROM:<${settings.fromAddress}>`, 250, 'MAIL FROM');
    await smtp.command(`RCPT TO:<${to}>`, 250, 'RCPT TO');
    await smtp.command('DATA', 354, 'DATA');
    const body = buildMessage({ ...settings, ...message, to }).replace(/(^|\r\n)\./g, '$1..');
    socket.write(`${body}\r\n.\r\n`);
    await smtp.command(null, 250, 'message');
    await smtp.command('QUIT', 221, 'QUIT').catch(() => {});
  } finally {
    socket.end();
  }
}

// Brevo's HTTP API (https, port 443). Use it where the host blocks outgoing SMTP ports (25, 465, 587).
const BREVO_API = 'https://api.brevo.com/v3';

function brevoConfigured(env) {
  return Boolean(String(env?.BREVO_API_KEY || '').trim());
}

async function brevoRequest(env, path, options = {}) {
  let response;
  try {
    response = await fetch(`${BREVO_API}${path}`, {
      ...options,
      headers: { accept: 'application/json', 'content-type': 'application/json', 'api-key': String(env.BREVO_API_KEY).trim() },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    throw new Error(`Brevo API unreachable: ${cause?.name === 'TimeoutError' ? 'timed out' : cause?.message || 'network error'}`);
  }
  if (response.ok) return response;
  const body = await response.json().catch(() => ({}));
  const error = new Error(`Brevo API request failed (${response.status})`);
  // Same fields as SMTP errors so the logs show Brevo's reason (e.g. "Key not found", "unrecognised IP address").
  error.smtpCode = String(response.status);
  error.smtpText = String(body.message || body.code || '').slice(0, 160);
  throw error;
}

async function sendViaBrevoApi(env, message) {
  const { fromAddress, fromName } = smtpSettings(env);
  if (!fromAddress) throw new Error('SMTP_FROM must be set to a sender verified in Brevo');
  await brevoRequest(env, '/smtp/email', {
    method: 'POST',
    body: JSON.stringify({
      sender: { name: fromName, email: fromAddress },
      to: [{ email: cleanAddress(message.to) }],
      subject: String(message.subject).replace(/[\r\n]+/g, ' '),
      textContent: message.text,
      ...(message.html ? { htmlContent: message.html } : {}),
    }),
  });
}

// Tests (and any future provider) can pass env.mailTransport = { send(message) } instead of SMTP.
function transportFor(env) {
  if (env?.mailTransport && typeof env.mailTransport.send === 'function') return env.mailTransport;
  if (brevoConfigured(env)) return { send: (message) => sendViaBrevoApi(env, message) };
  if (configured(env)) return { send: (message) => sendViaSmtp(env, message) };
  return null;
}

// Checks the mail settings without sending: Brevo API key (reads the account) or SMTP login.
async function verifySmtp(env) {
  if (brevoConfigured(env)) { await brevoRequest(env, '/account'); return; }
  if (!configured(env)) throw new Error('Set BREVO_API_KEY, or SMTP_HOST, SMTP_USER and SMTP_PASS');
  await sendViaSmtp(env, null, { verifyOnly: true });
}

function mailMode(env) {
  if (env?.mailTransport && typeof env.mailTransport.send === 'function') return 'custom';
  if (brevoConfigured(env)) return 'brevo-api';
  return configured(env) ? 'smtp' : 'none';
}

function mailAvailable(env) {
  return Boolean(transportFor(env));
}

async function sendMail(env, message) {
  const transport = transportFor(env);
  if (!transport) {
    const error = new Error('SMTP email settings are missing');
    error.code = 'MAIL_NOT_CONFIGURED';
    throw error;
  }
  if (!message?.subject || !message?.text) throw new Error('Email subject and text are required');
  await transport.send({ to: cleanAddress(message.to), subject: message.subject, text: message.text, html: message.html });
}

module.exports = { configured, mailAvailable, mailMode, sendMail, verifySmtp, buildMessage, smtpSettings, isGmailHost, encodeHeader };
