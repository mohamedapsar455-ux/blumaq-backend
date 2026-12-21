const net = require('node:net');
const tls = require('node:tls');

function configured(env) {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

function smtpSession(socket) {
  let buffered = '';
  let responseLines = [];
  const replies = [];
  const waiters = [];
  socket.setTimeout(20_000, () => socket.destroy(new Error('SMTP connection timed out')));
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
    async command(value, expected) {
      if (value) socket.write(`${value}\r\n`);
      const reply = await this.read();
      if (!reply.startsWith(String(expected))) throw new Error(`SMTP command failed (${reply.slice(0, 3)})`);
      return reply;
    },
  };
}

async function sendCustomerPasswordReset(env, { email, name, token }) {
  if (!configured(env)) throw new Error('SMTP email settings are missing');
  const port = Number(env.SMTP_PORT) || 465;
  const implicitTls = port === 465;
  let socket = implicitTls
    ? tls.connect({ host: env.SMTP_HOST, port, servername: env.SMTP_HOST })
    : net.connect({ host: env.SMTP_HOST, port });
  const smtp = smtpSession(socket);
  try {
    await new Promise((resolve, reject) => {
      socket.once(implicitTls ? 'secureConnect' : 'connect', resolve);
      socket.once('error', reject);
    });
    await smtp.command(null, 220);
    await smtp.command(`EHLO ${String(env.SMTP_HOST).replace(/[^a-zA-Z0-9.-]/g, '')}`, 250);
    if (!implicitTls) {
      await smtp.command('STARTTLS', 220);
      const plainSocket = socket;
      socket = tls.connect({ socket: plainSocket, servername: env.SMTP_HOST });
      const secureSmtp = smtpSession(socket);
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      await secureSmtp.command(`EHLO ${String(env.SMTP_HOST).replace(/[^a-zA-Z0-9.-]/g, '')}`, 250);
      await authenticateAndSend(secureSmtp, socket, env, { email, name, token });
      return;
    }
    await authenticateAndSend(smtp, socket, env, { email, name, token });
  } finally {
    socket.end();
  }
}

async function authenticateAndSend(smtp, socket, env, { email, name, token }) {
    await smtp.command('AUTH LOGIN', 334);
    await smtp.command(Buffer.from(env.SMTP_USER).toString('base64'), 334);
    await smtp.command(Buffer.from(env.SMTP_PASS).toString('base64'), 235);
    const from = String(env.SMTP_FROM || env.SMTP_USER).replace(/[\r\n<>]/g, '');
    const to = String(email).replace(/[\r\n<>]/g, '');
    await smtp.command(`MAIL FROM:<${from}>`, 250);
    await smtp.command(`RCPT TO:<${to}>`, 250);
    await smtp.command('DATA', 354);
    const link = `${env.USER_SITE_URL}/account?resetToken=${encodeURIComponent(token)}`;
    const safeName = String(name || 'Customer').replace(/[\r\n]/g, ' ');
    const message = [
      `From: Blumaq Diamonds <${from}>`, `To: <${to}>`,
      'Subject: Reset your Blumaq Diamonds password', 'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '',
      `Hello ${safeName},`, '',
      'Use the link below to choose a new password. This link expires in 30 minutes and can only be used once.', '',
      link, '', 'If you did not request this, you can ignore this email.', '', 'Blumaq Diamonds',
    ].join('\r\n').replace(/(^|\r\n)\./g, '$1..');
    socket.write(`${message}\r\n.\r\n`);
    await smtp.read().then((reply) => { if (!reply.startsWith('250')) throw new Error('SMTP message was not accepted'); });
    await smtp.command('QUIT', 221);
}

module.exports = { configured, sendCustomerPasswordReset };
