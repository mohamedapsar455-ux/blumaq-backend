// Checks the SMTP settings in .env without starting the API or touching the database.
//   npm run mail:check                       -> logs in to the SMTP server, sends nothing
//   npm run mail:check -- --to you@example.com -> also sends one test email to that address
// Prints the host, port and mode only; never the password.
require('dotenv').config();
const { verifySmtp, sendMail, smtpSettings } = require('../src/services/mailer.service');

async function main() {
  const env = process.env;
  const settings = smtpSettings(env);
  console.log(`SMTP ${settings.host}:${settings.port} (${settings.secure ? 'TLS on connect' : 'STARTTLS'}) as ${settings.user}, from ${settings.fromAddress}`);
  await verifySmtp(env);
  console.log('Login OK: the SMTP server accepted these credentials.');
  const toIndex = process.argv.indexOf('--to');
  const to = toIndex > -1 ? process.argv[toIndex + 1] : '';
  if (!to) return;
  await sendMail(env, {
    to,
    subject: 'Blumaq Diamonds email test',
    text: 'This is a test message from the Blumaq Diamonds backend. If you can read it, transactional email is working.',
    html: '<p>This is a test message from the Blumaq Diamonds backend.</p><p>If you can read it, transactional email is working.</p>',
  });
  console.log('Test email accepted by the SMTP server. Check the inbox (and spam folder).');
}

main().catch((error) => {
  console.error(`Mail check failed: ${error.smtpCode ? `SMTP ${error.smtpCode} — ` : ''}${error.message}${error.smtpText ? `\nServer said: ${error.smtpText}` : ''}`);
  process.exit(1);
});
