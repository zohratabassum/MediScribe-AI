import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');

function resolveBool(value, defaultValue) {
  if (value === undefined || value === '') return defaultValue;
  return String(value).toLowerCase() === 'true';
}

/**
 * Loads application configuration with zero-secret demo defaults.
 * Never uses a hardcoded production JWT secret.
 */
export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const nodeEnv = env.NODE_ENV || 'development';
  const demoMode = resolveBool(env.DEMO_MODE, nodeEnv !== 'production');
  const port = Number.parseInt(env.PORT || '3000', 10);
  const sarvamSttTimeoutMs = env.SARVAM_STT_TIMEOUT_MS === undefined || env.SARVAM_STT_TIMEOUT_MS === ''
    ? 25000
    : Number(env.SARVAM_STT_TIMEOUT_MS);
  if (!Number.isInteger(sarvamSttTimeoutMs) || sarvamSttTimeoutMs < 1000 || sarvamSttTimeoutMs > 30000) {
    throw new Error('Configuration error: SARVAM_STT_TIMEOUT_MS must be an integer from 1000 to 30000.');
  }
  const externalSpeechEnabled = resolveBool(env.EXTERNAL_SPEECH_ENABLED, true);
  const dbPath =
  env.DB_PATH === ':memory:'
    ? ':memory:'
    : env.DB_PATH
      ? path.resolve(env.DB_PATH)
      : path.join(PROJECT_ROOT, 'data', 'mediscribe.db');

  let jwtSecret = env.JWT_SECRET ? String(env.JWT_SECRET).trim() : '';
  let ephemeralSecret = false;

  if (!jwtSecret) {
    if (nodeEnv === 'production' && !demoMode) {
      throw new Error(
        'Configuration error: JWT_SECRET must be set when NODE_ENV=production and DEMO_MODE is false.'
      );
    }
    // Generate a cryptographically random ephemeral secret in demo/dev mode.
    jwtSecret = crypto.randomBytes(32).toString('hex');
    ephemeralSecret = true;
  }

  return {
    nodeEnv,
    demoMode,
    port: Number.isNaN(port) ? 3000 : port,
    dbPath,
    sarvamApiKey: String(env.SARVAM_API_KEY || '').trim(),
    geminiApiKey: demoMode ? String(env.GEMINI_API_KEY || '').trim() : '',
    externalSpeechEnabled,
    sarvamSttTimeoutMs,
    jwtSecret,
    ephemeralSecret,
    cookieSecure: resolveBool(env.COOKIE_SECURE, false),
    publicDir: demoMode && resolveBool(env.LOCAL_FINALE, false)
      ? path.join(PROJECT_ROOT, 'client', 'dist')
      : path.join(PROJECT_ROOT, 'server', 'public')
  };
}
