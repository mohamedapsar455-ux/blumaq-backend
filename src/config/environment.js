const { z } = require('zod');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOCAL_ADMIN_AUTH_BYPASS: z.enum(['true', 'false']).default('false'),
  PORT: z.coerce.number().int().positive().default(5000),
  MONGODB_URI: z.string().min(1),
  MONGODB_DB_NAME: z.string().trim().min(1).optional(),
  JWT_STAFF_SECRET: z.string().min(32),
  JWT_CUSTOMER_SECRET: z.string().min(32),
  REFRESH_TOKEN_SECRET: z.string().min(32).optional(),
  CSRF_SECRET: z.string().min(32),
  CREDENTIAL_ENCRYPTION_KEY: z.string().min(32).optional(),
  USER_SITE_URL: z.string().url().default('http://localhost:5173'),
  // Brevo HTTP API key (xkeysib-...). When set, email goes over HTTPS instead of SMTP.
  BREVO_API_KEY: z.string().trim().optional(),
  SMTP_HOST: z.string().trim().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  // true = TLS from connect (Gmail port 465); false = STARTTLS (port 587). Unset: true only for port 465.
  SMTP_SECURE: z.enum(['true', 'false', '']).optional(),
  SMTP_FROM_NAME: z.string().trim().max(80).optional(),
  FORGOT_PASSWORD_LIMIT: z.coerce.number().int().positive().default(5),
  SMTP_USER: z.string().trim().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().trim().optional(),
  ADMIN_PANEL_URL: z.string().url().default('http://localhost:5174'),
  GOOGLE_PLACES_API_KEY: z.string().trim().optional(),
  GOOGLE_PLACE_ID: z.string().trim().optional(),
  RAZORPAY_KEY: z.string().trim().optional(),
  RAZORPAY_SECRET: z.string().trim().optional(),
  RAZORPAY_KEY_ID: z.string().trim().optional(),
  RAZORPAY_KEY_SECRET: z.string().trim().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().trim().optional(),
  CORS_ORIGINS: z.string().default(''),
  // Express "trust proxy" value: 'true', 'false', a hop count, or a comma-separated subnet list.
  TRUST_PROXY: z.string().trim().default('true'),
  RATE_LIMIT_READ_MAX: z.coerce.number().int().positive().default(3000),
  RATE_LIMIT_WRITE_MAX: z.coerce.number().int().positive().default(300),
  AUTH_LOGIN_LIMIT: z.coerce.number().int().positive().default(10),
  CUSTOMER_REGISTER_LIMIT: z.coerce.number().int().positive().default(30),
  DEV_PREVIEW_DRAFTS: z.enum(['true', 'false']).default('false'),
  UPLOAD_MAX_IMAGE_MB: z.coerce.number().positive().default(5),
  UPLOAD_MAX_VIDEO_MB: z.coerce.number().positive().default(50),
  ASSET_STORAGE_PROVIDER: z.enum(['gridfs', 'cloudinary']).default('gridfs'),
  CLOUDINARY_CLOUD_NAME: z.string().trim().optional(),
  CLOUDINARY_API_KEY: z.string().trim().optional(),
  CLOUDINARY_API_SECRET: z.string().trim().optional(),
}).transform((input) => {
  // Browsers send Origin without a path or trailing slash; store site URLs the same way.
  const values = {
    ...input,
    USER_SITE_URL: new URL(input.USER_SITE_URL).origin,
    ADMIN_PANEL_URL: new URL(input.ADMIN_PANEL_URL).origin,
    RAZORPAY_KEY: input.RAZORPAY_KEY || input.RAZORPAY_KEY_ID,
    RAZORPAY_SECRET: input.RAZORPAY_SECRET || input.RAZORPAY_KEY_SECRET,
  };
  if (values.LOCAL_ADMIN_AUTH_BYPASS === 'true' && (values.NODE_ENV !== 'development' || process.env.VERCEL === '1')) {
    console.warn('LOCAL_ADMIN_AUTH_BYPASS ignored in %s mode', values.NODE_ENV);
    return { ...values, LOCAL_ADMIN_AUTH_BYPASS: 'false' };
  }
  return values;
});

let env;

function loadEnv() {
  if (env) return env;
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const formatted = result.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    console.error(`Environment validation failed:\n${formatted}`);
    process.exit(1);
  }
  const data = result.data;
  if (!data.REFRESH_TOKEN_SECRET) data.REFRESH_TOKEN_SECRET = data.JWT_STAFF_SECRET;
  if (!data.CREDENTIAL_ENCRYPTION_KEY) data.CREDENTIAL_ENCRYPTION_KEY = data.JWT_STAFF_SECRET;
  env = Object.freeze(data);
  return env;
}

function canPreviewDrafts(env) {
  return env.NODE_ENV === 'development' && env.DEV_PREVIEW_DRAFTS === 'true';
}

module.exports = { loadEnv, canPreviewDrafts };
