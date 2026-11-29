// Конфігурація з оточення (.env підхоплюється без сторонніх бібліотек).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function loadDotEnv(): void {
  try {
    const text = readFileSync(path.join(ROOT_DIR, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch {
    /* .env необов'язковий */
  }
}
loadDotEnv();

const env = (k: string, d = ''): string => process.env[k] ?? d;
const bool = (k: string, d: boolean): boolean => {
  const v = process.env[k];
  if (v === undefined || v === '') return d;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};
const num = (k: string, d: number, min: number, max: number): number => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n >= min && n <= max && process.env[k] !== '' ? n : d;
};
const int = (k: string, d: number): number => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const config = {
  env: env('NODE_ENV', 'development'),
  port: int('PORT', 8080),
  host: env('HOST', '0.0.0.0'),
  databaseUrl: env('NODE_ENV') === 'test' ? env('TEST_DATABASE_URL') : env('DATABASE_URL'),
  // На Render адресу сервісу підставляє платформа (RENDER_EXTERNAL_URL)
  publicUrl: env('PUBLIC_URL', env('RENDER_EXTERNAL_URL', '')),
  cookieSecure: bool('COOKIE_SECURE', false),
  trustProxy: bool('TRUST_PROXY', false),
  // від кого приймати X-Forwarded-*: IPv4, IPv4/маска, IPv6, loopback (типово — лише цей комп’ютер) або private
  trustedProxies: env('TRUSTED_PROXIES', ''),
  showDemoHint: bool('SHOW_DEMO_HINT', false),
  storageDir: path.resolve(ROOT_DIR, env('STORAGE_DIR', 'storage')),
  // резервні копії (лаунчер робить щоденний знімок; сторінка «Безпека» показує, коли була остання)
  backupDir: path.resolve(ROOT_DIR, env('BACKUP_DIR', path.join(env('STORAGE_DIR', 'storage'), 'backups'))),
  // «голова» ланцюжка печаток журналу аудиту поза базою: видно, якщо з бази зрізали останні записи разом з печатками
  auditHeadFile: path.resolve(ROOT_DIR, env('AUDIT_HEAD_FILE', path.join(env('STORAGE_DIR', 'storage'), 'audit-chain-head.json'))),
  publicDir: path.join(ROOT_DIR, 'dist', 'public'),
  sessionIdleHours: int('SESSION_IDLE_HOURS', 24 * 7),
  sessionMaxDays: int('SESSION_MAX_DAYS', 30),
  adminSessionIdleHours: int('ADMIN_SESSION_IDLE_HOURS', 12),
  maxPhotoBytes: int('MAX_PHOTO_BYTES', 8 * 1024 * 1024),
  // files — каталог storage/photos; database — таблиця photo_blobs (хостинг без постійного диска)
  photoStorage: (env('PHOTO_STORAGE', 'files') === 'database' ? 'database' : 'files') as 'files' | 'database',
  // Хостинг: застосувати міграції під час старту; demo — ще й демо-дані, якщо база порожня
  autoMigrate: bool('AUTO_MIGRATE', false),
  autoSeed: env('AUTO_SEED', '') === 'demo',
  maxPhotosPerDay: int('MAX_PHOTOS_PER_DAY', 200),
  jobsEnabled: bool('JOBS_ENABLED', env('NODE_ENV') !== 'test'),
  jobIntervalSec: int('JOB_INTERVAL_SEC', 60),
  inclusiveWebId: env('INCLUSIVEWEB_ID', ''),
  inclusiveWebSrc: env('INCLUSIVEWEB_SRC', 'https://api.inclusiveweb.net/widget.js'),
  // V2: погода
  openMeteoUrl: env('OPEN_METEO_URL', 'https://api.open-meteo.com/v1/forecast'),
  openMeteoArchiveUrl: env('OPEN_METEO_ARCHIVE_URL', 'https://archive-api.open-meteo.com/v1/archive'),
  weatherEnabled: bool('WEATHER_ENABLED', env('NODE_ENV') !== 'test'),
  // V2: канали сповіщень
  vapidPublicKey: env('VAPID_PUBLIC_KEY'),
  vapidPrivateKey: env('VAPID_PRIVATE_KEY'),
  vapidSubject: env('VAPID_SUBJECT', 'mailto:admin@rodiva.local'),
  smtpUrl: env('SMTP_URL'),
  // додаткові служби доставки Web Push (через кому), крім відомих: FCM, Mozilla, Apple, Windows
  pushHosts: env('PUSH_HOSTS', '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  mailFrom: env('MAIL_FROM', 'RODIVA <no-reply@rodiva.local>'),
  telegramBotToken: env('TELEGRAM_BOT_TOKEN'),
  telegramMode: env('TELEGRAM_MODE', 'polling') as 'polling' | 'webhook' | 'off',
  telegramWebhookSecret: env('TELEGRAM_WEBHOOK_SECRET'),
  telegramApiBase: env('TELEGRAM_API_BASE', 'https://api.telegram.org'),
  // V2: ШІ-сканер
  // demo — навчальна модель за кольором (не розпізнає видів), kindwise — crop.health / insect.id / plant.id,
  // http — власна модель коледжу за простим JSON-контрактом (docs/API.md), off — сканер вимкнено
  aiProvider: env('AI_PROVIDER', 'demo') as 'demo' | 'kindwise' | 'http' | 'off',
  aiApiKey: env('AI_API_KEY'),
  aiApiUrl: env('AI_API_URL'),
  aiTimeoutMs: int('AI_TIMEOUT_MS', 15000),
  aiThreshold: num('AI_THRESHOLD', 0.6, 0.05, 0.99),
  kindwiseCropUrl: env('AI_KINDWISE_CROP_URL', 'https://crop.kindwise.com/api/v1/identification'),
  kindwiseInsectUrl: env('AI_KINDWISE_INSECT_URL', 'https://insect.kindwise.com/api/v1/identification'),
  kindwisePlantUrl: env('AI_KINDWISE_PLANT_URL', 'https://plant.id/api/v3/identification'),
  aiDetectionsPerHour: int('AI_DETECTIONS_PER_HOUR', 40),
  // ШІ-консультант (чат). Типові значення — зі змінних середовища; адміністратор змінює їх у «Налаштуваннях
  // коледжу» (ключ там зберігається зашифрованим). off — вимкнено, gemini — Google Gemini API,
  // openai — OpenAI-сумісний сервер (наприклад Ollama на комп’ютері коледжу: дані не виходять за межі мережі)
  consultantProvider: env('CONSULTANT_PROVIDER', ''),
  consultantApiKey: env('CONSULTANT_API_KEY', env('GEMINI_API_KEY', '')),
  consultantModel: env('CONSULTANT_MODEL', ''),
  consultantBaseUrl: env('CONSULTANT_BASE_URL', ''),
  geminiApiBase: env('GEMINI_API_BASE', 'https://generativelanguage.googleapis.com/v1beta'),
  consultantTimeoutMs: int('CONSULTANT_TIMEOUT_MS', 45000),
  // V2: супутник
  stacUrl: env('STAC_URL', 'https://earth-search.aws.element84.com/v1'),
  satelliteEnabled: bool('SATELLITE_ENABLED', env('NODE_ENV') !== 'test'),
  satelliteMaxCloud: num('SATELLITE_MAX_CLOUD', 70, 5, 100),
  satelliteLookbackDays: int('SATELLITE_LOOKBACK_DAYS', 45),
  satelliteMaxScenes: int('SATELLITE_MAX_SCENES', 3),
  satelliteCooldownMin: num('SATELLITE_COOLDOWN_MIN', 10, 0, 1440),
  // V2: MFA
  mfaIssuer: env('MFA_ISSUER', 'RODIVA'),
  mfaRequired: bool('MFA_REQUIRED', false),
  appSecret: env('APP_SECRET', 'dev-only-secret-change-me'),
  // Перший запуск без демо-даних: код для майстра налаштування (якщо не задано — генерується під час старту)
  setupToken: env('SETUP_TOKEN', ''),
  // Ключ Google Maps Platform (Map Tiles API) за замовчуванням; адміністратор може задати власний у налаштуваннях
  googleMapsKey: env('GOOGLE_MAPS_API_KEY', ''),
  // Доступ з телефонів у локальній мережі (лаунчер у режимі LAN): HTTPS із власним CA RODIVA
  tlsPort: Number(env('TLS_PORT', '0')) || 0,
  tlsHost: env('TLS_HOST', '0.0.0.0'),
  tlsCertFile: env('TLS_CERT_FILE', ''),
  tlsKeyFile: env('TLS_KEY_FILE', ''),
  tlsCaFile: env('TLS_CA_FILE', ''),
  /** Адреси для телефонів (через кому), наприклад https://192.168.1.20:8443 — для підказок і обмежень ключа Google */
  lanUrls: env('LAN_URLS', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
};

export function isProduction(): boolean {
  return config.env === 'production';
}
