// Акаунт: запит на доступ зі згодою (роль призначає адміністратор), вхід/вихід, профіль, сесії (віддалений вихід),
// зміна email і пароля, відновлення пароля, права користувача щодо даних (ТЗ §13–15, §14.3).
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.js';
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { HttpError, Router, conflict, created, me, notFound, tooMany, unauthorized, unprocessable, type Ctx } from '../../http/core.js';
import { clearFailures, limiters, lockedFor, registerFailure } from '../../http/rate-limit.js';
import { accessEmails, newPasswordProblem, passwordPolicy } from '../settings/policy.js';
import { sendAccessRequestEmail } from '../channels/email.js';
import { v, passwordProblem, isPublishedPassword } from '../../../../shared/src/validation.js';
import { ROLE_TEXT, MFA_ROLES } from '../../../../shared/src/domain.js';
import { notifyUsers } from '../notifications/notify.js';
import { deviceLabel } from '../channels/channels.routes.js';
import { audit } from '../audit/audit.js';
import { dummyVerify, hashPassword, verifyPassword } from './passwords.js';
import { createSession, revokeAllForUser, revokeSession, SESSION_COOKIE, hashToken } from './sessions.js';

export const CONSENT_VERSION = '2026-10-01';

const registerSchema = v.object({
  email: v.email(),
  password: v.string({ min: 1, max: 200, trim: false }),
  display_name: v.string({ min: 2, max: 80 }),
  study_year: v.optional(v.number({ int: true, min: 1, max: 6 })),
  consent: v.literal(true),
  join_code: v.optional(v.string({ min: 6, max: 12, pattern: /^[A-Za-z0-9]+$/, patternMessage: 'Код групи — лише латинські літери й цифри' })),
  // хто я: «студент групи АГ-31», «викладач агрохімії» — підказка адміністратору, яку роль призначити
  note: v.optional(v.string({ max: 500 })),
  // пастка для ботів: поле приховане від людей (і від читачів екрана), боти заповнюють усі поля
  website: v.optional(v.string({ max: 300 }))
});

/** Скільки запитів на доступ може чекати розгляду одночасно: більше — масова реєстрація ботами. */
const MAX_PENDING_REQUESTS = 300;
const REQUEST_SENT = 'Запит надіслано адміністратору. Коли він призначить вам роль, увійдіть зі своїм email і паролем.';

const loginSchema = v.object({
  email: v.string({ min: 3, max: 254 }),
  password: v.string({ min: 1, max: 200, trim: false })
});

export function cookieOpts(maxAgeSec: number) {
  return { httpOnly: true, sameSite: 'Lax' as const, maxAgeSec, path: '/' };
}

export async function profile(userId: string, sessionId?: string) {
  const u = await one(
    `SELECT id, email, display_name, role, status, study_year, consent_version, consent_at, photo_training_consent,
            locale, last_login_at, created_at, mfa_enabled_at, password_is_default, password_must_change
       FROM users WHERE id = $1`,
    [userId]
  );
  if (!u) throw notFound();
  const groups = await query(
    `SELECT g.id, g.name, g.join_code, g.farm_id, g.teacher_id, (g.teacher_id = $1) AS is_teacher
       FROM groups g LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = $1
      WHERE g.archived_at IS NULL AND (gm.user_id IS NOT NULL OR g.teacher_id = $1)
      ORDER BY g.name`,
    [userId]
  );
  const farms = await query(
    `SELECT DISTINCT f.id, f.name, f.type, f.timezone, f.center_lat, f.center_lon FROM farms f
      WHERE f.id IN (SELECT farm_id FROM farm_members WHERE user_id = $1)
         OR f.id IN (SELECT g.farm_id FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.user_id = $1)
         OR (f.type = 'virtual' AND f.created_by = $1)
         OR $2 = 'admin'
      ORDER BY f.name`,
    [userId, u.role]
  );
  let mfaVerified = false;
  if (sessionId) {
    const s = await one('SELECT mfa_verified_at FROM sessions WHERE id = $1', [sessionId]);
    mfaVerified = Boolean(s?.mfa_verified_at);
  }
  return {
    user: {
      id: u.id,
      email: u.email,
      display_name: u.display_name,
      role: u.role,
      role_text: ROLE_TEXT[u.role as keyof typeof ROLE_TEXT],
      study_year: u.study_year,
      consent_version: u.consent_version,
      consent_at: u.consent_at,
      photo_training_consent: u.photo_training_consent,
      created_at: u.created_at,
      last_login_at: u.last_login_at,
      mfa_enabled: Boolean(u.mfa_enabled_at),
      password_default: Boolean(u.password_is_default),
      must_change_password: Boolean(u.password_must_change),
      mfa_verified: mfaVerified,
      mfa_recommended: MFA_ROLES.includes(u.role) && !u.mfa_enabled_at,
      mfa_required: config.mfaRequired && u.role === 'admin'
    },
    groups,
    farms,
    server_time: new Date().toISOString()
  };
}

export async function joinGroupByCode(db: Parameters<typeof query>[2], userId: string, code: string): Promise<{ id: string; name: string }> {
  const g = await one<{ id: string; name: string }>('SELECT id, name FROM groups WHERE join_code = $1 AND archived_at IS NULL', [code.toUpperCase()], db);
  if (!g) throw unprocessable('Групу з таким кодом не знайдено. Перевірте код у викладача.');
  await query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [g.id, userId], db);
  return g;
}

/**
 * Запит на доступ. Новий користувач указує ім'я, email і власний пароль, але акаунта ще не отримує:
 * роль (студент, викладач, адміністратор…) призначає адміністратор у «Адміністрування → Користувачі».
 * Після підтвердження людина входить зі своїм паролем.
 */
/** Лист кожному активному адміністраторові (після фіксації запиту; відповідь людині не чекає на пошту). */
async function emailAdminsAboutRequest(a: { name: string; email: string; note: string | null }): Promise<void> {
  try {
    if (!(await accessEmails())) return;
    // хвиля запитів (боти) не перетворюється на хвилю листів: понад ліміт — лише сповіщення в RODIVA
    if (!limiters.accessMail.hit('all')) return;
    const admins = await query<{ email: string; display_name: string }>("SELECT email, display_name FROM users WHERE role = 'admin' AND status = 'active'");
    for (const admin of admins) {
      const r = await sendAccessRequestEmail(admin.email, admin.display_name, a);
      if (!r.ok && !r.skipped) console.error(`[email] лист про запит на доступ для ${admin.email} не надіслано: ${r.error}`);
    }
  } catch (e) {
    console.error('[email] запит на доступ:', (e as Error).message);
  }
}

async function register(ctx: Ctx) {
  if (!limiters.register.hit(`ip:${ctx.ip}`)) throw tooMany('Забагато запитів з цієї адреси. Спробуйте пізніше.');
  const body = await ctx.body(registerSchema);
  // бот заповнив приховане поле: відповідаємо як зазвичай, але нічого не зберігаємо й нікого не турбуємо
  if (body.website?.trim()) {
    await audit(getPool(), ctx, { action: 'access.bot_blocked', objectType: 'access_request', after: { email: body.email } }, null);
    return created({ ok: true, message: REQUEST_SENT });
  }
  if (!limiters.registerEmail.hit(body.email.trim().toLowerCase())) {
    throw tooMany('Забагато запитів з цим email. Спробуйте пізніше.');
  }
  if ((await one<{ n: number }>("SELECT count(*)::int AS n FROM access_requests WHERE status = 'pending'"))!.n >= MAX_PENDING_REQUESTS) {
    throw tooMany('Зараз забагато запитів очікує розгляду. Спробуйте пізніше або зверніться до адміністратора коледжу.');
  }
  if ((await one<{ n: number }>('SELECT count(*)::int AS n FROM users'))!.n === 0) {
    throw conflict('RODIVA ще не налаштовано: спершу адміністратор проходить перше налаштування.');
  }
  const pwProblem = await newPasswordProblem(body.password);
  if (pwProblem) throw unprocessable(pwProblem, [{ path: 'password', message: pwProblem }]);
  const hash = await hashPassword(body.password);
  const request = await tx(async (db) => {
    if (await one('SELECT 1 FROM users WHERE lower(email) = $1', [body.email], db)) {
      throw conflict('Акаунт з таким email уже існує. Увійдіть або відновіть пароль.');
    }
    if (await one("SELECT 1 FROM access_requests WHERE lower(email) = $1 AND status = 'pending'", [body.email], db)) {
      throw conflict('Запит з цим email уже надіслано. Дочекайтеся, поки адміністратор його розгляне.');
    }
    if (body.join_code && !(await one('SELECT 1 FROM groups WHERE join_code = $1 AND archived_at IS NULL', [body.join_code.toUpperCase()], db))) {
      throw unprocessable('Групу з таким кодом не знайдено. Перевірте код у викладача або залиште поле порожнім.', [{ path: 'join_code', message: 'Групу не знайдено' }]);
    }
    const r = await one<{ id: string }>(
      `INSERT INTO access_requests (email, display_name, password_hash, study_year, join_code, note, consent_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [body.email, body.display_name, hash, body.study_year ?? null, body.join_code?.toUpperCase() ?? null, body.note?.trim() || null, CONSENT_VERSION],
      db
    );
    const admins = await query<{ id: string }>("SELECT id FROM users WHERE role = 'admin' AND status = 'active'", [], db);
    await notifyUsers(db, admins.map((a) => a.id), {
      category: 'system',
      type: 'access_request',
      title: 'Новий запит на доступ',
      body: `${body.display_name} (${body.email}) просить доступ до RODIVA. Призначте роль або відхиліть запит.`,
      link: '/admin?tab=users',
      dedupeKey: `access_request:${r!.id}`
    });
    await audit(db, ctx, { action: 'access.request', objectType: 'access_request', objectId: r!.id, after: { email: body.email, join_code: body.join_code ?? null, consent_version: CONSENT_VERSION } }, null);
    return r!;
  });
  void emailAdminsAboutRequest({ name: body.display_name, email: body.email, note: body.note?.trim() || null });
  return created({
    ok: true,
    status: 'pending',
    request_id: request.id,
    message: REQUEST_SENT
  });
}

async function login(ctx: Ctx) {
  const body = await ctx.body(loginSchema);
  const email = body.email.trim().toLowerCase();
  const ipKey = `ip:${ctx.ip}`;
  const accKey = `acc:${email}`;
  if (!limiters.loginIp.hit(ipKey)) throw tooMany(undefined, limiters.loginIp.retryAfterSec(ipKey));
  if (limiters.loginFailIp.full(ipKey)) throw tooMany('Забагато невдалих спроб входу з цієї мережі. Зачекайте хвилину.', limiters.loginFailIp.retryAfterSec(ipKey));
  if (!limiters.loginAccount.hit(accKey)) {
    await audit(getPool(), ctx, { action: 'auth.login_rate_limited', objectType: 'user', objectId: null, after: { email } }, null);
    throw tooMany('Забагато невдалих спроб входу. Зачекайте хвилину.', limiters.loginAccount.retryAfterSec(accKey));
  }
  const locked = lockedFor(email);
  if (locked) {
    throw new HttpError(429, `Акаунт тимчасово заблоковано після багатьох невдалих спроб входу. Спробуйте через ${Math.ceil(locked / 60)} хв або попросіть адміністратора задати новий пароль.`, 'account_locked', { retry_after: locked });
  }
  const policy = await passwordPolicy();
  // невдала спроба: лічильник для тимчасового блокування (і невідомих email — щоб не видавати, які акаунти є)
  const failed = async (userId: string | null) => {
    limiters.loginFailIp.hit(ipKey);
    if (registerFailure(email, policy.lockAttempts, policy.lockMinutes)) {
      await audit(getPool(), ctx, { action: 'auth.account_locked', objectType: 'user', objectId: userId, after: { email, attempts: policy.lockAttempts, minutes: policy.lockMinutes } }, null);
    }
  };
  const u = await one<{ id: string; role: any; status: string; password_hash: string; mfa_enabled_at: string | null }>(
    'SELECT id, role, status, password_hash, mfa_enabled_at FROM users WHERE lower(email) = $1',
    [email]
  );
  if (!u) {
    // акаунта ще немає — можливо, є запит на доступ (пояснюємо лише тому, хто знає пароль із запиту)
    const req = await one<{ status: string; password_hash: string; decision_note: string | null }>(
      "SELECT status, password_hash, decision_note FROM access_requests WHERE lower(email) = $1 AND status <> 'approved' ORDER BY created_at DESC LIMIT 1",
      [email]
    );
    if (req && (await verifyPassword(body.password, req.password_hash))) {
      await audit(getPool(), ctx, { action: 'auth.login_failed', objectType: 'user', after: { email, reason: `access_${req.status}` } }, null);
      if (req.status === 'pending') throw new HttpError(403, 'Ваш запит на доступ ще розглядає адміністратор. Увійдіть, коли він призначить вам роль.', 'access_pending');
      throw new HttpError(403, `Адміністратор відхилив запит на доступ${req.decision_note ? `: ${req.decision_note}` : ''}. Зверніться до адміністратора коледжу.`, 'access_rejected');
    }
    if (!req) await dummyVerify(body.password);
    await audit(getPool(), ctx, { action: 'auth.login_failed', objectType: 'user', after: { email, reason: 'unknown_email' } }, null);
    await failed(null);
    throw unauthorized('Неправильний email або пароль');
  }
  const ok = await verifyPassword(body.password, u.password_hash);
  if (!ok || u.status !== 'active') {
    await audit(getPool(), ctx, { action: 'auth.login_failed', objectType: 'user', objectId: u.id, after: { reason: ok ? 'blocked' : 'password' } }, { id: u.id, role: u.role });
    if (ok && u.status !== 'active') throw new HttpError(403, 'Акаунт заблоковано. Зверніться до адміністратора.', 'blocked');
    await failed(u.id);
    throw unauthorized('Неправильний email або пароль');
  }
  // Опублікований пароль (Pole-2026-ADMIN тощо) на сервері діє лише в сесії, яку відкрив сам майстер першого
  // налаштування, — там людина одразу задає власний. Новий вхід з ним з будь-якого пристрою мережі відхиляється:
  // інакше першим «змінити пароль» міг би хтось інший. Демо-дані (паролі відомі навмисно) — виняток лише для
  // навчальних ролей: адміністратор з опублікованим паролем на робочому сервері (production) не входить ніколи —
  // у демо там він має унікальний пароль. Локальна розробка й тести працюють з опублікованими паролями.
  if (config.env !== 'standalone' && isPublishedPassword(body.password)) {
    const demo = await one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'demo.seeded'");
    if (demo?.value !== 'true' || (u.role === 'admin' && config.env === 'production')) {
      await audit(getPool(), ctx, { action: 'auth.login_failed', objectType: 'user', objectId: u.id, after: { reason: 'published_password' } }, { id: u.id, role: u.role });
      throw new HttpError(403, 'Стандартний пароль діє лише одразу після першого налаштування, у тому самому вікні. Щоб задати пароль: у папці RODIVA на комп’ютері коледжу виконайте node scripts/reset-password.mjs ' + email + ' і відкрийте посилання.', 'published_password');
    }
  }
  limiters.loginAccount.reset(accKey);
  clearFailures(email);
  const s = await tx(async (db) => {
    const sess = await createSession(db, { id: u.id, role: u.role }, { ip: ctx.ip, userAgent: String(ctx.req.headers['user-agent'] ?? '') });
    await query('UPDATE users SET last_login_at = now() WHERE id = $1', [u.id], db);
    await audit(db, ctx, { action: 'auth.login', objectType: 'user', objectId: u.id, after: { mfa_pending: Boolean(u.mfa_enabled_at) } }, { id: u.id, role: u.role });
    await warnAboutNewDevice(db, u.id, sess.id, ctx);
    return sess;
  });
  ctx.setCookie(SESSION_COOKIE, s.token, cookieOpts(s.maxAgeSec));
  return profile(u.id, s.id);
}

/**
 * Вхід з пристрою (браузера), з якого людина ще не входила, — сповіщення їй самій: якщо пароль хтось дізнався
 * (фішинг, підглянули, витік з іншого сайту), вона побачить це одразу й змінить пароль. Перший вхід не повідомляється.
 */
async function warnAboutNewDevice(db: Queryable, userId: string, sessionId: string, ctx: Ctx): Promise<void> {
  const ua = String(ctx.req.headers['user-agent'] ?? '').slice(0, 500);
  const seen = await one<{ any: number; same: number }>(
    'SELECT count(*)::int AS any, count(*) FILTER (WHERE user_agent = $3)::int AS same FROM sessions WHERE user_id = $1 AND id <> $2',
    [userId, sessionId, ua],
    db
  );
  if (!seen || seen.any === 0 || seen.same > 0) return;
  const when = new Date().toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', dateStyle: 'medium', timeStyle: 'short' });
  await notifyUsers(db, [userId], {
    category: 'system',
    type: 'new_login',
    title: 'Новий вхід у ваш акаунт',
    body: `${deviceLabel(ua)}, адреса ${ctx.ip || 'невідома'}, ${when}. Якщо це були не ви — одразу змініть пароль і завершіть інші сесії в «Налаштуваннях».`,
    link: '/settings#sessions',
    critical: true,
    dedupeKey: `new_login:${sessionId}`
  });
}

async function logout(ctx: Ctx) {
  if (ctx.user) {
    await revokeSession(getPool(), ctx.user.sessionId, 'logout');
    await audit(getPool(), ctx, { action: 'auth.logout', objectType: 'user', objectId: ctx.user.id });
  }
  ctx.setCookie(SESSION_COOKIE, '', cookieOpts(0));
  return { ok: true };
}

const profileSchema = v.object({
  display_name: v.optional(v.string({ min: 2, max: 80 })),
  study_year: v.optional(v.nullable(v.number({ int: true, min: 1, max: 6 }))),
  photo_training_consent: v.optional(v.boolean())
});

async function updateProfile(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(profileSchema);
  await tx(async (db) => {
    const before = await one('SELECT display_name, study_year, photo_training_consent FROM users WHERE id = $1', [u.id], db);
    await query(
      `UPDATE users SET display_name = COALESCE($2, display_name),
              study_year = CASE WHEN $5 THEN $3 ELSE study_year END,
              photo_training_consent = COALESCE($4, photo_training_consent), updated_at = now()
        WHERE id = $1`,
      [u.id, b.display_name ?? null, b.study_year ?? null, b.photo_training_consent ?? null, 'study_year' in b],
      db
    );
    const after = await one('SELECT display_name, study_year, photo_training_consent FROM users WHERE id = $1', [u.id], db);
    await audit(db, ctx, { action: 'user.profile_update', objectType: 'user', objectId: u.id, before, after });
  });
  return profile(u.id, u.sessionId);
}

const passwordSchema = v.object({
  current_password: v.string({ min: 1, max: 200, trim: false }),
  new_password: v.string({ min: 1, max: 200, trim: false })
});

async function changePassword(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(passwordSchema);
  if (!limiters.loginAccount.hit(`pw:${u.id}`)) throw tooMany();
  const row = await one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [u.id]);
  if (!row || !(await verifyPassword(b.current_password, row.password_hash))) throw unprocessable('Поточний пароль неправильний', [{ path: 'current_password', message: 'Неправильний пароль' }]);
  const problem = await newPasswordProblem(b.new_password);
  if (problem) throw unprocessable(problem, [{ path: 'new_password', message: problem }]);
  // «змінити» на той самий пароль — не зміна (особливо для стандартного пароля, який знає будь-хто)
  if (b.new_password === b.current_password) {
    const same = 'Новий пароль має відрізнятися від поточного';
    throw unprocessable(same, [{ path: 'new_password', message: same }]);
  }
  const hash = await hashPassword(b.new_password);
  const revoked = await tx(async (db) => {
    await query('UPDATE users SET password_hash = $2, password_is_default = false, password_must_change = false, updated_at = now() WHERE id = $1', [u.id, hash], db);
    await revokeResetTokens(db, u.id);
    const n = await revokeAllForUser(db, u.id, 'password_change', u.sessionId);
    await audit(db, ctx, { action: 'user.password_change', objectType: 'user', objectId: u.id, after: { other_sessions_revoked: n } });
    return n;
  });
  return { ok: true, other_sessions_revoked: revoked };
}

const emailSchema = v.object({
  email: v.email(),
  current_password: v.string({ min: 1, max: 200, trim: false })
});

/** Змінити email для входу (зокрема стандартний admin@rodiva.local головного адміністратора). */
async function changeEmail(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(emailSchema);
  if (!limiters.loginAccount.hit(`pw:${u.id}`)) throw tooMany();
  const row = await one<{ email: string; password_hash: string }>('SELECT email, password_hash FROM users WHERE id = $1', [u.id]);
  if (!row || !(await verifyPassword(b.current_password, row.password_hash))) throw unprocessable('Поточний пароль неправильний', [{ path: 'current_password', message: 'Неправильний пароль' }]);
  if (b.email === row.email.toLowerCase()) return profile(u.id, u.sessionId);
  await tx(async (db) => {
    if (await one('SELECT 1 FROM users WHERE lower(email) = $1 AND id <> $2', [b.email, u.id], db)) {
      throw conflict('Цей email уже використовує інший акаунт', [{ path: 'email', message: 'Email зайнятий' }]);
    }
    if (await one("SELECT 1 FROM access_requests WHERE lower(email) = $1 AND status = 'pending'", [b.email], db)) {
      throw conflict('З цим email очікує запит на доступ — спершу розгляньте його', [{ path: 'email', message: 'Email у запиті на доступ' }]);
    }
    await query('UPDATE users SET email = $2, updated_at = now() WHERE id = $1', [u.id, b.email], db);
    await audit(db, ctx, { action: 'user.email_change', objectType: 'user', objectId: u.id, before: { email: row.email }, after: { email: b.email } });
  });
  return profile(u.id, u.sessionId);
}

async function listSessions(ctx: Ctx) {
  const u = me(ctx);
  const rows = await query(
    `SELECT id, created_at, last_seen_at, expires_at, ip, user_agent, (id = $2) AS current
       FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
      ORDER BY last_seen_at DESC LIMIT 50`,
    [u.id, u.sessionId]
  );
  // назовні — лише короткий ідентифікатор
  return { items: rows.map((r) => ({ ...r, id: r.id.slice(0, 16) })) };
}

async function revokeMySession(ctx: Ctx) {
  const u = me(ctx);
  const ref = ctx.params.ref;
  if (!/^[0-9a-f]{16}$/.test(ref)) throw notFound();
  const s = await one<{ id: string }>('SELECT id FROM sessions WHERE user_id = $1 AND left(id, 16) = $2 AND revoked_at IS NULL', [u.id, ref]);
  if (!s) throw notFound('Сесію не знайдено');
  await revokeSession(getPool(), s.id, 'user_remote_logout');
  await audit(getPool(), ctx, { action: 'session.revoke', objectType: 'session', objectId: ref });
  return { ok: true };
}

async function revokeOtherSessions(ctx: Ctx) {
  const u = me(ctx);
  const n = await revokeAllForUser(getPool(), u.id, 'user_logout_others', u.sessionId);
  await audit(getPool(), ctx, { action: 'session.revoke_others', objectType: 'user', objectId: u.id, after: { revoked: n } });
  return { ok: true, revoked: n };
}

const resetConfirmSchema = v.object({
  token: v.string({ min: 20, max: 100 }),
  password: v.string({ min: 1, max: 200, trim: false })
});

/**
 * Відкликати всі ще не використані посилання скидання пароля людини — у тій самій транзакції, що змінює пароль
 * (зміна, скидання, новий пароль від адміністратора): старе посилання, що потрапило комусь, більше не діє.
 */
export async function revokeResetTokens(db: Queryable, userId: string): Promise<void> {
  await query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [userId], db);
}

/** Одноразовий обмежений у часі токен (ТЗ §15.2). Видається адміністратором або листом. */
export async function createResetToken(db: Parameters<typeof query>[2], userId: string, createdBy: string | null, ttlMinutes = 60): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await query(
    `INSERT INTO password_resets (token_hash, user_id, expires_at, created_by) VALUES ($1, $2, now() + make_interval(mins => $3), $4)`,
    [createHash('sha256').update(token).digest('hex'), userId, ttlMinutes, createdBy],
    db
  );
  return token;
}

async function resetRequest(ctx: Ctx) {
  const b = await ctx.body(v.object({ email: v.email() }));
  if (!limiters.resetIp.hit(`ip:${ctx.ip}`)) throw tooMany();
  const email = b.email.trim().toLowerCase();
  // лист надсилається після відповіді: час відповіді однаковий для наявних і відсутніх акаунтів
  // (інакше за затримкою можна було б дізнатися, хто зареєстрований); одній адресі — не більше 3 листів на годину
  if (limiters.resetMail.hit(email)) {
    void (async () => {
      const u = await one<{ id: string; email: string; display_name: string }>("SELECT id, email, display_name FROM users WHERE lower(email) = $1 AND status = 'active'", [email]);
      if (!u) return;
      const token = await createResetToken(getPool(), u.id, null, 60);
      const { sendPasswordResetEmail } = await import('../channels/email.js');
      await sendPasswordResetEmail(u.email, u.display_name, token).catch((e) => console.error('[reset] лист не надіслано:', (e as Error).message));
      await audit(getPool(), ctx, { action: 'auth.reset_requested', objectType: 'user', objectId: u.id }, { id: u.id, role: 'student' });
    })().catch((e) => console.error('[reset]', (e as Error).message));
  }
  // однакова відповідь незалежно від існування акаунта
  return { ok: true, message: 'Якщо акаунт існує, ми надіслали інструкції на email. Також можна звернутися до адміністратора по одноразове посилання.' };
}

async function resetConfirm(ctx: Ctx) {
  const b = await ctx.body(resetConfirmSchema);
  if (!limiters.sensitiveIp.hit(`reset-confirm:${ctx.ip}`)) throw tooMany();
  const th = hashToken(b.token);
  const problem = await newPasswordProblem(b.password);
  const hash = problem ? null : await hashPassword(b.password);
  return tx(async (db) => {
    // Порядок блокувань той самий, що й у зміні пароля та паролі від адміністратора: СПЕРШУ рядок користувача,
    // потім посилання. Інакше два різні посилання однієї людини взаємно блокувалися б (кожне тримає своє посилання
    // й чекає на рядок користувача, а потім — на посилання іншого) і одне з них отримало б помилку бази.
    const found = await one<{ user_id: string }>('SELECT user_id FROM password_resets WHERE token_hash = $1', [th], db);
    if (!found) throw unprocessable('Посилання недійсне або прострочене. Попросіть нове.');
    await query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [found.user_id], db);
    // під блокуванням користувача — свіжий стан посилання: друге з одночасних скидань бачить, що його вже відкликано
    const r = await one<{ user_id: string; email: string }>(
      `SELECT pr.user_id, u.email FROM password_resets pr JOIN users u ON u.id = pr.user_id
        WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.expires_at > now()`,
      [th],
      db
    );
    if (!r) throw unprocessable('Посилання недійсне або прострочене. Попросіть нове.');
    if (problem || !hash) throw unprocessable(problem ?? 'Пароль не підходить', [{ path: 'password', message: problem ?? '' }]);
    await query('UPDATE users SET password_hash = $2, password_is_default = false, password_must_change = false, updated_at = now() WHERE id = $1', [r.user_id, hash], db);
    await revokeResetTokens(db, r.user_id); // і це посилання, і всі інші
    const n = await revokeAllForUser(db, r.user_id, 'password_reset');
    await audit(db, ctx, { action: 'auth.password_reset', objectType: 'user', objectId: r.user_id, after: { sessions_revoked: n } }, { id: r.user_id, role: 'student' });
    return { ok: true };
  });
}

async function exportMyData(ctx: Ctx) {
  const u = me(ctx);
  const data = {
    exported_at: new Date().toISOString(),
    profile: await one('SELECT id, email, display_name, role, study_year, consent_version, consent_at, photo_training_consent, created_at FROM users WHERE id = $1', [u.id]),
    groups: await query('SELECT g.name, gm.joined_at FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = $1', [u.id]),
    observations: await query('SELECT id, field_id, category, description, bbch, severity, status, observed_at, created_at FROM observations WHERE created_by = $1 ORDER BY created_at', [u.id]),
    operations: await query('SELECT id, kind, type, field_id, status, planned_date, performed_from, params, created_at FROM operations WHERE created_by = $1 ORDER BY created_at', [u.id]),
    calculations: await query('SELECT id, calculator, method_version, inputs, outputs, created_at FROM calculations WHERE user_id = $1 ORDER BY created_at', [u.id]),
    notification_settings: await one('SELECT settings, updated_at FROM notification_settings WHERE user_id = $1', [u.id]),
    sessions: await query('SELECT created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [u.id]),
    privacy_requests: await query('SELECT kind, note, status, created_at, resolved_at FROM privacy_requests WHERE user_id = $1', [u.id])
  };
  await audit(getPool(), ctx, { action: 'user.data_export', objectType: 'user', objectId: u.id });
  ctx.responseHeaders['Content-Disposition'] = `attachment; filename="rodiva-my-data-${new Date().toISOString().slice(0, 10)}.json"`;
  return data;
}

async function createPrivacyRequest(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(v.object({ kind: v.enum(['export', 'correction', 'deletion'] as const), note: v.optional(v.string({ max: 2000 })) }));
  const open = await one("SELECT 1 FROM privacy_requests WHERE user_id = $1 AND kind = $2 AND status = 'open'", [u.id, b.kind]);
  if (open) throw conflict('Такий запит уже очікує розгляду');
  const r = await one('INSERT INTO privacy_requests (user_id, kind, note) VALUES ($1, $2, $3) RETURNING *', [u.id, b.kind, b.note ?? null]);
  await audit(getPool(), ctx, { action: 'privacy.request', objectType: 'privacy_request', objectId: r.id, after: { kind: b.kind } });
  return created(r);
}

async function listPrivacyRequests(ctx: Ctx) {
  const u = me(ctx);
  return { items: await query('SELECT id, kind, note, status, created_at, resolved_at, resolution_note FROM privacy_requests WHERE user_id = $1 ORDER BY created_at DESC', [u.id]) };
}

async function joinGroup(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(v.object({ code: v.string({ min: 6, max: 12, pattern: /^[A-Za-z0-9]+$/ }) }));
  const g = await tx(async (db) => {
    const group = await joinGroupByCode(db, u.id, b.code);
    await audit(db, ctx, { action: 'group.join', objectType: 'group', objectId: group.id });
    return group;
  });
  return { ok: true, group: g };
}

export function registerAuthRoutes(r: Router): void {
  r.post('/api/v1/auth/register', register);
  r.post('/api/v1/auth/login', login);
  r.post('/api/v1/auth/logout', logout, { skipMfa: true });
  r.post('/api/v1/auth/reset/request', resetRequest);
  r.post('/api/v1/auth/reset/confirm', resetConfirm);
  r.get('/api/v1/me', (ctx) => {
    if (!ctx.user) throw unauthorized();
    return profile(ctx.user.id, ctx.user.sessionId);
  });
  r.patch('/api/v1/me', updateProfile, { auth: true });
  r.post('/api/v1/me/password', changePassword, { auth: true, allowPasswordChange: true });
  r.post('/api/v1/me/email', changeEmail, { auth: true, allowPasswordChange: true });
  r.get('/api/v1/me/sessions', listSessions, { auth: true });
  r.delete('/api/v1/me/sessions/:ref', revokeMySession, { auth: true });
  r.post('/api/v1/me/sessions/revoke-others', revokeOtherSessions, { auth: true });
  r.get('/api/v1/me/export', exportMyData, { auth: true });
  r.get('/api/v1/me/privacy-requests', listPrivacyRequests, { auth: true });
  r.post('/api/v1/me/privacy-requests', createPrivacyRequest, { auth: true });
  r.post('/api/v1/groups/join', joinGroup, { auth: true });
}
