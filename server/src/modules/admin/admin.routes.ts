// Адміністрування (ТЗ §5.16, §13, §15.2, §21.3): користувачі, запити на доступ (роль призначає адміністратор), ролі, віддалений вихід,
// одноразові посилання для відновлення, журнал аудиту, запити щодо персональних даних, учасники господарств.
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, created, forbidden, idParam, intQuery, me, notFound, rawReply, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { newPasswordProblem, passwordPolicy } from '../settings/policy.js';
import { IMPORT_COLUMNS, IMPORT_MAX_ROWS, parseRole } from '../../../../shared/src/user-import.js';
import { buildXlsx } from '../reports/xlsx.js';
import { csvCell } from '../reports/reports.routes.js';
import { clearFailures } from '../../http/rate-limit.js';
import { ROLES, type Role } from '../../../../shared/src/domain.js';
import { audit } from '../audit/audit.js';
import { revokeAllForUser } from '../identity/sessions.js';
import { createResetToken, revokeResetTokens } from '../identity/auth.routes.js';
import { hashPassword } from '../identity/passwords.js';
import { randomBytes } from 'node:crypto';
import { appUrl, sendAccessDecisionEmail } from '../channels/email.js';
import { notifyUsers } from '../notifications/notify.js';
import { ROLE_TEXT } from '../../../../shared/src/domain.js';

const ADMIN: Role[] = ['admin'];

async function listUsers(ctx: Ctx) {
  const q = (ctx.query.get('q') ?? '').trim().toLowerCase().slice(0, 100);
  const role = ctx.query.get('role');
  const limit = intQuery(ctx, 'limit', 100, 1, 500);
  const rows = await query(
    `SELECT u.id, u.email, u.display_name, u.role, u.status, u.study_year, u.created_at, u.last_login_at, (u.mfa_enabled_at IS NOT NULL) AS mfa_enabled,
            (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now())::int AS active_sessions
       FROM users u
      WHERE ($1 = '' OR lower(u.email) LIKE '%' || $1 || '%' OR lower(u.display_name) LIKE '%' || $1 || '%')
        AND ($2::text IS NULL OR u.role = $2)
      ORDER BY u.created_at DESC LIMIT $3`,
    [q.replace(/[%_\\]/g, (m) => '\\' + m), role && (ROLES as readonly string[]).includes(role) ? role : null, limit]
  );
  return { items: rows };
}

const userPatch = v.object({
  role: v.optional(v.enum(ROLES)),
  status: v.optional(v.enum(['active', 'blocked'] as const))
});

async function patchUser(ctx: Ctx) {
  const admin = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(userPatch);
  if (id === admin.id && (b.role && b.role !== 'admin' || b.status === 'blocked')) throw forbidden('Не можна понизити чи заблокувати власний акаунт');
  return tx(async (db) => {
    const before = await one('SELECT id, email, role, status FROM users WHERE id = $1 FOR UPDATE', [id], db);
    if (!before) throw notFound('Користувача не знайдено');
    const after = await one(
      'UPDATE users SET role = COALESCE($2, role), status = COALESCE($3, status), updated_at = now() WHERE id = $1 RETURNING id, email, role, status',
      [id, b.role ?? null, b.status ?? null],
      db
    );
    let revoked = 0;
    if ((b.role && b.role !== before.role) || b.status === 'blocked') revoked = await revokeAllForUser(db, id, b.status === 'blocked' ? 'admin_block' : 'role_change');
    await audit(db, ctx, { action: b.role && b.role !== before.role ? 'admin.role_change' : 'admin.user_update', objectType: 'user', objectId: id, before, after: { ...after, sessions_revoked: revoked } });
    return { user: after, sessions_revoked: revoked };
  });
}

const createUserSchema = v.object({
  email: v.email(),
  display_name: v.string({ min: 2, max: 80 }),
  role: v.enum(ROLES),
  // початковий пароль від адміністратора; без нього — одноразове посилання, щоб людина задала пароль сама
  password: v.optional(v.string({ min: 1, max: 200, trim: false })),
  farm_id: v.optional(v.uuid())
});

async function checkPassword(pw: string): Promise<void> {
  const problem = await newPasswordProblem(pw);
  if (problem) throw unprocessable(problem, [{ path: 'password', message: problem }]);
}

/**
 * Адмін створює акаунт: email, ім’я, роль і початковий пароль, який повідомляє людині. Після входу людина
 * може змінити пароль на свій (RODIVA нагадує про це). Без пароля — одноразове посилання (ТЗ §15.2).
 */
async function createUser(ctx: Ctx) {
  const b = await ctx.body(createUserSchema);
  if (b.password !== undefined) await checkPassword(b.password);
  const hash = await hashPassword(b.password ?? randomBytes(24).toString('base64url'));
  return tx(async (db) => {
    const ex = await one('SELECT 1 FROM users WHERE lower(email) = $1', [b.email], db);
    if (ex) throw unprocessable('Акаунт з таким email уже існує', [{ path: 'email', message: 'Email зайнятий' }]);
    if (await one("SELECT 1 FROM access_requests WHERE lower(email) = $1 AND status = 'pending'", [b.email], db)) {
      throw unprocessable('З цим email очікує запит на доступ — підтвердьте або відхиліть його в «Запитах на доступ»', [{ path: 'email', message: 'Є запит на доступ' }]);
    }
    const u = await one(
      'INSERT INTO users (email, display_name, role, password_hash, password_is_default) VALUES ($1, $2, $3, $4, $5) RETURNING id, email, display_name, role, status',
      [b.email, b.display_name, b.role, hash, b.password !== undefined],
      db
    );
    if (b.role !== 'student') await addStaffToFarm(db, u.id, b.farm_id);
    await audit(db, ctx, { action: 'admin.user_create', objectType: 'user', objectId: u.id, after: { ...u, password_set_by_admin: b.password !== undefined } });
    if (b.password !== undefined) return created({ user: u });
    const token = await createResetToken(db, u.id, me(ctx).id, 60 * 24 * 3);
    return created({ user: u, setup_link: appUrl(`/reset?token=${encodeURIComponent(token)}`), expires_in_hours: 72 });
  });
}

// ── імпорт користувачів зі списку ───────────────────────────────────────────
const importSchema = v.object({
  rows: v.array(
    v.object({
      line: v.number({ int: true, min: 1, max: 1_000_000 }),
      email: v.string({ max: 300 }),
      display_name: v.string({ max: 300 }),
      role: v.string({ max: 100 }),
      password: v.string({ max: 300, trim: false }),
      group: v.string({ max: 200 })
    }),
    { max: IMPORT_MAX_ROWS }
  ),
  default_role: v.enum(ROLES),
  must_change: v.optional(v.boolean()),
  dry_run: v.optional(v.boolean())
});

/** Без схожих символів (0/O, 1/l/I) — пароль диктують або друкують на папірці. */
const PW_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function readablePassword(len: number): string {
  const bytes = randomBytes(len);
  return Array.from(bytes, (b) => PW_ALPHABET[b % PW_ALPHABET.length]).join('');
}

type ImportItem = { line: number; email: string; display_name: string; role: Role | null; group_id: string | null; group_name: string | null; status: 'create' | 'exists' | 'error'; message: string | null; password: string; generated: boolean };

/**
 * Імпорт зі списку (Excel/CSV розбирає клієнт — shared/user-import.ts). Спершу dry_run: що буде створено, які
 * рядки з помилками; потім створення акаунтів для правильних рядків. Порожній пароль — RODIVA придумує сама
 * й повертає його лише в цій відповіді (для списку, який адміністратор роздає людям).
 */
async function importUsers(ctx: Ctx) {
  const b = await ctx.body(importSchema);
  if (!b.rows.length) throw unprocessable('Немає рядків для імпорту');
  const policy = await passwordPolicy();
  const genLen = Math.max(8, policy.min);
  const groups = await query<{ id: string; name: string; join_code: string }>('SELECT id, name, join_code FROM groups WHERE archived_at IS NULL');
  const emails = b.rows.map((r) => r.email.trim().toLowerCase()).filter(Boolean);
  const existing = new Set<string>();
  const pending = new Set<string>();
  for (let i = 0; i < emails.length; i += 200) {
    const chunk = emails.slice(i, i + 200);
    const ph = chunk.map((_, j) => `$${j + 1}`).join(', ');
    for (const u of await query<{ email: string }>(`SELECT lower(email) AS email FROM users WHERE lower(email) IN (${ph})`, chunk)) existing.add(u.email);
    for (const r of await query<{ email: string }>(`SELECT lower(email) AS email FROM access_requests WHERE status = 'pending' AND lower(email) IN (${ph})`, chunk)) pending.add(r.email);
  }
  const seen = new Set<string>();
  const items: ImportItem[] = [];
  for (const r of b.rows) {
    const email = r.email.trim().toLowerCase();
    const name = r.display_name.replace(/\s+/g, ' ').trim();
    const role = parseRole(r.role, b.default_role);
    const item: ImportItem = { line: r.line, email, display_name: name, role, group_id: null, group_name: null, status: 'create', message: null, password: r.password, generated: false };
    const fail = (m: string) => {
      item.status = 'error';
      item.message = m;
    };
    const emailProblem = v.email().parse(email, 'email');
    if (!email) fail('Немає email');
    else if (!emailProblem.ok) fail('Email має бути на кшталт name@example.com');
    else if (seen.has(email)) fail('Цей email уже є вище у файлі');
    else if (existing.has(email)) {
      item.status = 'exists';
      item.message = 'Акаунт уже є — пропущено';
    } else if (pending.has(email)) fail('З цим email очікує запит на доступ — розгляньте його в «Запитах на доступ»');
    else if (name.length < 2 || name.length > 80) fail('Ім’я — від 2 до 80 символів');
    else if (!role) fail(`Невідома роль «${r.role}». Можна: студент, викладач, агроном, керівник, адміністратор`);
    else if (r.password && (await newPasswordProblem(r.password))) fail((await newPasswordProblem(r.password))!);
    if (email) seen.add(email);
    if (item.status === 'create' && r.group) {
      const g = r.group.trim().toLowerCase();
      const byCode = groups.filter((x) => x.join_code.toLowerCase() === g);
      const byName = groups.filter((x) => x.name.trim().toLowerCase() === g);
      const found = byCode.length ? byCode : byName;
      if (role !== 'student') item.message = 'Група — лише для студентів; не враховано';
      else if (found.length === 1) {
        item.group_id = found[0].id;
        item.group_name = found[0].name;
      } else if (found.length > 1) fail(`Кілька груп «${r.group}» — вкажіть код групи`);
      else fail(`Групу «${r.group}» не знайдено (назва або код групи)`);
    }
    if (item.status === 'create' && !item.password) {
      item.password = readablePassword(genLen);
      item.generated = true;
    }
    items.push(item);
  }
  const summary = { create: items.filter((i) => i.status === 'create').length, exists: items.filter((i) => i.status === 'exists').length, error: items.filter((i) => i.status === 'error').length };
  const out = (withPasswords: boolean) => items.map(({ password, generated, ...i }) => ({ ...i, ...(withPasswords && i.status === 'create' ? { password, generated } : {}) }));
  if (b.dry_run) return { dry_run: true, summary, items: out(false) };
  if (!summary.create) return { dry_run: false, summary, items: out(false) };

  // хеші — до транзакції (scrypt повільний навмисно), по 4 одночасно
  const todo = items.filter((i) => i.status === 'create');
  const hashes = new Map<ImportItem, string>();
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async (it) => hashes.set(it, await hashPassword(it.password))));
  }
  const farms = await query<{ id: string }>('SELECT id FROM farms');
  await tx(async (db) => {
    for (const it of todo) {
      const u = await one<{ id: string }>(
        `INSERT INTO users (email, display_name, role, password_hash, password_is_default, password_must_change) VALUES ($1, $2, $3, $4, true, $5)
         ON CONFLICT DO NOTHING RETURNING id`,
        [it.email, it.display_name, it.role, hashes.get(it), Boolean(b.must_change)],
        db
      );
      if (!u) {
        it.status = 'exists';
        it.message = 'Акаунт уже є — пропущено';
        continue;
      }
      if (it.group_id) await query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [it.group_id, u.id], db);
      if (it.role !== 'student' && farms.length === 1) await query('INSERT INTO farm_members (farm_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [farms[0].id, u.id], db);
    }
    const created = items.filter((i) => i.status === 'create');
    await audit(db, ctx, {
      action: 'admin.users_import',
      objectType: 'user',
      after: { created: created.length, exists: items.filter((i) => i.status === 'exists').length, errors: summary.error, must_change: Boolean(b.must_change), emails: created.map((i) => i.email).slice(0, 200) }
    });
  });
  summary.create = items.filter((i) => i.status === 'create').length;
  summary.exists = items.filter((i) => i.status === 'exists').length;
  return { dry_run: false, summary, items: out(true) };
}

/** Шаблон списку: Excel (.xlsx) або CSV з прикладами рядків. */
async function importTemplate(ctx: Ctx) {
  const example = [
    ['olena.koval@college.example', 'Коваль Олена', 'студент', '', 'АГ-21'],
    ['petro.melnyk@college.example', 'Мельник Петро', 'студент', '1234', 'АГ-21'],
    ['i.bondar@college.example', 'Бондар Ірина Василівна', 'викладач', '', '']
  ];
  if (ctx.query.get('format') === 'csv') {
    const text = '\uFEFF' + [IMPORT_COLUMNS, ...example].map((r) => r.map(csvCell).join(';')).join('\r\n') + '\r\n';
    return rawReply(200, text, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="RODIVA-users-template.csv"' });
  }
  const xlsx = buildXlsx(
    [{ name: 'Користувачі', columns: IMPORT_COLUMNS.map((t, i) => ({ title: t, width: [34, 32, 14, 14, 14][i] })), rows: example }],
    { title: 'RODIVA — список користувачів' }
  );
  return rawReply(200, xlsx, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="RODIVA-users-template.xlsx"' });
}

/** Адміністратор задає користувачу новий пароль (забув, або видати тимчасовий). Сесії користувача завершуються. */
async function setUserPassword(ctx: Ctx) {
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ password: v.string({ min: 1, max: 200, trim: false }) }));
  await checkPassword(b.password);
  const hash = await hashPassword(b.password);
  return tx(async (db) => {
    const self = id === me(ctx).id;
    const r = await one<{ id: string; email: string }>('UPDATE users SET password_hash = $2, password_is_default = $3, password_must_change = false, updated_at = now() WHERE id = $1 RETURNING id, email', [id, hash, !self], db);
    if (r) await revokeResetTokens(db, r.id);
    if (!r) throw notFound('Користувача не знайдено');
    // новий пароль від адміністратора знімає й тимчасове блокування після невдалих входів
    clearFailures(r.email.toLowerCase());
    const n = await revokeAllForUser(db, id, 'admin_password_set', self ? me(ctx).sessionId : undefined);
    await audit(db, ctx, { action: 'admin.password_set', objectType: 'user', objectId: id, after: { sessions_revoked: n } });
    return { ok: true, sessions_revoked: n };
  });
}

/** Персонал одразу отримує доступ до господарства: вказаного або єдиного в установці (типовий випадок коледжу). */
async function addStaffToFarm(db: Parameters<typeof query>[2], userId: string, farmId?: string): Promise<void> {
  if (farmId && !(await one('SELECT 1 FROM farms WHERE id = $1', [farmId], db))) throw notFound('Господарство не знайдено');
  const farms = farmId ? [{ id: farmId }] : await query<{ id: string }>('SELECT id FROM farms', [], db);
  if (farms.length === 1) await query('INSERT INTO farm_members (farm_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [farms[0].id, userId], db);
}

// ── запити на доступ ────────────────────────────────────────────────────────
async function listAccessRequests(ctx: Ctx) {
  const all = ctx.query.get('status') === 'all';
  const rows = await query(
    `SELECT r.id, r.email, r.display_name, r.study_year, r.join_code, r.note, r.status, r.created_at, r.decided_at, r.decision_note,
            r.user_id, d.display_name AS decided_by_name, g.id AS group_id, g.name AS group_name
       FROM access_requests r
       LEFT JOIN users d ON d.id = r.decided_by
       LEFT JOIN groups g ON g.join_code = r.join_code AND g.archived_at IS NULL
      WHERE ($1 OR r.status = 'pending')
      ORDER BY (r.status = 'pending') DESC, r.created_at DESC LIMIT 200`,
    [all]
  );
  return { items: rows };
}

const approveSchema = v.object({
  role: v.enum(ROLES),
  group_id: v.optional(v.nullable(v.uuid())),
  farm_id: v.optional(v.uuid()),
  display_name: v.optional(v.string({ min: 2, max: 80 }))
});

/** Підтвердити запит: адміністратор вирішує, ким буде людина. Створюється акаунт з паролем із запиту. */
async function approveAccessRequest(ctx: Ctx) {
  const id = idParam(ctx);
  const b = await ctx.body(approveSchema);
  const res = await tx(async (db) => {
    const r = await one<{ id: string; email: string; display_name: string; password_hash: string; study_year: number | null; consent_version: string; created_at: string }>(
      "SELECT * FROM access_requests WHERE id = $1 AND status = 'pending' FOR UPDATE",
      [id],
      db
    );
    if (!r) throw notFound('Запит не знайдено або вже розглянуто');
    if (await one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [r.email], db)) throw unprocessable('Акаунт з таким email уже існує — відхиліть цей запит');
    const u = await one<{ id: string }>(
      `INSERT INTO users (email, display_name, role, password_hash, study_year, consent_version, consent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, email, display_name, role, status`,
      [r.email, b.display_name ?? r.display_name, b.role, r.password_hash, b.role === 'student' ? r.study_year : null, r.consent_version, r.created_at],
      db
    );
    let group: { id: string; name: string } | null = null;
    if (b.role === 'student' && b.group_id) {
      group = await one<{ id: string; name: string }>('SELECT id, name FROM groups WHERE id = $1 AND archived_at IS NULL', [b.group_id], db);
      if (!group) throw notFound('Групу не знайдено');
      await query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [group.id, u!.id], db);
    }
    if (b.role !== 'student') await addStaffToFarm(db, u!.id, b.farm_id);
    await query("UPDATE access_requests SET status = 'approved', decided_at = now(), decided_by = $2, user_id = $3 WHERE id = $1", [id, me(ctx).id, u!.id], db);
    await notifyUsers(db, [u!.id], {
      category: 'system',
      type: 'access_approved',
      title: 'Ласкаво просимо до RODIVA',
      body: `Адміністратор підтвердив ваш доступ. Ваша роль: ${ROLE_TEXT[b.role].toLowerCase()}${group ? `, група ${group.name}` : ''}.`,
      link: '/',
      dedupeKey: `access_approved:${id}`
    });
    await audit(db, ctx, { action: 'admin.access_approve', objectType: 'access_request', objectId: id, after: { user_id: u!.id, email: r.email, role: b.role, group_id: group?.id ?? null } });
    return { ok: true, user: u, group, email: r.email, name: b.display_name ?? r.display_name };
  });
  void decisionEmail(res.email, res.name, { approved: true, role: ROLE_TEXT[b.role].toLowerCase(), group: res.group?.name ?? null });
  return { ok: true, user: res.user, group: res.group };
}

/** Людина дізнається про рішення листом, не лише під час наступної спроби входу (якщо налаштовано пошту). */
async function decisionEmail(to: string, name: string, d: Parameters<typeof sendAccessDecisionEmail>[2]): Promise<void> {
  const r = await sendAccessDecisionEmail(to, name, d).catch((e: Error) => ({ ok: false, skipped: false, error: e.message }));
  if (!r.ok && !r.skipped) console.error(`[email] лист про рішення щодо доступу для ${to} не надіслано: ${r.error}`);
}

async function rejectAccessRequest(ctx: Ctx) {
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ note: v.optional(v.string({ max: 500 })) }));
  const r = await one(
    "UPDATE access_requests SET status = 'rejected', decided_at = now(), decided_by = $2, decision_note = $3 WHERE id = $1 AND status = 'pending' RETURNING id, email, display_name",
    [id, me(ctx).id, b.note?.trim() || null]
  );
  if (!r) throw notFound('Запит не знайдено або вже розглянуто');
  await audit(getPool(), ctx, { action: 'admin.access_reject', objectType: 'access_request', objectId: id, after: { email: r.email } });
  void decisionEmail(r.email, r.display_name, { approved: false, note: b.note?.trim() || null });
  return { ok: true };
}

async function revokeSessions(ctx: Ctx) {
  const id = idParam(ctx);
  const n = await revokeAllForUser(getPool(), id, 'admin_revoke');
  await audit(getPool(), ctx, { action: 'admin.revoke_sessions', objectType: 'user', objectId: id, after: { revoked: n } });
  return { ok: true, revoked: n };
}

async function resetLink(ctx: Ctx) {
  const id = idParam(ctx);
  const u = await one('SELECT id FROM users WHERE id = $1', [id]);
  if (!u) throw notFound('Користувача не знайдено');
  const token = await createResetToken(getPool(), id, me(ctx).id, 60);
  await audit(getPool(), ctx, { action: 'admin.reset_link', objectType: 'user', objectId: id });
  return { link: appUrl(`/reset?token=${encodeURIComponent(token)}`), expires_in_minutes: 60 };
}

async function resetMfa(ctx: Ctx) {
  const id = idParam(ctx);
  return tx(async (db) => {
    const r = await one(`UPDATE users SET mfa_secret_enc = NULL, mfa_pending_enc = NULL, mfa_enabled_at = NULL, mfa_recovery = '[]', updated_at = now() WHERE id = $1 RETURNING id`, [id], db);
    if (!r) throw notFound('Користувача не знайдено');
    const n = await revokeAllForUser(db, id, 'admin_mfa_reset');
    await audit(db, ctx, { action: 'admin.mfa_reset', objectType: 'user', objectId: id, after: { sessions_revoked: n } });
    return { ok: true };
  });
}

async function auditLog(ctx: Ctx) {
  const limit = intQuery(ctx, 'limit', 100, 1, 500);
  const before = ctx.query.get('before');
  const action = ctx.query.get('action');
  const objectType = ctx.query.get('object_type');
  const actor = ctx.query.get('actor_id');
  const rows = await query(
    `SELECT a.id, a.at, a.actor_id, u.display_name AS actor_name, a.actor_role, a.action, a.object_type, a.object_id,
            a.before_json, a.after_json, a.ip, a.user_agent, a.session_ref
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
      WHERE ($1::bigint IS NULL OR a.id < $1) AND ($2::text IS NULL OR a.action LIKE $2 || '%')
        AND ($3::text IS NULL OR a.object_type = $3) AND ($4::uuid IS NULL OR a.actor_id = $4)
      ORDER BY a.id DESC LIMIT $5`,
    [before && /^\d+$/.test(before) ? before : null, action || null, objectType || null, actor && /^[0-9a-f-]{36}$/i.test(actor) ? actor : null, limit]
  );
  await audit(getPool(), ctx, { action: 'admin.audit_view', objectType: 'audit', after: { filters: { action, objectType, actor } } });
  return { items: rows, next_before: rows.length ? rows[rows.length - 1].id : null };
}

async function privacyRequests() {
  return {
    items: await query(
      `SELECT p.*, u.email, u.display_name FROM privacy_requests p JOIN users u ON u.id = p.user_id ORDER BY (p.status = 'open') DESC, p.created_at DESC LIMIT 200`
    )
  };
}

async function resolvePrivacy(ctx: Ctx) {
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ status: v.enum(['done', 'rejected'] as const), note: v.string({ min: 3, max: 2000 }) }));
  const r = await one(
    `UPDATE privacy_requests SET status = $2, resolution_note = $3, resolved_at = now(), resolved_by = $4 WHERE id = $1 AND status = 'open' RETURNING *`,
    [id, b.status, b.note, me(ctx).id]
  );
  if (!r) throw notFound('Запит не знайдено або вже опрацьовано');
  await audit(getPool(), ctx, { action: 'admin.privacy_resolve', objectType: 'privacy_request', objectId: id, after: { status: b.status } });
  return r;
}

async function farmMembers(ctx: Ctx) {
  const id = idParam(ctx);
  return {
    items: await query(
      `SELECT u.id, u.email, u.display_name, u.role, m.added_at FROM farm_members m JOIN users u ON u.id = m.user_id WHERE m.farm_id = $1 ORDER BY u.display_name`,
      [id]
    )
  };
}

async function addFarmMember(ctx: Ctx) {
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ user_id: v.uuid() }));
  const u = await one<{ role: Role }>('SELECT role FROM users WHERE id = $1', [b.user_id]);
  if (!u) throw notFound('Користувача не знайдено');
  if (u.role === 'student') throw unprocessable('Студенти отримують доступ через групи та призначені поля, а не членство в господарстві');
  await query('INSERT INTO farm_members (farm_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, b.user_id]);
  await audit(getPool(), ctx, { action: 'admin.farm_member_add', objectType: 'farm', objectId: id, after: { user_id: b.user_id } });
  return created({ ok: true });
}

async function removeFarmMember(ctx: Ctx) {
  const id = idParam(ctx);
  const uid = idParam(ctx, 'userId');
  await query('DELETE FROM farm_members WHERE farm_id = $1 AND user_id = $2', [id, uid]);
  await audit(getPool(), ctx, { action: 'admin.farm_member_remove', objectType: 'farm', objectId: id, after: { user_id: uid } });
  return { ok: true };
}

async function stats() {
  const r = await one(
    `SELECT (SELECT count(*) FROM users)::int AS users,
            (SELECT count(*) FROM users WHERE role = 'student')::int AS students,
            (SELECT count(*) FROM fields WHERE archived_at IS NULL)::int AS fields,
            (SELECT count(*) FROM observations)::int AS observations,
            (SELECT count(*) FROM operations WHERE kind = 'fact')::int AS facts,
            (SELECT count(*) FROM sync_receipts WHERE status = 'conflict')::int AS sync_conflicts,
            (SELECT count(*) FROM sync_receipts)::int AS sync_events,
            (SELECT count(*) FROM audit_logs WHERE action = 'auth.login_failed' AND at > now() - interval '1 day')::int AS failed_logins_24h,
            (SELECT count(*) FROM privacy_requests WHERE status = 'open')::int AS open_privacy_requests,
            (SELECT count(*) FROM access_requests WHERE status = 'pending')::int AS pending_access_requests,
            (SELECT count(*) FROM audit_logs WHERE at > now() - interval '1 day')::int AS audit_24h,
            (SELECT count(*) FROM users WHERE role <> 'student' AND status = 'active' AND mfa_enabled_at IS NULL)::int AS staff_without_mfa`
  );
  return r;
}

export function registerAdminRoutes(r: Router): void {
  r.get('/api/v1/admin/stats', stats, { auth: ADMIN });
  r.get('/api/v1/admin/users', listUsers, { auth: ADMIN });
  r.post('/api/v1/admin/users', createUser, { auth: ADMIN });
  r.get('/api/v1/admin/access-requests', listAccessRequests, { auth: ADMIN });
  r.post('/api/v1/admin/access-requests/:id/approve', approveAccessRequest, { auth: ADMIN });
  r.post('/api/v1/admin/access-requests/:id/reject', rejectAccessRequest, { auth: ADMIN });
  r.patch('/api/v1/admin/users/:id', patchUser, { auth: ADMIN });
  r.post('/api/v1/admin/users/:id/revoke-sessions', revokeSessions, { auth: ADMIN });
  r.post('/api/v1/admin/users/:id/reset-link', resetLink, { auth: ADMIN });
  r.post('/api/v1/admin/users/:id/password', setUserPassword, { auth: ADMIN });
  r.post('/api/v1/admin/users/import', importUsers, { auth: ADMIN });
  r.get('/api/v1/admin/users/import-template', importTemplate, { auth: ADMIN });
  r.post('/api/v1/admin/users/:id/mfa-reset', resetMfa, { auth: ADMIN });
  r.get('/api/v1/admin/audit', auditLog, { auth: ADMIN });
  r.get('/api/v1/admin/privacy-requests', privacyRequests, { auth: ADMIN });
  r.post('/api/v1/admin/privacy-requests/:id/resolve', resolvePrivacy, { auth: ADMIN });
  r.get('/api/v1/admin/farms/:id/members', farmMembers, { auth: ADMIN });
  r.post('/api/v1/admin/farms/:id/members', addFarmMember, { auth: ADMIN });
  r.delete('/api/v1/admin/farms/:id/members/:userId', removeFarmMember, { auth: ADMIN });
}
