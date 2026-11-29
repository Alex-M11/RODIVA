// Сесії (ТЗ §15.1 Token theft, §15.2): випадковий токен лише в HttpOnly/SameSite-cookie,
// у БД — його SHA-256; ковзний строк неактивності + абсолютний максимум; відкликання при виході й адміном.
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.js';
import { one, query, type Queryable } from '../../db/pool.js';
import type { AuthUser } from '../../http/core.js';
import type { Role } from '../../../../shared/src/domain.js';

export const SESSION_COOKIE = 'rodiva_session';

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function idleHours(role: Role): number {
  return role === 'admin' ? config.adminSessionIdleHours : config.sessionIdleHours;
}

export async function createSession(db: Queryable, user: { id: string; role: Role }, meta: { ip: string; userAgent: string }): Promise<{ token: string; id: string; maxAgeSec: number }> {
  const token = randomBytes(32).toString('base64url');
  const id = hashToken(token);
  const hours = idleHours(user.role);
  await query(
    `INSERT INTO sessions (id, user_id, expires_at, ip, user_agent)
     VALUES ($1, $2, now() + make_interval(hours => $3), $4, $5)`,
    [id, user.id, hours, meta.ip, meta.userAgent.slice(0, 300)],
    db
  );
  return { token, id, maxAgeSec: config.sessionMaxDays * 86400 };
}

interface SessionRow {
  session_id: string;
  user_id: string;
  email: string;
  display_name: string;
  role: Role;
  last_seen_at: Date;
  created_at: Date;
  mfa_verified_at: Date | null;
  mfa_enabled_at: Date | null;
  password_must_change: boolean | null;
}

export async function loadSession(db: Queryable, token: string): Promise<AuthUser | null> {
  if (!token || token.length > 100) return null;
  const id = hashToken(token);
  const row = await one<SessionRow>(
    `SELECT s.id AS session_id, s.user_id, u.email, u.display_name, u.role, s.last_seen_at, s.created_at,
            s.mfa_verified_at, u.mfa_enabled_at, u.password_must_change
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
        AND s.created_at > now() - make_interval(days => $2)
        AND u.status = 'active'`,
    [id, config.sessionMaxDays],
    db
  );
  if (!row) return null;
  // ковзне продовження не частіше ніж раз на 5 хвилин
  if (Date.now() - new Date(row.last_seen_at).getTime() > 5 * 60_000) {
    await query(
      `UPDATE sessions SET last_seen_at = now(), expires_at = now() + make_interval(hours => $2) WHERE id = $1`,
      [id, idleHours(row.role)],
      db
    );
  }
  return {
    id: row.user_id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    sessionId: row.session_id,
    mfaEnabled: Boolean(row.mfa_enabled_at),
    mfaVerified: Boolean(row.mfa_verified_at),
    mustChangePassword: Boolean(row.password_must_change)
  };
}

export async function revokeSession(db: Queryable, sessionId: string, reason: string): Promise<void> {
  await query('UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL', [sessionId, reason], db);
}

export async function revokeAllForUser(db: Queryable, userId: string, reason: string, exceptSessionId?: string): Promise<number> {
  const rows = await query(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
      WHERE user_id = $1 AND revoked_at IS NULL AND ($3::text IS NULL OR id <> $3) RETURNING id`,
    [userId, reason, exceptSessionId ?? null],
    db
  );
  return rows.length;
}

/** Короткий непрямий ідентифікатор сесії для журналу аудиту (не дозволяє відновити токен). */
export function sessionRef(sessionId: string): string {
  return sessionId.slice(0, 12);
}
