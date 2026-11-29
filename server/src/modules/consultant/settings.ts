// Налаштування ШІ-консультанта: у app_settings (ключ доступу — зашифрований AES-256-GCM ключем з APP_SECRET),
// інакше — змінні середовища. Ключ ніколи не повертається в браузер: лише «задано» і маска.
import { config } from '../../config.js';
import { getPool, query, type Queryable } from '../../db/pool.js';
import { CONSULTANT_LIMITS, DEFAULT_GEMINI_MODEL, type ConsultantProvider } from '../../../../shared/src/consultant.js';
import { openSecret, sealSecret } from '../identity/secretbox.js';

export interface ConsultantSettings {
  provider: ConsultantProvider;
  model: string;
  baseUrl: string | null;
  key: string | null;
  keySource: 'settings' | 'env' | null;
  /** ключ у базі є, але не розшифровується (APP_SECRET змінено) */
  keyUnreadable: boolean;
  audience: 'all' | 'staff';
  studentDaily: number;
  staffDaily: number;
  /** розпізнавання фото ШІ-сканером через ту саму модель Gemini */
  photos: boolean;
  /** адміністратор підтвердив, що всім користувачам-студентам виповнилося 18 (умови Gemini API) */
  adultsConfirmed: boolean;
}

export const SETTING_KEYS = {
  provider: 'consultant.provider',
  model: 'consultant.model',
  baseUrl: 'consultant.base_url',
  key: 'consultant.key',
  audience: 'consultant.audience',
  studentDaily: 'consultant.student_daily',
  staffDaily: 'consultant.staff_daily',
  photos: 'consultant.photos',
  adults: 'consultant.adults_confirmed'
} as const;

/** Консультант працює лише з сервером: в автономній версії (файл у браузері) ключ довелося б віддати браузеру. */
export const consultantHere = (): boolean => config.env !== 'standalone';

const asProvider = (s: string | null | undefined): ConsultantProvider | null => (s === 'off' || s === 'gemini' || s === 'openai' ? s : null);

export async function loadConsultant(db: Queryable = getPool()): Promise<ConsultantSettings> {
  const keys = Object.values(SETTING_KEYS);
  const rows = await query<{ key: string; value: string }>(`SELECT key, value FROM app_settings WHERE key IN (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, keys, db);
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const provider = consultantHere() ? asProvider(m.get(SETTING_KEYS.provider)) ?? asProvider(config.consultantProvider) ?? 'off' : 'off';
  let key: string | null = null;
  let keySource: ConsultantSettings['keySource'] = null;
  let keyUnreadable = false;
  const sealed = m.get(SETTING_KEYS.key);
  if (sealed) {
    try {
      key = openSecret(sealed).toString('utf8');
      keySource = 'settings';
    } catch {
      keyUnreadable = true;
    }
  }
  if (!key && config.consultantApiKey) {
    key = config.consultantApiKey;
    keySource = 'env';
  }
  const num = (k: string, d: number) => {
    const n = Number(m.get(k));
    return Number.isInteger(n) && n >= 0 && n <= 10000 ? n : d;
  };
  return {
    provider,
    model: m.get(SETTING_KEYS.model) || config.consultantModel || (provider === 'gemini' ? DEFAULT_GEMINI_MODEL : ''),
    baseUrl: m.get(SETTING_KEYS.baseUrl) || config.consultantBaseUrl || null,
    key,
    keySource,
    keyUnreadable,
    // типово — лише персонал: умови Gemini API не дозволяють користувачів до 18 років, а студенти коледжу бувають неповнолітні
    audience: m.get(SETTING_KEYS.audience) === 'all' ? 'all' : 'staff',
    studentDaily: num(SETTING_KEYS.studentDaily, CONSULTANT_LIMITS.studentDaily),
    staffDaily: num(SETTING_KEYS.staffDaily, CONSULTANT_LIMITS.staffDaily),
    photos: m.get(SETTING_KEYS.photos) === 'on',
    adultsConfirmed: m.get(SETTING_KEYS.adults) === 'yes'
  };
}

export async function putSetting(db: Queryable, key: string, value: string | null): Promise<void> {
  if (value === null) await query('DELETE FROM app_settings WHERE key = $1', [key], db);
  else await query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value], db);
}

export const sealKey = (plain: string): string => sealSecret(Buffer.from(plain, 'utf8'));

export const maskSecret = (k: string): string => (k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : '••••');

/** Адреса власного сервера моделі: лише http(s), без логіна й пароля в адресі, без параметрів. */
export function normalizeBaseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password || u.search || u.hash) return null;
  // власна модель може бути в мережі коледжу (Ollama), але не служба метаданих хмари (SSRF до ключів хостингу)
  const h = u.hostname.toLowerCase();
  if (/^169\.254\./.test(h) || /^\[?fe80:/.test(h) || h === 'metadata' || h.endsWith('.internal')) return null;
  return u.toString().replace(/\/+$/, '');
}

/** Чи може цей користувач працювати з консультантом (і з Gemini у ШІ-сканері). */
export function consultantAllowed(s: ConsultantSettings, role: string): boolean {
  const staff = role !== 'student';
  if (staff) return true;
  if (s.audience !== 'all') return false;
  // хмарна модель Google — лише для повнолітніх (Gemini API Additional Terms); власна модель коледжу — без обмеження
  return s.provider !== 'gemini' || s.adultsConfirmed;
}
