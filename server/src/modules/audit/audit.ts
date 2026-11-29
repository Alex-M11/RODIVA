// Журнал аудиту (ТЗ §21.3): хто, що, коли, з якого пристрою. Секрети не потрапляють у лог.
import { query, type Queryable } from '../../db/pool.js';
import type { Ctx } from '../../http/core.js';
import { sessionRef } from '../identity/sessions.js';

const SECRET_KEYS = /pass|token|secret|hash|cookie|authorization|recovery|otp|code_hash|keys|p256dh|auth_key/i;

export function scrub(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 6) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? '[приховано]' : scrub(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) return value.slice(0, 2000) + '…';
  return value;
}

export interface AuditEntry {
  action: string;
  objectType?: string;
  objectId?: string | null;
  before?: unknown;
  after?: unknown;
}

export async function audit(db: Queryable, ctx: Ctx | null, e: AuditEntry, actor?: { id: string; role: string } | null): Promise<void> {
  const u = actor ?? (ctx?.user ? { id: ctx.user.id, role: ctx.user.role } : null);
  await query(
    `INSERT INTO audit_logs (actor_id, actor_role, action, object_type, object_id, before_json, after_json, ip, user_agent, session_ref)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      u?.id ?? null,
      u?.role ?? null,
      e.action,
      e.objectType ?? null,
      e.objectId ?? null,
      e.before === undefined ? null : JSON.stringify(scrub(e.before)),
      e.after === undefined ? null : JSON.stringify(scrub(e.after)),
      ctx?.ip ?? null,
      (ctx?.req.headers['user-agent'] ?? '').toString().slice(0, 300) || null,
      ctx?.user ? sessionRef(ctx.user.sessionId) : null
    ],
    db
  );
}
