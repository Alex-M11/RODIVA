// Офлайн-синхронізація (ТЗ §18.1, §19): пачка подій з client_event_id; сервер підтверджує кожну;
// повтор не створює дублікатів; конфлікти планів повертаються з серверною версією.
import { getPool, one, query, tx } from '../../db/pool.js';
import { HttpError, Router, me, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v, issuesToText, type Schema } from '../../../../shared/src/validation.js';
import { fieldAccessSql } from '../access.js';
import { createObservation, observationSchema } from '../observations/observations.service.js';
import { createFact, createHarvest, factInputSchema, harvestSchema } from '../records/records.service.js';
import { createPlan, planInputSchema, planPatchSchema, updatePlan } from '../agronomy/plans.service.js';
import { createZone } from '../fields/fields.routes.js';
import { audit } from '../audit/audit.js';

/** Обробники подій модулів V2 (напр., журнал техніки) — реєструються через registerSyncHandler. */
export type SyncHandler = (db: import('../../db/pool.js').Queryable, user: AuthUser, payload: Record<string, unknown>, ctx: Ctx) => Promise<{ entityId: string; duplicate?: boolean; version?: number; updatedAt?: string }>;
const extraHandlers = new Map<string, SyncHandler>();
export function registerSyncHandler(entity: string, h: SyncHandler): void {
  extraHandlers.set(entity, h);
}
const CORE_ENTITIES = ['observation.create', 'operation.fact', 'operation.plan', 'plan.update', 'harvest.create', 'zone.create'];

const eventSchema = v.object({
  client_event_id: v.uuid(),
  entity: v.refine(v.string({ min: 3, max: 60 }), (e) => (CORE_ENTITIES.includes(e) || extraHandlers.has(e) ? null : 'Невідомий тип події')),
  payload: v.record(60000),
  created_at: v.optional(v.datetime())
});

const pushSchema = v.object({ events: v.array(eventSchema, { min: 1, max: 100 }), device: v.optional(v.string({ max: 120 })) });

type SyncStatus = 'applied' | 'duplicate' | 'conflict' | 'rejected';
interface SyncResult {
  client_event_id: string;
  status: SyncStatus;
  entity_id?: string;
  server_version?: number;
  updated_at?: string;
  error?: { code: string; message: string };
  server?: unknown;
  warnings?: string[];
}

function parse<T>(schema: Schema<T>, data: unknown): T {
  const r = schema.parse(data);
  if (!r.ok) throw new HttpError(422, `Перевірте дані: ${issuesToText(r.issues)}`, 'validation', r.issues);
  return r.value;
}

/**
 * Помилка події для відповіді клієнтові: лише повідомлення, призначені людині, — HttpError 4xx або правило бази
 * (тригер P0001, текст якого писали для людей, як і в app.ts). Технічні подробиці (SQL, назви таблиць, стек) —
 * тільки в журнал сервера; людина бачить номер запиту, за яким адміністратор знайде запис у журналі.
 */
export function syncError(e: unknown, requestId: string): { code: string; message: string } {
  if (e instanceof HttpError && e.status < 500) return { code: e.code ?? 'rejected', message: e.message };
  if ((e as { code?: string }).code === 'P0001') return { code: 'rule', message: (e as Error).message };
  return { code: 'internal', message: `Сервер не зміг прийняти запис. Номер для адміністратора: ${requestId}` };
}

async function applyEvent(user: AuthUser, ev: { client_event_id: string; entity: string; payload: Record<string, unknown> }, ctx: Ctx): Promise<SyncResult> {
  const base = { client_event_id: ev.client_event_id };
  const p = { ...ev.payload, client_event_id: ev.client_event_id };
  return tx(async (db) => {
    let entityId: string | undefined;
    let version: number | undefined;
    let updatedAt: string | undefined;
    let duplicate = false;
    let warnings: string[] | undefined;
    switch (ev.entity) {
      case 'observation.create': {
        const r = await createObservation(db, user, parse(observationSchema, p), ctx);
        entityId = r.observation.id; version = r.observation.version; updatedAt = r.observation.updated_at; duplicate = r.duplicate;
        break;
      }
      case 'operation.fact': {
        const r = await createFact(db, user, parse(factInputSchema, p), ctx);
        entityId = r.fact.id; version = r.fact.version; updatedAt = r.fact.updated_at; duplicate = r.duplicate;
        warnings = (r as { warnings?: string[] }).warnings;
        break;
      }
      case 'operation.plan': {
        const cycleId = String(ev.payload.crop_cycle_id ?? '');
        const { crop_cycle_id: _c, ...rest } = p as Record<string, unknown>;
        const r = await createPlan(db, user, cycleId, parse(planInputSchema, rest), ctx);
        entityId = r.plan.id; version = r.plan.version; updatedAt = r.plan.updated_at; duplicate = r.duplicate;
        break;
      }
      case 'plan.update': {
        const planId = String(ev.payload.id ?? '');
        const { id: _i, client_event_id: _ce, ...rest } = p as Record<string, unknown>;
        const r = await updatePlan(db, user, planId, parse(planPatchSchema, rest), ctx);
        entityId = r.plan.id; version = r.plan.version; updatedAt = r.plan.updated_at;
        break;
      }
      case 'harvest.create': {
        const r = await createHarvest(db, user, parse(harvestSchema, p), ctx);
        entityId = r.harvest.id; duplicate = r.duplicate;
        break;
      }
      case 'zone.create': {
        const fieldId = String(ev.payload.field_id ?? '');
        const z = await createZone(db, user, fieldId, p as any, ctx);
        entityId = z.id;
        break;
      }
      default: {
        const h = extraHandlers.get(ev.entity);
        if (!h) throw unprocessable('Невідомий тип події');
        const r = await h(db, user, p, ctx);
        entityId = r.entityId; duplicate = Boolean(r.duplicate); version = r.version; updatedAt = r.updatedAt;
      }
    }
    const result: SyncResult = { ...base, status: duplicate ? 'duplicate' : 'applied', entity_id: entityId, server_version: version, updated_at: updatedAt, ...(warnings?.length ? { warnings } : {}) };
    await query(
      `INSERT INTO sync_receipts (client_event_id, user_id, entity, entity_id, status, response) VALUES ($1, $2, $3, $4, 'applied', $5)
       ON CONFLICT (client_event_id) DO NOTHING`,
      [ev.client_event_id, user.id, ev.entity, entityId ?? null, JSON.stringify(result)],
      db
    );
    return result;
  });
}

async function push(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(pushSchema);
  const results: SyncResult[] = [];
  for (const ev of b.events) {
    const receipt = await one<{ user_id: string; status: string; response: SyncResult }>('SELECT user_id, status, response FROM sync_receipts WHERE client_event_id = $1', [ev.client_event_id]);
    if (receipt && receipt.user_id === user.id && receipt.status === 'applied') {
      results.push({ ...receipt.response, status: 'duplicate' });
      continue;
    }
    if (receipt && receipt.user_id !== user.id) {
      results.push({ client_event_id: ev.client_event_id, status: 'rejected', error: { code: 'duplicate_id', message: 'Ідентифікатор події вже використано' } });
      continue;
    }
    try {
      results.push(await applyEvent(user, ev, ctx));
    } catch (e) {
      const he = e instanceof HttpError ? e : null;
      const pgCode = (e as { code?: string }).code;
      const status: SyncStatus = he?.status === 409 || pgCode === 'P0001' ? 'conflict' : 'rejected';
      const error = syncError(e, ctx.requestId);
      if (error.code === 'internal') console.error(`[sync] подія ${ev.entity} (запит ${ctx.requestId})`, e);
      const r: SyncResult = {
        client_event_id: ev.client_event_id,
        status,
        error,
        server: (he?.details as { server?: unknown } | undefined)?.server
      };
      // Конфлікт і відмову фіксуємо, щоб їх бачив адміністратор (KPI «частка sync без конфліктів»).
      await query(
        `INSERT INTO sync_receipts (client_event_id, user_id, entity, status, response) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (client_event_id) DO UPDATE SET status = EXCLUDED.status, response = EXCLUDED.response, received_at = now()
         WHERE sync_receipts.status <> 'applied'`,
        [ev.client_event_id, user.id, ev.entity, status, JSON.stringify(r)]
      ).catch(() => undefined);
      results.push(r);
    }
  }
  const summary = results.reduce<Record<string, number>>((s, r) => ({ ...s, [r.status]: (s[r.status] ?? 0) + 1 }), {});
  await audit(getPool(), ctx, { action: 'sync.push', objectType: 'sync', after: { events: b.events.length, ...summary, device: b.device ?? null } });
  return { results, server_time: new Date().toISOString() };
}

const posSchema = v.optional(v.object({ ts: v.datetime(), id: v.uuid() }));
const pullSchema = v.object({
  since: v.optional(v.nullable(v.datetime())),
  // продовження посторінкової видачі: until і позиції — з поля next попередньої відповіді
  until: v.optional(v.datetime()),
  after: v.optional(v.object({ operations: posSchema, observations: posSchema, calendar_events: posSchema }))
});

type Pos = { ts: string; id: string };
/** Розмір сторінки (тести зменшують його, щоб перевірити гортання). */
export const SYNC_PAGE: Record<'operations' | 'observations' | 'calendar_events', number> = { operations: 2000, observations: 2000, calendar_events: 5000 };
const PAGE = SYNC_PAGE;

/**
 * Зміни з часу since. Великі таблиці видаються сторінками за ключем (updated_at, id): якщо has_more, клієнт
 * повторює запит з next (until і позиції) і лише після останньої сторінки бере cursor як новий since.
 * Межа until фіксує знімок: зміни, зроблені під час гортання, підуть у наступну синхронізацію, нічого не губиться.
 */
async function pull(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(pullSchema);
  const since = b.since ?? '1970-01-01T00:00:00Z';
  const until = b.until ?? new Date().toISOString();
  const acc = fieldAccessSql('f', '$1', '$2');
  const params = [user.id, user.role, since, until];
  const first = !b.after;
  const fields = first
    ? await query(
        `SELECT f.id, f.farm_id, f.name, f.boundary, f.area_ha, f.area_source, f.archived_at, f.version, f.updated_at
           FROM fields f WHERE ${acc} AND f.updated_at > $3 AND f.updated_at <= $4`,
        params
      )
    : [];
  const cycles = first
    ? await query(`SELECT cc.* FROM crop_cycles cc JOIN fields f ON f.id = cc.field_id WHERE ${acc} AND cc.updated_at > $3 AND cc.updated_at <= $4`, params)
    : [];
  const page = async (key: keyof typeof PAGE, from: string, alias: string, extra = '') => {
    const pos: Pos | undefined = b.after?.[key];
    // ключ сторінки з точністю до мілісекунд (як у JSON): PostgreSQL зберігає мікросекунди, і без обрізання
    // рядки на межі сторінки поверталися б повторно
    const ts = `date_trunc('milliseconds', ${alias}.updated_at)`;
    const after = pos ? ` AND (${ts} > $5 OR (${ts} = $5 AND ${alias}.id > $6::uuid))` : '';
    const rows = await query<{ id: string; updated_at: string | Date }>(
      `SELECT ${alias}.* FROM ${from} JOIN fields f ON f.id = ${alias}.field_id
        WHERE ${acc} AND ${alias}.updated_at > $3 AND ${alias}.updated_at <= $4${extra}${after}
        ORDER BY ${ts}, ${alias}.id LIMIT ${PAGE[key] + 1}`,
      pos ? [...params, pos.ts, pos.id] : params
    );
    const more = rows.length > PAGE[key];
    const items = more ? rows.slice(0, PAGE[key]) : rows;
    const last = items[items.length - 1];
    return { items, next: more ? { ts: new Date(last.updated_at).toISOString(), id: last.id } : undefined };
  };
  // таблиця, дочитана на попередній сторінці, далі не запитується
  const done = (key: keyof typeof PAGE) => !first && !b.after?.[key];
  const none = { items: [] as Array<{ id: string; updated_at: string | Date }>, next: undefined as Pos | undefined };
  const operations = done('operations') ? none : await page('operations', 'operations o', 'o');
  const observations = done('observations') ? none : await page('observations', 'observations o', 'o', " AND (o.status <> 'draft' OR o.created_by = $1)");
  const events = done('calendar_events') ? none : await page('calendar_events', 'calendar_events e', 'e');
  const after = {
    ...(operations.next ? { operations: operations.next } : {}),
    ...(observations.next ? { observations: observations.next } : {}),
    ...(events.next ? { calendar_events: events.next } : {})
  };
  const hasMore = Object.keys(after).length > 0;
  return {
    // новий since — лише коли все видано; інакше той самий since з next
    cursor: hasMore ? (b.since ?? null) : until,
    has_more: hasMore,
    ...(hasMore ? { next: { since: b.since ?? null, until, after } } : {}),
    fields,
    cycles,
    operations: operations.items,
    observations: observations.items,
    calendar_events: events.items
  };
}

export function registerSyncRoutes(r: Router): void {
  r.post('/api/v1/sync/push', push, { auth: true });
  r.post('/api/v1/sync/pull', pull, { auth: true });
}
