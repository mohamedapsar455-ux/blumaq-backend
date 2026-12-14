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
  ADMIN_PANEL_URL: z.string().url().default('http://localhost:5174'),
  GOOGLE_PLACES_API_KEY: z.string().trim().optional(),
  GOOGLE_PLACE_ID: z.string().trim().optional(),
  CORS_ORIGINS: z.string().default(''),
  DEV_PREVIEW_DRAFTS: z.enum(['true', 'false']).default('false'),
  UPLOAD_MAX_IMAGE_MB: z.coerce.number().positive().default(5),
  UPLOAD_MAX_VIDEO_MB: z.coerce.number().positive().default(50),
}).transform((values) => {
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
