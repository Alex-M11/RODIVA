// Техніка (ТЗ §5.9, §10.1): реєстр машин, журнал подій, плани ТО, прив'язані операції.
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, conflict, created, idParam, isUuid, me, notFound, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { serviceDue, MACHINE_STATUS_TEXT } from '../../../../shared/src/machinery.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { audit } from '../audit/audit.js';
import { fieldAccessSql, getFarmFor } from '../access.js';
import { registerSyncHandler } from '../sync/sync.routes.js';
import { addMachineEvent, getMachineFor, machineEventSchema, openFaults, refreshMachine, voidMachineEvent } from './machinery.service.js';

const TYPES = ['tractor', 'seeder', 'sprayer', 'combine', 'spreader', 'cultivator', 'truck', 'other'] as const;

async function listMachinery(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  const farm = await getFarmFor(getPool(), user, farmId, 'read');
  const today = dateInTz(new Date(), farm.timezone);
  const rows = await query(
    `SELECT m.*, m.hours::float8 AS hours,
            (SELECT count(*)::int FROM machine_events f WHERE f.machinery_id = m.id AND f.kind = 'fault' AND f.voided_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM machine_events r WHERE r.kind = 'repair' AND r.fault_id = f.id AND r.voided_at IS NULL)) AS open_faults,
            (SELECT json_agg(json_build_object('id', p.id, 'title', p.title, 'due_date', p.due_date, 'due_hours', p.due_hours::float8) ORDER BY p.due_date NULLS LAST)
               FROM maintenance_plans p WHERE p.machinery_id = m.id AND p.status = 'planned') AS planned
       FROM machinery m WHERE m.farm_id = $1 ORDER BY (m.retired_at IS NOT NULL), m.type, m.model`,
    [farmId]
  );
  return {
    items: rows.map((m) => {
      const planned = (m.planned ?? []) as Array<{ id: string; title: string; due_date: string | null; due_hours: number | null }>;
      const states = planned.map((p) => ({ ...p, due: serviceDue(p, m.hours, today) }));
      const next = states.sort((a, b) => ({ overdue: 0, soon: 1, ok: 2 }[a.due] - { overdue: 0, soon: 1, ok: 2 }[b.due]))[0] ?? null;
      return { ...m, planned: undefined, next_service: next, status_text: MACHINE_STATUS_TEXT[m.status as keyof typeof MACHINE_STATUS_TEXT] };
    }),
    can_manage: await getFarmFor(getPool(), user, farmId, 'manage').then(() => true, () => false)
  };
}

const machineSchema = v.object({
  type: v.enum(TYPES),
  model: v.string({ min: 2, max: 120 }),
  year: v.optional(v.nullable(v.number({ int: true, min: 1950, max: 2100 }))),
  asset_code: v.string({ min: 1, max: 40 }),
  hours: v.optional(v.nullable(v.number({ min: 0, max: 1000000 }))),
  working_width_m: v.optional(v.nullable(v.number({ min: 0.1, max: 60 }))),
  sections: v.optional(v.nullable(v.number({ int: true, min: 1, max: 200 }))),
  notes: v.optional(v.nullable(v.string({ max: 2000 })))
});

async function createMachine(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  const b = await ctx.body(machineSchema);
  return tx(async (db) => {
    await getFarmFor(db, user, farmId, 'manage');
    const dup = await one('SELECT id FROM machinery WHERE farm_id = $1 AND lower(asset_code) = lower($2)', [farmId, b.asset_code], db);
    if (dup) throw unprocessable('Внутрішній номер уже використано в цьому господарстві', [{ path: 'asset_code', message: 'Номер зайнятий' }]);
    const m = await one(
      `INSERT INTO machinery (farm_id, type, model, year, asset_code, hours, working_width_m, sections, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [farmId, b.type, b.model, b.year ?? null, b.asset_code, b.hours ?? 0, b.working_width_m ?? null, b.sections ?? null, b.notes ?? null, user.id],
      db
    );
    if (b.hours) {
      await query(`INSERT INTO machine_events (machinery_id, kind, occurred_at, hours_reading, description, source, created_by) VALUES ($1, 'hours_reading', now(), $2, 'Початковий показник', 'user', $3)`, [m.id, b.hours, user.id], db);
    }
    await audit(db, ctx, { action: 'machinery.create', objectType: 'machinery', objectId: m.id, after: m });
    return created(m);
  });
}

const patchSchema = v.object({
  version: v.number({ int: true, min: 1 }),
  model: v.optional(v.string({ min: 2, max: 120 })),
  year: v.optional(v.nullable(v.number({ int: true, min: 1950, max: 2100 }))),
  asset_code: v.optional(v.string({ min: 1, max: 40 })),
  working_width_m: v.optional(v.nullable(v.number({ min: 0.1, max: 60 }))),
  sections: v.optional(v.nullable(v.number({ int: true, min: 1, max: 200 }))),
  notes: v.optional(v.nullable(v.string({ max: 2000 })))
});

async function patchMachine(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(patchSchema);
  return tx(async (db) => {
    const { machine } = await getMachineFor(db, user, id, 'manage');
    if (machine.version !== b.version) throw conflict('Картку машини змінено іншим користувачем. Оновіть сторінку.', { server: machine });
    if (b.asset_code && b.asset_code.toLowerCase() !== machine.asset_code.toLowerCase()) {
      const dup = await one('SELECT id FROM machinery WHERE farm_id = $1 AND lower(asset_code) = lower($2) AND id <> $3', [machine.farm_id, b.asset_code, id], db);
      if (dup) throw unprocessable('Внутрішній номер уже використано', [{ path: 'asset_code', message: 'Номер зайнятий' }]);
    }
    const sets: string[] = [];
    const vals: unknown[] = [id];
    for (const k of ['model', 'year', 'asset_code', 'working_width_m', 'sections', 'notes'] as const) {
      if (k in b) {
        vals.push((b as Record<string, unknown>)[k] ?? null);
        sets.push(`${k} = $${vals.length}`);
      }
    }
    if (!sets.length) return { machine };
    const row = await one(`UPDATE machinery SET ${sets.join(', ')}, updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`, vals, db);
    await audit(db, ctx, { action: 'machinery.update', objectType: 'machinery', objectId: id, before: machine, after: row });
    return { machine: row };
  });
}

async function getMachine(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const { machine, farm } = await getMachineFor(db, user, id, 'read');
  const today = dateInTz(new Date(), farm.timezone);
  const plans = await query(
    `SELECT p.*, p.due_hours::float8 AS due_hours, e.occurred_at AS done_at, e.hours_reading::float8 AS done_hours, e.description AS done_description, u.display_name AS author_name
       FROM maintenance_plans p LEFT JOIN machine_events e ON e.id = p.done_event_id LEFT JOIN users u ON u.id = p.created_by
      WHERE p.machinery_id = $1 ORDER BY p.status = 'planned' DESC, COALESCE(p.due_date, e.occurred_at::date) NULLS LAST`,
    [id]
  );
  const events = await query(
    `SELECT e.*, e.hours_reading::float8 AS hours_reading, e.fuel_value::float8 AS fuel_value, u.display_name AS author_name, l.lot_code AS fuel_lot_code,
            r.id AS repair_id, r.occurred_at AS repaired_at, p.title AS plan_title, f.name AS field_name, o.field_id, o.type AS operation_type
       FROM machine_events e
       LEFT JOIN users u ON u.id = e.created_by
       LEFT JOIN input_lots l ON l.id = e.fuel_lot_id
       LEFT JOIN machine_events r ON r.kind = 'repair' AND r.fault_id = e.id AND r.voided_at IS NULL
       LEFT JOIN maintenance_plans p ON p.id = e.plan_id
       LEFT JOIN operations o ON o.id = e.operation_id
       LEFT JOIN fields f ON f.id = o.field_id
      WHERE e.machinery_id = $1 ORDER BY e.occurred_at DESC, e.created_at DESC LIMIT 200`,
    [id]
  );
  // прив'язані операції — лише ті, поля яких користувач бачить (ТЗ §13)
  const operations = await query(
    `SELECT o.id, o.kind, o.type, o.status, o.performed_from, o.planned_date, o.operator_name, o.area_ha, o.params->'machine_hours' AS machine_hours,
            f.id AS field_id, f.name AS field_name, cr.name AS crop_name, s.year AS season_year
       FROM operations o JOIN fields f ON f.id = o.field_id JOIN crop_cycles cc ON cc.id = o.crop_cycle_id JOIN crops cr ON cr.id = cc.crop_id JOIN seasons s ON s.id = cc.season_id
      WHERE o.machinery_id = $1 AND ${fieldAccessSql('f', '$2', '$3')}
        AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id)
      ORDER BY COALESCE(o.performed_from, o.planned_date::timestamptz) DESC LIMIT 100`,
    [id, user.id, user.role]
  );
  const fuel = await one<{ total: number | null; season: number | null }>(
    `SELECT sum(fuel_value)::float8 AS total, sum(fuel_value) FILTER (WHERE occurred_at >= date_trunc('year', now()))::float8 AS season FROM machine_events WHERE machinery_id = $1 AND kind = 'fuel' AND voided_at IS NULL`,
    [id]
  );
  const state = await refreshMachine(db, id, farm.timezone);
  const fresh = await one('SELECT *, hours::float8 AS hours FROM machinery WHERE id = $1', [id]);
  return {
    machine: fresh,
    state: { status: state?.status, status_text: state ? MACHINE_STATUS_TEXT[state.status] : null, reasons: state?.reasons ?? [] },
    open_faults: await openFaults(db, id),
    plans: {
      planned: plans.filter((p) => p.status === 'planned').map((p) => ({ ...p, due: serviceDue(p, Number(fresh.hours), today) })),
      done: plans.filter((p) => p.status === 'done'),
      cancelled: plans.filter((p) => p.status === 'cancelled')
    },
    events,
    operations,
    fuel: { total_l: fuel?.total ?? 0, this_year_l: fuel?.season ?? 0 },
    can_manage: await getFarmFor(db, user, machine.farm_id, 'manage').then(() => true, () => false)
  };
}

async function postEvent(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(machineEventSchema);
  return tx(async (db) => {
    const r = await addMachineEvent(db, user, id, b, ctx);
    return r.duplicate ? r : created(r);
  });
}

const planSchema = v.object({
  kind: v.enum(['service', 'inspection', 'seasonal_prep', 'other'] as const),
  title: v.string({ min: 3, max: 200 }),
  due_date: v.optional(v.nullable(v.date())),
  due_hours: v.optional(v.nullable(v.number({ min: 0, max: 1000000 }))),
  checklist: v.optional(v.array(v.string({ min: 1, max: 200 }), { max: 40 })),
  notes: v.optional(v.nullable(v.string({ max: 2000 })))
});

async function createPlan(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(planSchema);
  if (!b.due_date && (b.due_hours === null || b.due_hours === undefined)) throw unprocessable('Вкажіть строк: дату або мотогодини (або обидва)', [{ path: 'due_date', message: 'Строк обов’язковий' }]);
  return tx(async (db) => {
    const { machine } = await getMachineFor(db, user, id, 'manage');
    if (machine.retired_at) throw unprocessable('Машину списано — ТО не планується');
    const p = await one(
      `INSERT INTO maintenance_plans (machinery_id, kind, title, due_date, due_hours, checklist, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, b.kind, b.title, b.due_date ?? null, b.due_hours ?? null, JSON.stringify(b.checklist ?? []), b.notes ?? null, user.id],
      db
    );
    await refreshMachine(db, id);
    await audit(db, ctx, { action: 'machinery.plan_create', objectType: 'maintenance_plan', objectId: p.id, after: p });
    return created(p);
  });
}

const planPatch = v.object({
  version: v.number({ int: true, min: 1 }),
  title: v.optional(v.string({ min: 3, max: 200 })),
  due_date: v.optional(v.nullable(v.date())),
  due_hours: v.optional(v.nullable(v.number({ min: 0, max: 1000000 }))),
  checklist: v.optional(v.array(v.string({ min: 1, max: 200 }), { max: 40 })),
  notes: v.optional(v.nullable(v.string({ max: 2000 }))),
  cancel_reason: v.optional(v.string({ min: 3, max: 500 }))
});

async function patchPlan(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(planPatch);
  return tx(async (db) => {
    const p = await one('SELECT * FROM maintenance_plans WHERE id = $1 FOR UPDATE', [id], db);
    if (!p) throw notFound('План ТО не знайдено');
    await getMachineFor(db, user, p.machinery_id, 'manage');
    if (p.status !== 'planned') throw conflict('План уже закрито — змінювати можна лише заплановане ТО. Виконане ТО — це факт у журналі.');
    if (p.version !== b.version) throw conflict('План змінено іншим користувачем. Оновіть сторінку.', { server: p });
    const dueDate = 'due_date' in b ? b.due_date ?? null : p.due_date;
    const dueHours = 'due_hours' in b ? b.due_hours ?? null : p.due_hours;
    if (!dueDate && dueHours === null) throw unprocessable('Вкажіть строк: дату або мотогодини');
    const row = await one(
      `UPDATE maintenance_plans SET title = $2, due_date = $3, due_hours = $4, checklist = $5, notes = $6,
              status = CASE WHEN $7::text IS NOT NULL THEN 'cancelled' ELSE status END, cancelled_reason = $7, updated_at = now(), version = version + 1
        WHERE id = $1 RETURNING *`,
      [id, b.title ?? p.title, dueDate, dueHours, JSON.stringify(b.checklist ?? p.checklist), 'notes' in b ? b.notes ?? null : p.notes, b.cancel_reason ?? null],
      db
    );
    await refreshMachine(db, p.machinery_id);
    await audit(db, ctx, { action: b.cancel_reason ? 'machinery.plan_cancel' : 'machinery.plan_update', objectType: 'maintenance_plan', objectId: id, before: p, after: row });
    return { plan: row };
  });
}

export function registerMachineryRoutes(r: Router): void {
  r.get('/api/v1/farms/:id/machinery', listMachinery, { auth: true });
  r.post('/api/v1/farms/:id/machinery', createMachine, { auth: true });
  r.get('/api/v1/machinery/:id', getMachine, { auth: true });
  r.patch('/api/v1/machinery/:id', patchMachine, { auth: true });
  r.post('/api/v1/machinery/:id/events', postEvent, { auth: true });
  r.post('/api/v1/machinery/:id/maintenance-plans', createPlan, { auth: true });
  r.post('/api/v1/machine-events/:id/void', async (ctx) => {
    const user = me(ctx);
    const id = idParam(ctx);
    const b = await ctx.body(v.object({ reason: v.string({ min: 3, max: 500 }) }));
    return tx((db) => voidMachineEvent(db, user, id, b.reason, ctx));
  }, { auth: true });
  r.patch('/api/v1/maintenance-plans/:id', patchPlan, { auth: true });
  // офлайн: несправність чи мотогодини з поля без зв'язку
  registerSyncHandler('machine.event', async (db, user, payload, ctx) => {
    const machineId = String(payload.machinery_id ?? '');
    if (!isUuid(machineId)) throw notFound('Техніку не знайдено');
    const { machinery_id: _m, ...rest } = payload;
    const parsed = machineEventSchema.parse(rest);
    if (!parsed.ok) throw unprocessable('Перевірте дані запису техніки', parsed.issues);
    const r = await addMachineEvent(db, user, machineId, parsed.value, ctx);
    return { entityId: r.event.id, duplicate: r.duplicate };
  });
}
