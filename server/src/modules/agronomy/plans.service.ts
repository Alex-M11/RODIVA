// Планування посіву (ТЗ §5.4, §7.1–7.5) і перевірка готовності. План — редагований документ
// з версією (конфлікт замість «останній перемагає», ТЗ §19.2); факт — окремий незмінний запис.
import { one, type Queryable } from '../../db/pool.js';
import { conflict, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v, type Infer } from '../../../../shared/src/validation.js';
import { PARAM_UNITS, convert, type Quantity } from '../../../../shared/src/units.js';
import { evaluateReadiness, type ReadinessInput, type ReadinessReport } from '../../../../shared/src/readiness.js';
import { daysBetween, todayIso } from '../../../../shared/src/dates.js';
import { audit } from '../audit/audit.js';
import { getCycleFor, getFieldFor, type FieldRow } from '../access.js';

export const planParamsSchema = v.object({
  seeding_rate: v.optional(v.quantity(PARAM_UNITS.seedingRate, { positive: true })),
  target_density: v.optional(v.quantity(PARAM_UNITS.targetDensity, { positive: true })),
  depth: v.optional(v.quantity(PARAM_UNITS.depth, { positive: true, max: 200 })),
  row_spacing: v.optional(v.quantity(['cm'], { positive: true, max: 150 })),
  working_width: v.optional(v.quantity(PARAM_UNITS.width, { positive: true })),
  sections: v.optional(v.number({ int: true, min: 1, max: 200 })),
  seeder_settings: v.optional(v.string({ max: 2000 })),
  calculation_id: v.optional(v.uuid()),
  weather_context: v.optional(v.object({ summary: v.string({ min: 2, max: 300 }), observed_at: v.datetime() })),
  control_plan: v.optional(v.string({ max: 1000 }))
});

export const planInputSchema = v.object({
  id: v.optional(v.uuid()),
  type: v.optional(v.enum(['sowing', 'protection', 'fertilizing', 'tillage', 'irrigation', 'harvest', 'other'] as const)),
  planned_date: v.date({ min: '2000-01-01', max: '2100-12-31' }),
  operator_name: v.optional(v.nullable(v.string({ max: 120 }))),
  machinery_id: v.optional(v.nullable(v.uuid())),
  seed_lot_id: v.optional(v.nullable(v.uuid())),
  params: v.optional(planParamsSchema),
  notes: v.optional(v.nullable(v.string({ max: 4000 }))),
  status: v.optional(v.enum(['draft', 'ready'] as const)),
  client_event_id: v.optional(v.uuid())
});

export const planPatchSchema = v.object({
  version: v.number({ int: true, min: 1 }),
  planned_date: v.optional(v.date({ min: '2000-01-01', max: '2100-12-31' })),
  operator_name: v.optional(v.nullable(v.string({ max: 120 }))),
  machinery_id: v.optional(v.nullable(v.uuid())),
  seed_lot_id: v.optional(v.nullable(v.uuid())),
  params: v.optional(planParamsSchema),
  notes: v.optional(v.nullable(v.string({ max: 4000 }))),
  status: v.optional(v.enum(['draft', 'ready', 'cancelled'] as const)),
  confirmations: v.optional(v.object({ seederChecked: v.boolean() }))
});

export type PlanInput = Infer<typeof planInputSchema>;
export type PlanPatch = Infer<typeof planPatchSchema>;

/** Залишок партії в її одиниці: кількість мінус усі витрати (у V2 — з руху запасів). */
export async function lotBalance(db: Queryable, lotId: string): Promise<{ value: number; unit: string } | null> {
  // залишок — сума журналу руху запасів (надходження, витрати, сторно, списання)
  const r = await one<{ balance: number; unit: string }>('SELECT balance::float8 AS balance, unit FROM lot_balances WHERE lot_id = $1', [lotId], db);
  return r ? { value: r.balance, unit: r.unit } : null;
}

async function checkPlanRefs(db: Queryable, field: FieldRow, input: { machinery_id?: string | null; seed_lot_id?: string | null }, cropId: string): Promise<void> {
  if (input.machinery_id) {
    const m = await one('SELECT id FROM machinery WHERE id = $1 AND farm_id = $2', [input.machinery_id, field.farm_id], db);
    if (!m) throw unprocessable('Техніку не знайдено в цьому господарстві', [{ path: 'machinery_id', message: 'Оберіть техніку господарства' }]);
  }
  if (input.seed_lot_id) {
    const l = await one<{ category: string; crop_id: string | null }>('SELECT category, crop_id FROM input_lots WHERE id = $1 AND farm_id = $2', [input.seed_lot_id, field.farm_id], db);
    if (!l || l.category !== 'seed') throw unprocessable('Партію насіння не знайдено в цьому господарстві', [{ path: 'seed_lot_id', message: 'Оберіть партію насіння' }]);
    if (l.crop_id && l.crop_id !== cropId) throw unprocessable('Партія насіння належить іншій культурі', [{ path: 'seed_lot_id', message: 'Інша культура' }]);
  }
}

export async function computeReadiness(db: Queryable, planId: string): Promise<ReadinessReport> {
  const p = await one('SELECT * FROM operations WHERE id = $1 AND kind = $2', [planId, 'plan'], db);
  if (!p) throw notFound('План не знайдено');
  const c = await one('SELECT * FROM crop_cycles WHERE id = $1', [p.crop_cycle_id], db);
  const f = await one(
    `SELECT f.*, fm.type AS farm_type, fm.responsible_user_id FROM fields f JOIN farms fm ON fm.id = f.farm_id WHERE f.id = $1`,
    [p.field_id],
    db
  );
  const crop = await one('SELECT emergence_check_days FROM crops WHERE id = $1', [c.crop_id], db);
  const soil = await one('SELECT sampled_at, lab, source, is_simulated FROM soil_tests WHERE field_id = $1 ORDER BY sampled_at DESC LIMIT 1', [p.field_id], db);
  const params = (p.params ?? {}) as Record<string, any>;
  const today = todayIso();

  let lot: any = null;
  let availableKg: number | null = null;
  if (p.seed_lot_id) {
    lot = await one('SELECT * FROM input_lots WHERE id = $1', [p.seed_lot_id], db);
    const bal = await lotBalance(db, p.seed_lot_id);
    if (bal && (bal.unit === 'kg' || bal.unit === 't')) availableKg = bal.unit === 't' ? bal.value * 1000 : bal.value;
  }
  let requiredKg: number | null = null;
  const rate = params.seeding_rate as Quantity | undefined;
  if (rate && (rate.unit === 'kg_ha' || rate.unit === 't_ha' || rate.unit === 'c_ha')) {
    requiredKg = convert(rate, 'kg_ha').value * Number(f.area_ha);
  }
  let machine: any = null;
  if (p.machinery_id) machine = await one('SELECT status, hours, next_service_hours, next_service_date FROM machinery WHERE id = $1', [p.machinery_id], db);

  // погодний контекст: збережений знімок (V2) або введений у плані
  const ws = await one<{ observed_at: string; summary: string }>(
    `SELECT observed_at, summary FROM weather_snapshots WHERE field_id = $1 ORDER BY observed_at DESC LIMIT 1`,
    [p.field_id],
    db
  );
  const weatherAt = ws?.observed_at ?? params.weather_context?.observed_at ?? null;
  const weatherSummary = ws?.summary ?? params.weather_context?.summary ?? null;

  const input: ReadinessInput = {
    field: {
      hasPolygon: Boolean(f.boundary),
      areaHa: Number(f.area_ha),
      areaSource: f.area_source,
      cropKnown: Boolean(c.crop_id),
      varietyKnown: Boolean(c.variety_id),
      predecessor: c.predecessor_status ?? null,
      archived: Boolean(f.archived_at)
    },
    soil: {
      hasTest: Boolean(soil),
      testDate: soil?.sampled_at ?? null,
      testSource: soil ? soil.lab || soil.source || null : null,
      simulated: Boolean(soil?.is_simulated),
      markedUnknown: Boolean(f.soil_unknown_marked_at),
      ageDays: soil ? daysBetween(soil.sampled_at, today) : null
    },
    seed: {
      lotLinked: Boolean(lot),
      documentKnown: Boolean(lot && (lot.certificate_number || lot.document_ref)),
      certificateSourceKnown: Boolean(lot && lot.certificate_source !== 'none' && lot.certificate_checked_at),
      availableKg,
      requiredKg
    },
    machinery: {
      assigned: Boolean(machine),
      status: machine?.status ?? null,
      serviceOverdue: Boolean(
        machine && ((machine.next_service_date && machine.next_service_date < today) || (machine.next_service_hours && Number(machine.hours) >= Number(machine.next_service_hours)))
      )
    },
    weather: { snapshotAt: weatherAt, summary: weatherSummary },
    plan: {
      plannedDate: p.planned_date,
      seedingRateSet: Boolean(params.seeding_rate),
      targetDensitySet: Boolean(params.target_density),
      depthSet: Boolean(params.depth),
      operatorSet: Boolean(p.operator_name),
      controlPlanSet: Boolean(params.control_plan) || Boolean(crop?.emergence_check_days)
    },
    safety: {
      farmType: f.farm_type,
      responsibleSet: Boolean(f.responsible_user_id)
    },
    confirmations: { seederChecked: Boolean(p.confirmations?.seederChecked) }
  };
  return evaluateReadiness(input);
}

export async function createPlan(db: Queryable, user: AuthUser, cycleId: string, input: PlanInput, ctx: Ctx | null) {
  if (input.client_event_id) {
    const ex = await one('SELECT * FROM operations WHERE client_event_id = $1', [input.client_event_id], db);
    if (ex) {
      if (ex.created_by !== user.id) throw conflict('Ідентифікатор події вже використано');
      await getFieldFor(db, user, ex.field_id, 'read');
      return { plan: ex, duplicate: true };
    }
  }
  const { cycle, field } = await getCycleFor(db, user, cycleId, 'read');
  if (field.archived_at) throw unprocessable('Поле в архіві');
  if (['harvested', 'archived', 'failed'].includes(cycle.status)) throw unprocessable('Цикл культури завершено — створіть новий сезон');
  await checkPlanRefs(db, field, input, cycle.crop_id);
  const row = await one(
    `INSERT INTO operations (id, kind, type, crop_cycle_id, field_id, status, planned_date, operator_name, machinery_id, seed_lot_id,
                             params, notes, created_by, client_event_id)
     VALUES (COALESCE($1, gen_random_uuid()), 'plan', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING *`,
    [
      input.id ?? null, input.type ?? 'sowing', cycleId, field.id, input.status ?? 'draft', input.planned_date, input.operator_name ?? null,
      input.machinery_id ?? null, input.seed_lot_id ?? null, JSON.stringify(input.params ?? {}), input.notes ?? null, user.id, input.client_event_id ?? null
    ],
    db
  );
  const readiness = await computeReadiness(db, row.id);
  await one('UPDATE operations SET readiness = $2 WHERE id = $1 RETURNING id', [row.id, JSON.stringify(readiness)], db);
  await audit(db, ctx, { action: 'plan.create', objectType: 'plan', objectId: row.id, after: { field_id: field.id, crop_cycle_id: cycleId, planned_date: input.planned_date, params: input.params ?? {} } }, { id: user.id, role: user.role });
  return { plan: { ...row, readiness }, duplicate: false };
}

export async function getPlanFor(db: Queryable, user: AuthUser, planId: string, forUpdate = false) {
  const p = await one(`SELECT * FROM operations WHERE id = $1 AND kind = 'plan' ${forUpdate ? 'FOR UPDATE' : ''}`, [planId], db);
  if (!p) throw notFound('План не знайдено');
  const field = await getFieldFor(db, user, p.field_id, 'read');
  return { plan: p, field };
}

export async function updatePlan(db: Queryable, user: AuthUser, planId: string, input: PlanPatch, ctx: Ctx | null) {
  const { plan, field } = await getPlanFor(db, user, planId, true);
  if (plan.version !== input.version) {
    // Конфлікт: показуємо обидві версії — користувач обирає (ТЗ §19.2).
    throw conflict('План уже змінено (можливо, з іншого пристрою або іншим користувачем). Оберіть, яку версію залишити.', { server: plan });
  }
  if (plan.status === 'done') throw unprocessable('План уже виконано — зміни вносяться новим фактом');
  const cycle = await one('SELECT crop_id FROM crop_cycles WHERE id = $1', [plan.crop_cycle_id], db);
  await checkPlanRefs(db, field, input, cycle.crop_id);
  const params = input.params ? { ...input.params } : plan.params;
  const confirmations = input.confirmations ? { ...plan.confirmations, ...input.confirmations, confirmedBy: user.id, confirmedAt: new Date().toISOString() } : plan.confirmations;
  const row = await one(
    `UPDATE operations SET planned_date = COALESCE($2, planned_date),
            operator_name = CASE WHEN $3 THEN $4 ELSE operator_name END,
            machinery_id = CASE WHEN $5 THEN $6::uuid ELSE machinery_id END,
            seed_lot_id = CASE WHEN $7 THEN $8::uuid ELSE seed_lot_id END,
            params = $9, notes = CASE WHEN $10 THEN $11 ELSE notes END,
            status = COALESCE($12, status), confirmations = $13, updated_at = now(), version = version + 1
      WHERE id = $1 RETURNING *`,
    [
      planId, input.planned_date ?? null, 'operator_name' in input, input.operator_name ?? null, 'machinery_id' in input, input.machinery_id ?? null,
      'seed_lot_id' in input, input.seed_lot_id ?? null, JSON.stringify(params), 'notes' in input, input.notes ?? null, input.status ?? null,
      JSON.stringify(confirmations)
    ],
    db
  );
  const readiness = await computeReadiness(db, planId);
  await one('UPDATE operations SET readiness = $2 WHERE id = $1 RETURNING id', [planId, JSON.stringify(readiness)], db);
  await audit(db, ctx, {
    action: 'plan.update',
    objectType: 'plan',
    objectId: planId,
    before: { planned_date: plan.planned_date, params: plan.params, status: plan.status, version: plan.version },
    after: { field_id: field.id, planned_date: row.planned_date, params: row.params, status: row.status, version: row.version }
  }, { id: user.id, role: user.role });
  return { plan: { ...row, readiness } };
}
