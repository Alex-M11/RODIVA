// Політика коледжу, яку задає адміністратор («Адміністрування → Налаштування коледжу»):
//  - паролі: мінімальна довжина (типово 4 — на вибір коледжу) і тимчасове блокування акаунта після серії
//    невдалих входів (від підбору пароля);
//  - листи адміністраторам про нові запити на доступ (типово — так, якщо налаштовано пошту SMTP_URL);
//  - захист персональних даних: хто володілець і відповідальна особа, контакти, строки зберігання — показуються
//    в політиці конфіденційності (Закон України «Про захист персональних даних», ст. 12).
import { query, type Queryable } from '../../db/pool.js';
import { PASSWORD_MIN, passwordProblem } from '../../../../shared/src/validation.js';

export interface PasswordPolicy {
  /** мінімальна довжина пароля, 4–64 */
  min: number;
  /** після скількох невдалих спроб поспіль акаунт блокується, 3–50 (0 — не блокувати) */
  lockAttempts: number;
  /** на скільки хвилин, 1–1440 */
  lockMinutes: number;
  /** заборонити найпоширеніші паролі (1234, qwerty, password…); типово — ні */
  blockCommon: boolean;
}

export interface PrivacyInfo {
  controller: string | null;
  officer: string | null;
  contact: string | null;
  address: string | null;
  retention: string | null;
}

export const POLICY_DEFAULTS: PasswordPolicy = { min: PASSWORD_MIN, lockAttempts: 10, lockMinutes: 15, blockCommon: false };

const KEYS = {
  min: 'security.password_min',
  lockAttempts: 'security.lock_attempts',
  lockMinutes: 'security.lock_minutes',
  blockCommon: 'security.block_common',
  controller: 'privacy.controller',
  officer: 'privacy.officer',
  contact: 'privacy.contact',
  address: 'privacy.address',
  retention: 'privacy.retention',
  accessEmails: 'access.notify_email'
} as const;

let cache: { at: number; policy: PasswordPolicy } | null = null;

export function clearPolicyCache(): void {
  cache = null;
}

async function settings(keys: string[], db?: Queryable): Promise<Map<string, string>> {
  const rows = await query<{ key: string; value: string }>(`SELECT key, value FROM app_settings WHERE key IN (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, keys, db);
  return new Map(rows.map((r) => [r.key, r.value]));
}

const int = (v: string | undefined, def: number, min: number, max: number): number => {
  const n = v === undefined ? NaN : Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
};

/** Чинна політика паролів (кеш на 10 с — перевіряється під час кожного входу). */
export async function passwordPolicy(): Promise<PasswordPolicy> {
  if (cache && Date.now() - cache.at < 10_000) return cache.policy;
  const s = await settings([KEYS.min, KEYS.lockAttempts, KEYS.lockMinutes, KEYS.blockCommon]);
  const policy = {
    min: int(s.get(KEYS.min), POLICY_DEFAULTS.min, 4, 64),
    lockAttempts: int(s.get(KEYS.lockAttempts), POLICY_DEFAULTS.lockAttempts, 0, 50),
    lockMinutes: int(s.get(KEYS.lockMinutes), POLICY_DEFAULTS.lockMinutes, 1, 1440),
    blockCommon: s.get(KEYS.blockCommon) === 'true'
  };
  cache = { at: Date.now(), policy };
  return policy;
}

export async function privacyInfo(): Promise<PrivacyInfo> {
  const s = await settings([KEYS.controller, KEYS.officer, KEYS.contact, KEYS.address, KEYS.retention, 'org.name']);
  return {
    controller: s.get(KEYS.controller) ?? s.get('org.name') ?? null,
    officer: s.get(KEYS.officer) ?? null,
    contact: s.get(KEYS.contact) ?? null,
    address: s.get(KEYS.address) ?? null,
    retention: s.get(KEYS.retention) ?? null
  };
}

/** Чи надсилати адміністраторам лист про кожен новий запит на доступ (типово — так). */
export async function accessEmails(db?: Queryable): Promise<boolean> {
  return (await settings([KEYS.accessEmails], db)).get(KEYS.accessEmails) !== 'false';
}

export async function saveAccessEmails(db: Queryable, on: boolean): Promise<void> {
  await put(db, KEYS.accessEmails, on ? null : 'false');
}

async function put(db: Queryable, key: string, value: string | null): Promise<void> {
  if (value === null || value === '') await query('DELETE FROM app_settings WHERE key = $1', [key], db);
  else await query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value], db);
}

export async function savePasswordPolicy(db: Queryable, p: Partial<PasswordPolicy>): Promise<void> {
  if (p.min !== undefined) await put(db, KEYS.min, String(p.min));
  if (p.lockAttempts !== undefined) await put(db, KEYS.lockAttempts, String(p.lockAttempts));
  if (p.lockMinutes !== undefined) await put(db, KEYS.lockMinutes, String(p.lockMinutes));
  if (p.blockCommon !== undefined) await put(db, KEYS.blockCommon, p.blockCommon ? 'true' : null);
  cache = null;
}

export async function savePrivacyInfo(db: Queryable, p: Partial<PrivacyInfo>): Promise<void> {
  for (const k of ['controller', 'officer', 'contact', 'address', 'retention'] as const) {
    if (p[k] !== undefined) await put(db, KEYS[k], p[k]?.trim() || null);
  }
}

/** Перевірка нового пароля за політикою коледжу; текст помилки — для користувача. */
export async function newPasswordProblem(pw: string): Promise<string | null> {
  const p = await passwordPolicy();
  return passwordProblem(pw, undefined, p.min, p.blockCommon);
}
