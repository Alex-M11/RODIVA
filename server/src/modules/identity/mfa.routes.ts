// Двофакторна автентифікація TOTP для високих ролей (ТЗ §15.2, Додаток Г): підключення застосунку-
// автентифікатора (QR), коди відновлення, підтвердження входу, вимкнення з паролем і кодом.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../../config.js';
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { HttpError, Router, me, tooMany, type Ctx } from '../../http/core.js';
import { limiters } from '../../http/rate-limit.js';
import { v } from '../../../../shared/src/validation.js';
import { MFA_ROLES } from '../../../../shared/src/domain.js';
import {
  base32Encode, formatRecoveryCode, normalizeRecoveryCode, otpauthUri, verifyTotp
} from '../../../../shared/src/totp.js';
import { audit } from '../audit/audit.js';
import { profile } from './auth.routes.js';
import { verifyPassword } from './passwords.js';
import { openSecret, sealSecret } from './secretbox.js';

interface MfaRow {
  id: string;
  email: string;
  role: string;
  password_hash: string;
  mfa_secret_enc: string | null;
  mfa_pending_enc: string | null;
  mfa_enabled_at: Date | null;
  mfa_recovery: Array<{ hash: string; used_at: string | null }>;
  mfa_last_step: number | null;
}

const RECOVERY_COUNT = 10;

async function row(userId: string): Promise<MfaRow> {
  const r = await one<MfaRow>(
    'SELECT id, email, role, password_hash, mfa_secret_enc, mfa_pending_enc, mfa_enabled_at, mfa_recovery, mfa_last_step FROM users WHERE id = $1',
    [userId]
  );
  if (!r) throw new HttpError(401, 'Увійдіть, щоб продовжити', 'unauthorized');
  return r;
}

const hashCode = (c: string) => createHash('sha256').update(`rodiva-recovery:${normalizeRecoveryCode(c)}`).digest('hex');

function newRecoveryCodes(): { codes: string[]; stored: Array<{ hash: string; used_at: null }> } {
  const codes = Array.from({ length: RECOVERY_COUNT }, () => formatRecoveryCode(randomBytes(8)));
  return { codes, stored: codes.map((c) => ({ hash: hashCode(c), used_at: null })) };
}

function secretOf(sealed: string): Buffer {
  try {
    return openSecret(sealed);
  } catch {
    throw new HttpError(409, 'Ключ двофакторного входу недійсний (змінено секрет сервера). Попросіть адміністратора скинути двофакторний вхід.', 'mfa_key_invalid');
  }
}

/** Перевірка коду: TOTP (без повторного використання кроку) або невикористаний код відновлення. */
async function checkCode(u: MfaRow, code: string): Promise<{ ok: boolean; kind?: 'totp' | 'recovery'; step?: number; recovery?: MfaRow['mfa_recovery'] }> {
  if (!u.mfa_secret_enc) return { ok: false };
  const c = code.trim();
  if (/^\d{6}$/.test(c.replace(/\s/g, ''))) {
    const step = verifyTotp(secretOf(u.mfa_secret_enc), c, Date.now(), { window: 1, lastStep: u.mfa_last_step });
    return step === null ? { ok: false } : { ok: true, kind: 'totp', step };
  }
  const h = Buffer.from(hashCode(c));
  const list = u.mfa_recovery ?? [];
  const idx = list.findIndex((x) => !x.used_at && x.hash.length === h.length && timingSafeEqual(Buffer.from(x.hash), h));
  if (idx < 0) return { ok: false };
  const recovery = list.map((x, i) => (i === idx ? { ...x, used_at: new Date().toISOString() } : x));
  return { ok: true, kind: 'recovery', recovery };
}

/**
 * Перевірити й погасити код атомарно (в одній транзакції): рядок користувача блокується, код перевіряється на
 * свіжих даних, крок TOTP записується лише якщо він новіший за останній використаний, код відновлення
 * позначається використаним. З кількох одночасних запитів з тим самим кодом пройде лише один.
 */
async function consumeCode(db: Queryable, userId: string, code: string, opts: { totpOnly?: boolean } = {}) {
  const u = await one<MfaRow>(
    'SELECT id, email, role, password_hash, mfa_secret_enc, mfa_pending_enc, mfa_enabled_at, mfa_recovery, mfa_last_step FROM users WHERE id = $1 FOR UPDATE',
    [userId],
    db
  );
  if (!u) throw new HttpError(401, 'Увійдіть, щоб продовжити', 'unauthorized');
  if (!u.mfa_enabled_at) throw new HttpError(409, 'Двофакторний вхід не ввімкнено', 'mfa_disabled');
  const r = await checkCode(u, code);
  if (!r.ok || (opts.totpOnly && r.kind !== 'totp')) return { u, r: { ok: false as const } };
  if (r.kind === 'totp') {
    const won = await one('UPDATE users SET mfa_last_step = $2 WHERE id = $1 AND (mfa_last_step IS NULL OR mfa_last_step < $2) RETURNING id', [userId, r.step], db);
    if (!won) return { u, r: { ok: false as const } };
  } else {
    await query('UPDATE users SET mfa_recovery = $2 WHERE id = $1', [userId, JSON.stringify(r.recovery)], db);
  }
  return { u, r };
}

function rateLimit(userId: string): void {
  const k = `mfa:${userId}`;
  if (!limiters.mfa.hit(k)) throw tooMany('Забагато спроб коду. Зачекайте хвилину.', limiters.mfa.retryAfterSec(k));
}

async function status(ctx: Ctx) {
  const u = await row(me(ctx).id);
  return {
    enabled: Boolean(u.mfa_enabled_at),
    enabled_at: u.mfa_enabled_at,
    pending: Boolean(u.mfa_pending_enc),
    recovery_left: (u.mfa_recovery ?? []).filter((x) => !x.used_at).length,
    recommended: MFA_ROLES.includes(u.role as never),
    required: config.mfaRequired && u.role === 'admin'
  };
}

const PasswordBody = v.object({ password: v.string({ min: 1, max: 200, trim: false }) });

/** Крок 1: новий секрет (ще не активний) → QR / ключ для застосунку. */
async function setup(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(PasswordBody);
  rateLimit(user.id);
  const u = await row(user.id);
  if (u.mfa_enabled_at) throw new HttpError(409, 'Двофакторний вхід уже ввімкнено', 'mfa_enabled');
  if (!(await verifyPassword(b.password, u.password_hash))) throw new HttpError(403, 'Неправильний пароль', 'password');
  const secret = randomBytes(20);
  const started = await one('UPDATE users SET mfa_pending_enc = $2, updated_at = now() WHERE id = $1 AND mfa_enabled_at IS NULL RETURNING id', [u.id, sealSecret(secret)]);
  if (!started) throw new HttpError(409, 'Двофакторний вхід уже ввімкнено', 'mfa_enabled');
  await audit(getPool(), ctx, { action: 'mfa.setup_started', objectType: 'user', objectId: u.id });
  const b32 = base32Encode(secret);
  return { secret: b32.replace(/(.{4})/g, '$1 ').trim(), otpauth_uri: otpauthUri(b32, u.email, config.mfaIssuer), issuer: config.mfaIssuer, account: u.email };
}

const CodeBody = v.object({ code: v.string({ min: 6, max: 20 }) });

/** Крок 2: код із застосунку підтверджує, що ключ збережено → вмикаємо, видаємо коди відновлення. */
async function enable(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(CodeBody);
  rateLimit(user.id);
  const rc = newRecoveryCodes();
  // усе — під блокуванням рядка: перевіряється й активується САМЕ той тимчасовий ключ, за яким звірено код
  // (повторне «почати налаштування» в іншій вкладці не підмінить його), і лише один раз (друга одночасна
  // активація не перезапише коди відновлення)
  await tx(async (db) => {
    const u = await one<MfaRow>(
      'SELECT id, email, role, password_hash, mfa_secret_enc, mfa_pending_enc, mfa_enabled_at, mfa_recovery, mfa_last_step FROM users WHERE id = $1 FOR UPDATE',
      [user.id],
      db
    );
    if (!u) throw new HttpError(401, 'Увійдіть, щоб продовжити', 'unauthorized');
    if (u.mfa_enabled_at) throw new HttpError(409, 'Двофакторний вхід уже ввімкнено', 'mfa_enabled');
    if (!u.mfa_pending_enc) throw new HttpError(409, 'Спершу почніть налаштування', 'mfa_not_started');
    const pending = u.mfa_pending_enc;
    const step = verifyTotp(secretOf(pending), b.code, Date.now(), { window: 1 });
    if (step === null) throw new HttpError(422, 'Код не підходить. Перевірте час на телефоні й введіть свіжий код.', 'mfa_code');
    const won = await one(
      `UPDATE users SET mfa_secret_enc = $4, mfa_pending_enc = NULL, mfa_enabled_at = now(), mfa_recovery = $2, mfa_last_step = $3, updated_at = now()
       WHERE id = $1 AND mfa_enabled_at IS NULL AND mfa_pending_enc = $4 RETURNING id`,
      [u.id, JSON.stringify(rc.stored), step, pending],
      db
    );
    if (!won) throw new HttpError(409, 'Налаштування змінилося в іншому вікні. Почніть знову.', 'mfa_changed');
    await query('UPDATE sessions SET mfa_verified_at = now() WHERE id = $1', [user.sessionId], db);
    await audit(db, ctx, { action: 'mfa.enabled', objectType: 'user', objectId: u.id });
  });
  return { enabled: true, recovery_codes: rc.codes };
}

/** Підтвердження входу кодом (сесія стає «перевіреною»). */
async function verify(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(CodeBody);
  rateLimit(user.id);
  const done = await tx(async (db) => {
    const { u, r } = await consumeCode(db, user.id, b.code);
    if (!r.ok) return null;
    await query('UPDATE sessions SET mfa_verified_at = now() WHERE id = $1', [user.sessionId], db);
    await audit(db, ctx, { action: 'mfa.verified', objectType: 'user', objectId: u.id, after: { method: r.kind } });
    return { u, r };
  });
  if (!done) {
    await audit(getPool(), ctx, { action: 'mfa.verify_failed', objectType: 'user', objectId: user.id });
    throw new HttpError(422, 'Код не підходить. Введіть свіжий код із застосунку або невикористаний код відновлення.', 'mfa_code');
  }
  const { u, r } = done;
  limiters.mfa.reset(`mfa:${user.id}`);
  const p = await profile(u.id, user.sessionId);
  return r.kind === 'recovery' ? { ...p, recovery_left: (r.recovery ?? []).filter((x) => !x.used_at).length } : p;
}

const DisableBody = v.object({ password: v.string({ min: 1, max: 200, trim: false }), code: v.string({ min: 6, max: 20 }) });

async function disable(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(DisableBody);
  rateLimit(user.id);
  const u = await row(user.id);
  if (!u.mfa_enabled_at) throw new HttpError(409, 'Двофакторний вхід не ввімкнено', 'mfa_disabled');
  if (config.mfaRequired && u.role === 'admin') throw new HttpError(403, 'Для адміністратора двофакторний вхід обов’язковий', 'mfa_required_role');
  if (!(await verifyPassword(b.password, u.password_hash))) throw new HttpError(403, 'Неправильний пароль', 'password');
  const ok = await tx(async (db) => {
    if (!(await consumeCode(db, u.id, b.code)).r.ok) return false;
    await query(`UPDATE users SET mfa_secret_enc = NULL, mfa_pending_enc = NULL, mfa_enabled_at = NULL, mfa_recovery = '[]', mfa_last_step = NULL, updated_at = now() WHERE id = $1`, [u.id], db);
    return true;
  });
  if (!ok) throw new HttpError(422, 'Код не підходить', 'mfa_code');
  await audit(getPool(), ctx, { action: 'mfa.disabled', objectType: 'user', objectId: u.id });
  return { enabled: false };
}

async function regenerate(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(CodeBody);
  rateLimit(user.id);
  const u = await row(user.id);
  if (!u.mfa_enabled_at) throw new HttpError(409, 'Двофакторний вхід не ввімкнено', 'mfa_disabled');
  const rc = newRecoveryCodes();
  const ok = await tx(async (db) => {
    if (!(await consumeCode(db, u.id, b.code, { totpOnly: true })).r.ok) return false;
    await query('UPDATE users SET mfa_recovery = $2 WHERE id = $1', [u.id, JSON.stringify(rc.stored)], db);
    return true;
  });
  if (!ok) throw new HttpError(422, 'Введіть свіжий код із застосунку-автентифікатора', 'mfa_code');
  await audit(getPool(), ctx, { action: 'mfa.recovery_regenerated', objectType: 'user', objectId: u.id });
  return { recovery_codes: rc.codes };
}

export function registerMfaRoutes(r: Router): void {
  r.get('/api/v1/me/mfa', status, { auth: true, skipMfa: true });
  r.post('/api/v1/me/mfa/setup', setup, { auth: true, skipMfa: true });
  r.post('/api/v1/me/mfa/enable', enable, { auth: true, skipMfa: true });
  // підтвердження входу кодом дозволене й до обов’язкової зміни пароля (вона потребує підтвердженої сесії)
  r.post('/api/v1/auth/mfa/verify', verify, { auth: true, skipMfa: true, allowPasswordChange: true });
  r.post('/api/v1/me/mfa/disable', disable, { auth: true });
  r.post('/api/v1/me/mfa/recovery-codes', regenerate, { auth: true });
}
