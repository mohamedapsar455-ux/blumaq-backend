import { describe, it, expect, vi, afterEach } from 'vitest';

const { sendMail, verifySmtp, mailMode, mailAvailable } = require('../src/services/mailer.service');

const env = { BREVO_API_KEY: 'xkeysib-test', SMTP_FROM: 'store@example.test', SMTP_FROM_NAME: 'Blumaq Diamonds' };
const reply = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });

afterEach(() => vi.unstubAllGlobals());

describe('Brevo HTTP API mail', () => {
  it('is used instead of SMTP when BREVO_API_KEY is set', () => {
    expect(mailMode(env)).toBe('brevo-api');
    expect(mailMode({ ...env, BREVO_API_KEY: '', SMTP_HOST: 'smtp-relay.brevo.com', SMTP_USER: 'u', SMTP_PASS: 'p' })).toBe('smtp');
    expect(mailMode({})).toBe('none');
    expect(mailAvailable(env)).toBe(true);
  });

  it('sends the message over https with the API key', async () => {
    const fetch = vi.fn(async () => reply(201, { messageId: '<1@brevo>' }));
    vi.stubGlobal('fetch', fetch);
    await sendMail(env, { to: 'buyer@example.test', subject: 'Your code', text: 'Code 123456', html: '<p>Code 123456</p>' });
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(options.headers['api-key']).toBe('xkeysib-test');
    expect(JSON.parse(options.body)).toEqual({
      sender: { name: 'Blumaq Diamonds', email: 'store@example.test' },
      to: [{ email: 'buyer@example.test' }],
      subject: 'Your code', textContent: 'Code 123456', htmlContent: '<p>Code 123456</p>',
    });
  });

  it("reports Brevo's reason when it refuses", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(401, { code: 'unauthorized', message: 'Key not found' })));
    await expect(sendMail(env, { to: 'buyer@example.test', subject: 'S', text: 'T' })).rejects.toMatchObject({ smtpCode: '401', smtpText: 'Key not found' });
    await expect(verifySmtp(env)).rejects.toMatchObject({ smtpCode: '401' });
  });

  it('needs a sender address', async () => {
    vi.stubGlobal('fetch', vi.fn());
    await expect(sendMail({ BREVO_API_KEY: 'k' }, { to: 'buyer@example.test', subject: 'S', text: 'T' })).rejects.toThrow('SMTP_FROM');
  });
});
