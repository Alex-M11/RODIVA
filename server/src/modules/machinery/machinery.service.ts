// Техніка: журнал подій (факти) і плани ТО окремо; стан машини виводиться з журналу (ТЗ §10.1).
import { one, query, type Queryable } from '../../db/pool.js';
import { conflict, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v, type Infer } from '../../../../shared/src/validation.js';
import { checkHoursReading, deriveMachineStatus, MACHINE_EVENT_TEXT, nextPlannedService, type MachineStatus, type MaintenancePlanLike } from '../../../../shared/src/machinery.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { convert, round } from '../../../../shared/src/units.js';
import { audit } from '../audit/audit.js';
import { getFarmFor, isStaff } from '../access.js';
import { notifyUsers } from '../notifications/notify.js';
import { lotBalance, resourceRecipients } from '../inventory/inventory.service.js';

export interface MachineRow {
  id: string;
  farm_id: string;
  type: string;
  model: string;
  year: number | null;
  asset_code: string;
  hours: number;
  status: MachineStatus;
  working_width_m: number | null;
  sections: number | null;
  last_service_at: string | null;
  next_service_hours: number | null;
  next_service_date: string | null;
  notes: string | null;
  retired_at: string | null;
  version: number;
}

/** Машина з перевіркою доступу до господарства. read — бачити й повідомляти про несправність; manage — керувати. */
export async function getMachineFor(db: Queryable, user: AuthUser, id: string, mode: 'read' | 'manage' = 'read'): Promise<{ machine: MachineRow; farm: Awaited<ReturnType<typeof getFarmFor>> }> {
  const machine = await one<MachineRow>('SELECT * FROM machinery WHERE id = $1', [id], db);
  if (!machine) throw notFound('Техніку не знайдено');
  const farm = await getFarmFor(db, user, machine.farm_id, mode);
  return { machine, farm };
}

export async function openFaults(db: Queryable, machineId: string) {
  return query<{ id: string; occurred_at: string; severity: 'minor' | 'blocking'; description: string; hours_reading: number | null; created_by: string | null; author_name: string | null; photo_ids: string[] }>(
    `SELECT f.id, f.occurred_at, f.severity, f.description, f.hours_reading, f.created_by, u.display_name AS author_name, f.photo_ids
       FROM machine_events f LEFT JOIN users u ON u.id = f.created_by
      WHERE f.machinery_id = $1 AND f.kind = 'fault' AND f.voided_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM machine_events r WHERE r.kind = 'repair' AND r.fault_id = f.id AND r.voided_at IS NULL)
      ORDER BY f.occurred_at DESC`,
    [machineId],
    db
  );
}

/** Перерахунок похідних полів машини (мотогодини, стан, найближче ТО) після будь-якої події. */
export async function refreshMachine(db: Queryable, machineId: string, tz = 'Europe/Kyiv') {
  const today = dateInTz(new Date(), tz);
  const m = await one<MachineRow>('SELECT * FROM machinery WHERE id = $1', [machineId], db);
  if (!m) return null;
  const h = await one<{ max: number | null }>(`SELECT max(hours_reading)::float8 AS max FROM machine_events WHERE machinery_id = $1 AND hours_reading IS NOT NULL AND voided_at IS NULL`, [machineId], db);
  const hours = h?.max ?? Number(m.hours);
  const faults = await openFaults(db, machineId);
  const plans = await query<MaintenancePlanLike>(`SELECT id, title, due_date, due_hours::float8 AS due_hours, status FROM maintenance_plans WHERE machinery_id = $1 AND status = 'planned'`, [machineId], db);
  const derived = deriveMachineStatus({ retired: Boolean(m.retired_at), hours, today, openFaults: faults, plans });
  const next = nextPlannedService(plans, hours, today);
  const last = await one<{ d: string | null }>(`SELECT max(occurred_at)::date::text AS d FROM machine_events WHERE machinery_id = $1 AND kind = 'service_done' AND voided_at IS NULL`, [machineId], db);
  await query(
    `UPDATE machinery SET hours = $2, status = $3, next_service_date = $4, next_service_hours = $5, last_service_at = COALESCE($6::date, last_service_at), updated_at = now() WHERE id = $1`,
    [machineId, hours, derived.status, next?.due_date ?? null, next?.due_hours ?? null, last?.d ?? null],
    db
  );
  return { ...derived, hours, next, open_faults: faults };
}

/** Сусідні показники мотогодин навколо моменту t (для перевірки записів, що приходять не по черзі). */
export async function neighbourReadings(db: Queryable, machineId: string, at: string): Promise<{ before: number | null; after: number | null }> {
  const b = await one<{ v: number | null }>(`SELECT max(hours_reading)::float8 AS v FROM machine_events WHERE machinery_id = $1 AND hours_reading IS NOT NULL AND voided_at IS NULL AND occurred_at <= $2`, [machineId, at], db);
  const a = await one<{ v: number | null }>(`SELECT min(hours_reading)::float8 AS v FROM machine_events WHERE machinery_id = $1 AND hours_reading IS NOT NULL AND voided_at IS NULL AND occurred_at > $2`, [machineId, at], db);
  return { before: b?.v ?? null, after: a?.v ?? null };
}

export const machineEventSchema = v.object({
  id: v.optional(v.uuid()),
  client_event_id: v.optional(v.uuid()),
  kind: v.enum(['hours_reading', 'service_done', 'fault', 'repair', 'fuel', 'retire', 'return_to_service'] as const),
  occurred_at: v.datetime(),
  hours_reading: v.optional(v.nullable(v.number({ min: 0, max: 1000000 }))),
  description: v.optional(v.nullable(v.string({ max: 2000 }))),
  severity: v.optional(v.nullable(v.enum(['minor', 'blocking'] as const))),
  fault_id: v.optional(v.nullable(v.uuid())),
  plan_id: v.optional(v.nullable(v.uuid())),
  fuel: v.optional(v.nullable(v.quantity(['l'], { positive: true, max: 20000 }))),
  fuel_lot_id: v.optional(v.nullable(v.uuid())),
  downtime_hours: v.optional(v.nullable(v.number({ min: 0, max: 10000 }))),
  performed_by_name: v.optional(v.nullable(v.string({ max: 120 }))),
  photo_ids: v.optional(v.array(v.uuid(), { max: 10 }))
});
export type MachineEventInput = Infer<typeof machineEventSchema>;

/** Хто що може: про несправність і мотогодини повідомляє будь-хто з доступом (механізатор-студент у полі);
 *  ТО, ремонт, списання, заправка зі складу — працівники господарства. */
const STAFF_KINDS = new Set(['service_done', 'repair', 'retire', 'return_to_service']);

export async function addMachineEvent(db: Queryable, user: AuthUser, machineId: string, input: MachineEventInput, ctx: Ctx | null, opts: { source?: 'user' | 'operation'; operationId?: string | null } = {}) {
  if (input.client_event_id) {
    const ex = await one('SELECT * FROM machine_events WHERE client_event_id = $1', [input.client_event_id], db);
    if (ex) {
      if (ex.created_by !== user.id) throw conflict('Ідентифікатор події вже використано');
      return { event: ex, duplicate: true, machine: null };
    }
  }
  const needsManage = STAFF_KINDS.has(input.kind) || Boolean(input.fuel_lot_id);
  const { machine, farm } = await getMachineFor(db, user, machineId, needsManage ? 'manage' : 'read');
  const at = new Date(input.occurred_at);
  if (at.getTime() > Date.now() + 10 * 60_000) throw unprocessable('Подія не може бути в майбутньому. Планове ТО додається як план.', [{ path: 'occurred_at', message: 'У майбутньому' }]);
  if (machine.retired_at && input.kind !== 'return_to_service' && at.getTime() > new Date(machine.retired_at).getTime()) {
    throw unprocessable('Машину списано — нові записи не приймаються. Спершу поверніть її в експлуатацію.');
  }
  const desc = input.description?.trim() || null;

  if (input.hours_reading !== null && input.hours_reading !== undefined) {
    const n = await neighbourReadings(db, machine.id, at.toISOString());
    const err = checkHoursReading(input.hours_reading, n.before, n.after);
    if (err) throw unprocessable(err, [{ path: 'hours_reading', message: err }]);
  }
  let fuelLot: any = null;
  switch (input.kind) {
    case 'hours_reading':
      if (input.hours_reading == null) throw unprocessable('Вкажіть показник мотогодин', [{ path: 'hours_reading', message: 'Обов’язково' }]);
      break;
    case 'fault':
      if (!input.severity) throw unprocessable('Оцініть, чи можна працювати далі', [{ path: 'severity', message: 'Оберіть' }]);
      if (!desc || desc.length < 3) throw unprocessable('Опишіть несправність', [{ path: 'description', message: 'Щонайменше 3 символи' }]);
      break;
    case 'repair': {
      if (!input.fault_id) throw unprocessable('Оберіть несправність, яку усунено', [{ path: 'fault_id', message: 'Обов’язково' }]);
      const f = await one('SELECT id, occurred_at FROM machine_events WHERE id = $1 AND machinery_id = $2 AND kind = $3 AND voided_at IS NULL', [input.fault_id, machine.id, 'fault'], db);
      if (!f) throw unprocessable('Несправність не знайдено в журналі цієї машини');
      const done = await one(`SELECT id FROM machine_events WHERE kind = 'repair' AND fault_id = $1 AND voided_at IS NULL`, [input.fault_id], db);
      if (done) throw conflict('Цю несправність уже позначено усуненою');
      if (at.getTime() < new Date(f.occurred_at).getTime()) throw unprocessable('Ремонт не може бути раніше за виявлення несправності');
      if (!desc || desc.length < 3) throw unprocessable('Опишіть, що зроблено', [{ path: 'description', message: 'Щонайменше 3 символи' }]);
      break;
    }
    case 'service_done': {
      if (!desc || desc.length < 3) throw unprocessable('Опишіть виконані роботи ТО', [{ path: 'description', message: 'Щонайменше 3 символи' }]);
      if (input.plan_id) {
        const p = await one('SELECT id, status FROM maintenance_plans WHERE id = $1 AND machinery_id = $2', [input.plan_id, machine.id], db);
        if (!p) throw unprocessable('План ТО не знайдено для цієї машини');
        if (p.status !== 'planned') throw conflict('Цей план ТО вже закрито');
      }
      break;
    }
    case 'fuel': {
      if (!input.fuel) throw unprocessable('Вкажіть, скільки заправлено', [{ path: 'fuel', message: 'Обов’язково' }]);
      if (input.fuel_lot_id) {
        fuelLot = await one('SELECT id, farm_id, category, quantity_unit, lot_code FROM input_lots WHERE id = $1 FOR UPDATE', [input.fuel_lot_id], db);
        if (!fuelLot || fuelLot.farm_id !== machine.farm_id || fuelLot.category !== 'fuel') throw unprocessable('Партію палива не знайдено на складі господарства', [{ path: 'fuel_lot_id', message: 'Оберіть паливо зі складу' }]);
        if (fuelLot.quantity_unit !== 'l') throw unprocessable('Паливо на складі має обліковуватися в літрах');
        const bal = await lotBalance(db, fuelLot.id);
        if (bal && input.fuel.value > bal.value + 1e-6) throw unprocessable(`На складі лише ${round(bal.value, 1)} л цієї партії`, [{ path: 'fuel', message: 'Більше за залишок' }]);
      }
      break;
    }
    case 'retire':
      if (!desc) throw unprocessable('Вкажіть підставу списання', [{ path: 'description', message: 'Обов’язково' }]);
      if (machine.retired_at) throw conflict('Машину вже списано');
      break;
    case 'return_to_service':
      if (!machine.retired_at) throw conflict('Машина не списана');
      break;
  }
  if (input.photo_ids?.length) {
    const own = await query('SELECT id FROM photos WHERE id = ANY($1) AND owner_id = $2 AND deleted_at IS NULL', [input.photo_ids, user.id], db);
    if (own.length !== input.photo_ids.length) throw unprocessable('Деякі фото не знайдено — завантажте їх ще раз');
  }

  const ev = await one(
    `INSERT INTO machine_events (id, machinery_id, kind, occurred_at, hours_reading, description, severity, fault_id, plan_id, fuel_value, fuel_lot_id,
                                 downtime_hours, operation_id, performed_by_name, photo_ids, source, created_by, client_event_id)
     VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING *`,
    [
      input.id ?? null, machine.id, input.kind, input.occurred_at, input.hours_reading ?? null, desc,
      input.kind === 'fault' ? input.severity : null, input.kind === 'repair' ? input.fault_id : null, input.kind === 'service_done' ? input.plan_id ?? null : null,
      input.kind === 'fuel' ? input.fuel!.value : null, input.kind === 'fuel' ? input.fuel_lot_id ?? null : null, input.downtime_hours ?? null,
      opts.operationId ?? null, input.performed_by_name ?? null, input.photo_ids ?? [], opts.source ?? 'user', user.id, input.client_event_id ?? null
    ],
    db
  );
  if (input.kind === 'service_done' && input.plan_id) {
    await query(`UPDATE maintenance_plans SET status = 'done', done_event_id = $2, updated_at = now(), version = version + 1 WHERE id = $1`, [input.plan_id, ev.id], db);
  }
  if (input.kind === 'fuel' && fuelLot) {
    await query(
      `INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, machine_event_id, reason, occurred_at, created_by)
       VALUES ($1, $2, 'fuel', $3, 'l', $4, $5, $6, $7)`,
      [machine.farm_id, fuelLot.id, -convert(input.fuel!, 'l').value, ev.id, `Заправка ${machine.model} (${machine.asset_code})`, input.occurred_at, user.id],
      db
    );
  }
  if (input.kind === 'retire') await query('UPDATE machinery SET retired_at = $2 WHERE id = $1', [machine.id, input.occurred_at], db);
  if (input.kind === 'return_to_service') await query('UPDATE machinery SET retired_at = NULL WHERE id = $1', [machine.id], db);
  const state = await refreshMachine(db, machine.id, farm.timezone);

  if (input.kind === 'fault') {
    const recipients = (await resourceRecipients(db, machine.farm_id)).filter((id) => id !== user.id);
    await notifyUsers(db, recipients, {
      category: 'resources',
      type: 'machine_fault',
      title: `${input.severity === 'blocking' ? 'Несправність (робота неможлива)' : 'Несправність'}: ${machine.model} ${machine.asset_code}`,
      body: `${desc}${user.displayName ? ` — повідомив(ла) ${user.displayName}` : ''}`,
      link: `/machinery/${machine.id}`,
      dedupeKey: `machine_fault:${ev.id}`
    });
  }
  await audit(db, ctx, { action: `machinery.${input.kind}`, objectType: 'machinery', objectId: machine.id, after: { event_id: ev.id, kind: input.kind, hours: input.hours_reading ?? null, description: desc, title: MACHINE_EVENT_TEXT[input.kind] } }, { id: user.id, role: user.role });
  return { event: ev, duplicate: false, machine: state };
}

export function canManage(user: AuthUser): boolean {
  return user.role === 'admin' || isStaff(user);
}

/** Позначити помилковий запис журналу недійсним (мотогодини, несправність без ремонту, заправка — зі сторно палива). */
export async function voidMachineEvent(db: Queryable, user: AuthUser, eventId: string, reason: string, ctx: Ctx | null, opts: { allowOwn?: boolean } = {}) {
  const ev = await one('SELECT * FROM machine_events WHERE id = $1 FOR UPDATE', [eventId], db);
  if (!ev) throw notFound('Запис не знайдено');
  const own = ev.created_by === user.id && Date.now() - new Date(ev.created_at).getTime() < 24 * 3600_000;
  const { machine, farm } = await getMachineFor(db, user, ev.machinery_id, own || opts.allowOwn ? 'read' : 'manage');
  if (ev.voided_at) throw conflict('Запис уже позначено недійсним');
  if (!['hours_reading', 'fault', 'fuel'].includes(ev.kind)) throw unprocessable('Такий запис не скасовується — ТО, ремонт і списання виправляються новим записом');
  if (ev.kind === 'fault') {
    const rep = await one(`SELECT id FROM machine_events WHERE kind = 'repair' AND fault_id = $1 AND voided_at IS NULL`, [ev.id], db);
    if (rep) throw unprocessable('Несправність уже усунено — запис ремонту лишається в історії');
  }
  await query('UPDATE machine_events SET voided_at = now(), voided_reason = $2, voided_by = $3 WHERE id = $1', [ev.id, reason, user.id], db);
  if (ev.kind === 'fuel' && ev.fuel_lot_id) {
    const mv = await one<{ id: string; farm_id: string; lot_id: string; delta_value: number; unit: string }>(`SELECT id, farm_id, lot_id, delta_value::float8 AS delta_value, unit FROM stock_movements WHERE machine_event_id = $1 AND kind = 'fuel'`, [ev.id], db);
    if (mv) {
      await query(
        `INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, machine_event_id, reverses_id, reason, created_by) VALUES ($1, $2, 'reversal', $3, $4, $5, $6, $7, $8)`,
        [mv.farm_id, mv.lot_id, -mv.delta_value, mv.unit, ev.id, mv.id, `Скасовано запис заправки: ${reason}`, user.id],
        db
      );
    }
  }
  const state = await refreshMachine(db, machine.id, farm.timezone);
  await audit(db, ctx, { action: 'machinery.void_event', objectType: 'machine_event', objectId: ev.id, before: { kind: ev.kind, hours: ev.hours_reading }, after: { reason } }, { id: user.id, role: user.role });
  return { voided: true, machine: state };
}
