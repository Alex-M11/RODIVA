// Факти операцій (ТЗ §5.5, §7.6–7.8, §9.2, Додаток Б) і збір урожаю. Факт — append-only:
// виправлення додається новим записом із посиланням на попередній (ТЗ §19.2).
import { one, query, type Queryable } from '../../db/pool.js';
import { conflict, forbidden, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v, type Infer } from '../../../../shared/src/validation.js';
import { PARAM_UNITS, convert, round, type Quantity } from '../../../../shared/src/units.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { audit } from '../audit/audit.js';
import { getCycleFor, REVIEWERS } from '../access.js';
import { generateCalendar, closeCalendarAfterHarvest } from '../calendar/calendar.service.js';
import { lotBalance } from '../agronomy/plans.service.js';
import { notifyUsers } from '../notifications/notify.js';
import { factHooks, mergeHookResult } from './hooks.js';

export const weatherSchema = v.object({
  source: v.enum(['manual', 'provider', 'none'] as const),
  temp_c: v.optional(v.nullable(v.number({ min: -50, max: 55 }))),
  precip_mm: v.optional(v.nullable(v.number({ min: 0, max: 500 }))),
  wind_ms: v.optional(v.nullable(v.number({ min: 0, max: 60 }))),
  humidity_pct: v.optional(v.nullable(v.number({ min: 0, max: 100 }))),
  conditions: v.optional(v.nullable(v.string({ max: 300 }))),
  observed_at: v.optional(v.nullable(v.datetime())),
  provider_ref: v.optional(v.nullable(v.string({ max: 300 })))
});
export type WeatherInput = Infer<typeof weatherSchema>;

const problemSchema = v.object({
  kind: v.enum(['stop', 'skip', 'double', 'repeat_pass', 'clogging', 'breakdown', 'uneven', 'other'] as const),
  note: v.string({ min: 2, max: 1000 })
});

const depthPointSchema = v.object({
  label: v.string({ min: 1, max: 40 }),
  depth: v.quantity(PARAM_UNITS.depth, { positive: true, max: 200 })
});

export const sowingParamsSchema = v.object({
  seeding_rate: v.quantity(PARAM_UNITS.seedingRate, { positive: true }),
  depth_points: v.array(depthPointSchema, { min: 1, max: 30 }),
  working_width: v.optional(v.quantity(PARAM_UNITS.width, { positive: true })),
  row_spacing: v.optional(v.quantity(['cm'], { positive: true, max: 150 })),
  speed: v.optional(v.quantity(['km_h'], { positive: true, max: 40 })),
  sections_checked: v.optional(v.boolean()),
  seed_soil_contact: v.optional(v.nullable(v.enum(['good', 'partial', 'poor'] as const))),
  settings: v.optional(v.nullable(v.string({ max: 2000 }))),
  seed_remaining: v.optional(v.nullable(v.quantity(['kg', 't'])))
});

const countPointSchema = v.object({
  label: v.string({ min: 1, max: 40 }),
  count: v.number({ int: true, min: 0, max: 100000 }),
  area_m2: v.number({ min: 0.01, max: 100 })
});

export const emergenceParamsSchema = v.object({
  method: v.enum(['frame', 'row_meter'] as const),
  methodology: v.string({ min: 5, max: 1000 }),
  points: v.array(countPointSchema, { min: 1, max: 50 }),
  uniformity: v.enum(['uniform', 'uneven', 'very_uneven'] as const),
  damage_note: v.optional(v.nullable(v.string({ max: 1000 }))),
  bbch: v.optional(v.nullable(v.number({ int: true, min: 0, max: 99 })))
});

export const protectionParamsSchema = v.object({
  product_name: v.string({ min: 2, max: 200 }),
  product_rate: v.optional(v.nullable(v.quantity(PARAM_UNITS.productRate, { positive: true }))),
  target: v.string({ min: 2, max: 200 }),
  bbch: v.optional(v.nullable(v.number({ int: true, min: 0, max: 99 }))),
  zone: v.optional(v.nullable(v.string({ max: 200 }))),
  buffer_notes: v.optional(v.nullable(v.string({ max: 1000 })))
});

const fertilizingParamsSchema = v.object({
  product_name: v.string({ min: 2, max: 200 }),
  rate: v.quantity(['kg_ha', 'l_ha', 't_ha'], { positive: true }),
  nutrient_note: v.optional(v.nullable(v.string({ max: 500 })))
});

const tillageParamsSchema = v.object({
  kind: v.string({ min: 2, max: 120 }),
  depth: v.optional(v.nullable(v.quantity(PARAM_UNITS.depth, { positive: true })))
});

const irrigationParamsSchema = v.object({ amount: v.quantity(['mm'], { positive: true, max: 200 }) });
const otherParamsSchema = v.object({ description: v.string({ min: 2, max: 2000 }) });

export const PARAM_SCHEMAS = {
  sowing: sowingParamsSchema,
  emergence_check: emergenceParamsSchema,
  protection: protectionParamsSchema,
  fertilizing: fertilizingParamsSchema,
  tillage: tillageParamsSchema,
  irrigation: irrigationParamsSchema,
  other: otherParamsSchema
} as const;

export const factInputSchema = v.object({
  id: v.optional(v.uuid()),
  client_event_id: v.optional(v.uuid()),
  type: v.enum(['sowing', 'emergence_check', 'protection', 'fertilizing', 'tillage', 'irrigation', 'other'] as const),
  crop_cycle_id: v.uuid(),
  plan_id: v.optional(v.nullable(v.uuid())),
  performed_from: v.datetime(),
  performed_to: v.optional(v.nullable(v.datetime())),
  operator_name: v.optional(v.nullable(v.string({ max: 120 }))),
  machinery_id: v.optional(v.nullable(v.uuid())),
  seed_lot_id: v.optional(v.nullable(v.uuid())),
  seed_used: v.optional(v.nullable(v.quantity(['kg', 't'], { positive: true }))),
  area_ha: v.optional(v.nullable(v.number({ min: 0.01, max: 20000 }))),
  weather: v.optional(weatherSchema),
  problems: v.optional(v.array(problemSchema, { max: 30 })),
  notes: v.optional(v.nullable(v.string({ max: 4000 }))),
  photo_ids: v.optional(v.array(v.uuid(), { max: 20 })),
  official_doc_ref: v.optional(v.nullable(v.string({ min: 5, max: 500 }))),
  params: v.record(20000),
  device_created_at: v.optional(v.nullable(v.datetime())),
  supersedes_id: v.optional(v.nullable(v.uuid())),
  /** Розширення V2 (реєстр ЗЗР, техніка, склад) — перевіряються хуками модулів. */
  ext: v.optional(v.record(20000))
});

export type FactInput = Infer<typeof factInputSchema>;

function weatherSummary(w: WeatherInput): string {
  const parts: string[] = [];
  if (w.temp_c !== null && w.temp_c !== undefined) parts.push(`${w.temp_c} °C`);
  if (w.precip_mm !== null && w.precip_mm !== undefined) parts.push(`опади ${w.precip_mm} мм`);
  if (w.wind_ms !== null && w.wind_ms !== undefined) parts.push(`вітер ${w.wind_ms} м/с`);
  if (w.humidity_pct !== null && w.humidity_pct !== undefined) parts.push(`вологість ${w.humidity_pct} %`);
  if (w.conditions) parts.push(w.conditions);
  return parts.join(', ') || 'без деталей';
}

function avgDepthCm(points: Array<{ depth: Quantity }>): number {
  const cm = points.map((p) => convert(p.depth, 'cm').value);
  return round(cm.reduce((s, x) => s + x, 0) / cm.length, 2);
}

/** Висіяно насінин на м² за фактом посіву (для польової схожості). */
async function seedsSownPerM2(db: Queryable, cycleId: string): Promise<{ value: number; source: string } | null> {
  const sow = await one<{ params: any; seed_lot_id: string | null }>(
    `SELECT params, seed_lot_id FROM operations o WHERE crop_cycle_id = $1 AND kind = 'fact' AND type = 'sowing' AND status <> 'rejected'
        AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id)
      ORDER BY performed_from DESC LIMIT 1`,
    [cycleId],
    db
  );
  if (!sow) return null;
  const rate = sow.params?.seeding_rate as Quantity | undefined;
  if (!rate) return null;
  if (rate.unit === 'seeds_m2' || rate.unit === 'mln_seeds_ha') return { value: convert(rate, 'seeds_m2').value, source: 'норма з факту посіву' };
  if (rate.unit === 'kg_ha' && sow.seed_lot_id) {
    const lot = await one<{ tsw_g: number | null }>('SELECT tsw_g FROM input_lots WHERE id = $1', [sow.seed_lot_id], db);
    if (lot?.tsw_g) return { value: (rate.value * 100) / Number(lot.tsw_g), source: `норма ${rate.value} кг/га і М1000 ${lot.tsw_g} г партії` };
  }
  return null;
}

export async function createFact(db: Queryable, user: AuthUser, input: FactInput, ctx: Ctx | null) {
  if (input.client_event_id) {
    const ex = await one('SELECT * FROM operations WHERE client_event_id = $1', [input.client_event_id], db);
    if (ex) {
      if (ex.created_by !== user.id) throw conflict('Ідентифікатор події вже використано');
      await getCycleFor(db, user, ex.crop_cycle_id, 'read');
      return { fact: ex, duplicate: true };
    }
  }
  if (input.id) {
    const ex = await one('SELECT * FROM operations WHERE id = $1', [input.id], db);
    if (ex) {
      if (ex.created_by === user.id && ex.kind === 'fact') {
        await getCycleFor(db, user, ex.crop_cycle_id, 'read');
        return { fact: ex, duplicate: true };
      }
      throw conflict('Запис з таким ідентифікатором уже існує');
    }
  }
  const { cycle, field } = await getCycleFor(db, user, input.crop_cycle_id, 'record');
  if (user.role === 'student' && !field.is_assigned && field.created_by !== user.id) throw forbidden('Записувати операції може призначений на поле студент або персонал');
  if (['harvested', 'archived', 'failed'].includes(cycle.status)) throw unprocessable('Цикл культури завершено — нові операції не приймаються');

  const schema = PARAM_SCHEMAS[input.type];
  const pr = schema.parse(input.params, 'params');
  if (!pr.ok) throw unprocessable(`Перевірте параметри операції: ${pr.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`, pr.issues);
  const params: Record<string, any> = { ...(pr.value as Record<string, unknown>) };
  const weather = input.weather ?? { source: 'none' as const };
  const performedFrom = new Date(input.performed_from);
  if (performedFrom.getTime() > Date.now() + 10 * 60_000) throw unprocessable('Факт не може бути в майбутньому — для майбутніх робіт створіть план');
  if (input.performed_to && new Date(input.performed_to).getTime() < performedFrom.getTime()) throw unprocessable('Кінець операції раніше за початок');

  // Погода — частина польової події (ТЗ §9.3): для посіву й обробки обов'язкова.
  if ((input.type === 'sowing' || input.type === 'protection') && weather.source === 'none') {
    throw unprocessable('Зафіксуйте погодні умови на момент операції (спостереження в полі або дані метеосервісу)', [{ path: 'weather', message: 'Обов’язково' }]);
  }
  if (weather.source === 'manual' && weather.temp_c == null && !weather.conditions && weather.wind_ms == null) {
    throw unprocessable('Вкажіть хоча б температуру, вітер або опис погоди', [{ path: 'weather', message: 'Порожні дані погоди' }]);
  }

  if (input.plan_id) {
    const plan = await one('SELECT id, crop_cycle_id, type, status FROM operations WHERE id = $1 AND kind = $2', [input.plan_id, 'plan'], db);
    if (!plan || plan.crop_cycle_id !== cycle.id) throw unprocessable('План не належить цій культурі на полі');
    if (plan.type !== input.type) throw unprocessable('Тип факту не збігається з типом плану');
  }
  if (input.machinery_id) {
    const m = await one('SELECT id FROM machinery WHERE id = $1 AND farm_id = $2', [input.machinery_id, field.farm_id], db);
    if (!m) throw unprocessable('Техніку не знайдено в цьому господарстві');
  }
  let supersedes: any = null;
  if (input.supersedes_id) {
    supersedes = await one("SELECT * FROM operations WHERE id = $1 AND kind = 'fact'", [input.supersedes_id], db);
    if (!supersedes || supersedes.crop_cycle_id !== cycle.id || supersedes.type !== input.type) throw unprocessable('Виправлення має стосуватися факту того самого типу на цьому полі');
    const already = await one('SELECT id FROM operations WHERE supersedes_id = $1', [input.supersedes_id], db);
    if (already) throw conflict('Цей факт уже виправлено — виправляйте останню версію');
  }
  const earlyCtx = { db, user, input, cycle, field, params: {}, ctx, supersedes };
  for (const h of factHooks.prepare) await h(earlyCtx);

  // Специфіка типів
  if (input.type === 'sowing') {
    if (cycle.status !== 'planned' && !supersedes) throw conflict('Посів на цьому полі вже зафіксовано. Щоб змінити дані — додайте виправлення до факту посіву.');
    params.depth_avg_cm = avgDepthCm(params.depth_points);
  }
  if (input.type === 'emergence_check') {
    if (!cycle.sowing_date) throw unprocessable('Контроль сходів можливий лише після факту посіву');
    const totalCount = params.points.reduce((s: number, p: { count: number }) => s + p.count, 0);
    const totalArea = params.points.reduce((s: number, p: { area_m2: number }) => s + p.area_m2, 0);
    params.plants_m2 = round(totalCount / totalArea, 1);
    const sown = await seedsSownPerM2(db, cycle.id);
    if (sown) {
      params.seeds_sown_m2 = round(sown.value, 1);
      params.field_germination_pct = round((params.plants_m2 / sown.value) * 100, 1);
      params.germination_basis = `Польова схожість = ${params.plants_m2} рослин/м² ÷ ${params.seeds_sown_m2} насінин/м² × 100 (${sown.source}); методика: ${params.methodology}`;
    } else {
      params.germination_basis = 'Польову схожість не розраховано: у факті посіву немає норми в насінинах або маси 1000 насінин партії.';
    }
  }
  if (input.type === 'protection' && !input.official_doc_ref && !input.ext?.registry_product_id) {
    throw unprocessable('Для обробки обов’язкове посилання на офіційний документ (етикетка / регламент / запис реєстру)', [{ path: 'official_doc_ref', message: 'Обов’язково' }]);
  }

  // Партія насіння і витрата
  let usage: { lotId: string; value: number; unit: string } | null = null;
  const lotId = input.seed_lot_id ?? null;
  if (lotId) {
    const lot = await one('SELECT id, farm_id, category, crop_id, quantity_unit FROM input_lots WHERE id = $1 FOR UPDATE', [lotId], db);
    if (!lot || lot.farm_id !== field.farm_id || lot.category !== 'seed') throw unprocessable('Партію насіння не знайдено в цьому господарстві');
    if (lot.crop_id && lot.crop_id !== cycle.crop_id) throw unprocessable('Партія насіння належить іншій культурі');
    if (input.seed_used) {
      const amount = convert(input.seed_used, lot.quantity_unit === 't' ? 't' : 'kg').value;
      const bal = await lotBalance(db, lotId);
      if (bal && amount > bal.value + 1e-9) throw unprocessable(`Витрата перевищує залишок партії (${round(bal.value, 1)} ${bal.unit}). Перевірте кількість.`, [{ path: 'seed_used', message: 'Більше за залишок' }]);
      usage = { lotId, value: amount, unit: lot.quantity_unit };
    }
  }

  // Хуки модулів V2 (реєстр ЗЗР, склад, техніка): перевірка й доповнення до вставки.
  const hookCtx = { db, user, input, cycle, field, params, ctx, supersedes };
  const extra: Record<string, unknown> = {};
  for (const h of factHooks.before) mergeHookResult(extra, await h(hookCtx));

  const machinerySnapshot = input.machinery_id
    ? await one('SELECT id, type, model, asset_code, working_width_m, sections, hours FROM machinery WHERE id = $1', [input.machinery_id], db)
    : null;

  const row = await one(
    `INSERT INTO operations (id, kind, type, crop_cycle_id, field_id, plan_id, status, performed_from, performed_to, operator_name,
                             machinery_id, machinery_snapshot, seed_lot_id, params, area_ha, weather, problems, notes, photo_ids,
                             official_doc_ref, supersedes_id, created_by, client_event_id, device_created_at)
     VALUES (COALESCE($1, gen_random_uuid()), 'fact', $2, $3, $4, $5, 'recorded', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
             $18, $19, $20, $21, $22)
     RETURNING *`,
    [
      input.id ?? null, input.type, cycle.id, field.id, input.plan_id ?? null, input.performed_from, input.performed_to ?? null,
      input.operator_name ?? null, input.machinery_id ?? null, machinerySnapshot ? JSON.stringify(machinerySnapshot) : null, lotId,
      JSON.stringify({ ...params, ...((extra.params as object) ?? {}) }), input.area_ha ?? (input.type === 'sowing' ? field.area_ha : null),
      JSON.stringify({ ...weather, summary: weatherSummary(weather) }), JSON.stringify(input.problems ?? []), input.notes ?? null,
      input.photo_ids ?? [], (extra.official_doc_ref as string) ?? input.official_doc_ref ?? null, input.supersedes_id ?? null, user.id,
      input.client_event_id ?? null, input.device_created_at ?? null
    ],
    db
  );

  if (input.photo_ids?.length) {
    const own = await query<{ id: string }>('SELECT id FROM photos WHERE id = ANY($1) AND owner_id = $2 AND deleted_at IS NULL', [input.photo_ids, user.id], db);
    if (own.length !== input.photo_ids.length) throw unprocessable('Деякі фото не знайдено — завантажте їх ще раз');
    await query('UPDATE photos SET field_id = $2 WHERE id = ANY($1)', [input.photo_ids, field.id], db);
  }
  if (weather.source !== 'none') {
    await query(
      `INSERT INTO weather_snapshots (field_id, operation_id, observed_at, kind, metrics, summary, source, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        field.id, row.id, weather.observed_at ?? input.performed_from, weather.source === 'manual' ? 'manual' : 'actual',
        JSON.stringify({ temp_c: weather.temp_c ?? null, precip_mm: weather.precip_mm ?? null, wind_ms: weather.wind_ms ?? null, humidity_pct: weather.humidity_pct ?? null }),
        weatherSummary(weather), weather.source === 'manual' ? 'manual' : weather.provider_ref ?? 'provider', user.id
      ],
      db
    );
  }
  if (usage) {
    await query('INSERT INTO input_usages (operation_id, input_lot_id, quantity_value, quantity_unit) VALUES ($1, $2, $3, $4)', [row.id, usage.lotId, usage.value, usage.unit], db);
  }
  if (input.plan_id) await query(`UPDATE operations SET status = 'done', updated_at = now(), version = version + 1 WHERE id = $1 AND status <> 'cancelled'`, [input.plan_id], db);

  let calendar: Awaited<ReturnType<typeof generateCalendar>> | null = null;
  if (input.type === 'sowing') {
    const sowingDate = dateInTz(performedFrom, field.farm_timezone);
    await query(`UPDATE crop_cycles SET status = 'sown', sowing_date = $2, updated_at = now(), version = version + 1 WHERE id = $1`, [cycle.id, sowingDate], db);
    calendar = await generateCalendar(db, cycle.id, user.id, row.id);
  }
  if (input.type === 'emergence_check') {
    await query(
      `UPDATE calendar_events SET status = 'done', done_at = now(), done_by = $2, updated_at = now()
        WHERE crop_cycle_id = $1 AND type = 'emergence_check' AND status = 'scheduled'`,
      [cycle.id, user.id],
      db
    );
  }
  const afterResults: Record<string, unknown> = {};
  if (extra.warnings) afterResults.warnings = extra.warnings;
  for (const h of factHooks.after) mergeHookResult(afterResults, await h({ ...hookCtx, fact: row }));

  await audit(db, ctx, {
    action: input.supersedes_id ? 'operation.correct' : 'operation.fact',
    objectType: 'operation',
    objectId: row.id,
    after: { field_id: field.id, type: input.type, performed_from: input.performed_from, params: row.params, supersedes_id: input.supersedes_id ?? null, weather: weather.source }
  }, { id: user.id, role: user.role });
  return { fact: row, calendar, duplicate: false, ...afterResults };
}

export const verifySchema = v.object({ status: v.enum(['confirmed', 'rejected'] as const), note: v.optional(v.nullable(v.string({ max: 2000 }))) });

export async function verifyFact(db: Queryable, user: AuthUser, factId: string, b: Infer<typeof verifySchema>, ctx: Ctx | null) {
  const f = await one("SELECT * FROM operations WHERE id = $1 AND kind = 'fact'", [factId], db);
  if (!f) throw notFound('Запис не знайдено');
  const { field } = await getCycleFor(db, user, f.crop_cycle_id, 'read');
  if (!REVIEWERS.includes(user.role) || (user.role !== 'admin' && !field.is_member)) throw forbidden('Перевіряти записи може агроном або викладач господарства');
  if (b.status === 'rejected' && !b.note) throw unprocessable('Поясніть, чому запис відхилено', [{ path: 'note', message: 'Обов’язково' }]);
  const row = await one(
    `UPDATE operations SET status = $2, verified_by = $3, verified_at = now(), verify_note = $4, updated_at = now() WHERE id = $1 RETURNING *`,
    [factId, b.status, user.id, b.note ?? null],
    db
  );
  await audit(db, ctx, { action: 'operation.verify', objectType: 'operation', objectId: factId, before: { status: f.status }, after: { status: b.status, note: b.note ?? null, field_id: field.id } }, { id: user.id, role: user.role });
  if (f.created_by !== user.id) {
    await notifyUsers(db, [f.created_by], {
      category: 'ai_agronomist',
      type: 'fact_verified',
      title: b.status === 'confirmed' ? `Агроном підтвердив ваш запис на полі ${field.name}` : `Запис на полі ${field.name} відхилено`,
      body: b.note ?? null,
      fieldId: field.id,
      link: `/fields/${field.id}?tab=history`,
      dedupeKey: `verify:${factId}:${b.status}`
    });
  }
  return row;
}

export const harvestSchema = v.object({
  id: v.optional(v.uuid()),
  client_event_id: v.optional(v.uuid()),
  crop_cycle_id: v.uuid(),
  harvested_on: v.date({ min: '2000-01-01' }),
  quantity: v.quantity(['t', 'kg'], { positive: true }),
  moisture_pct: v.optional(v.nullable(v.number({ min: 0, max: 100 }))),
  quality: v.optional(v.object({
    protein_pct: v.optional(v.nullable(v.number({ min: 0, max: 60 }))),
    grade: v.optional(v.nullable(v.string({ max: 60 }))),
    impurity_pct: v.optional(v.nullable(v.number({ min: 0, max: 100 }))),
    note: v.optional(v.nullable(v.string({ max: 500 })))
  })),
  storage: v.optional(v.nullable(v.string({ max: 200 }))),
  measurement_source: v.enum(['weighbridge', 'combine_monitor', 'estimate', 'other'] as const),
  area_ha: v.optional(v.nullable(v.number({ min: 0.01, max: 20000 }))),
  notes: v.optional(v.nullable(v.string({ max: 2000 })))
});

export async function createHarvest(db: Queryable, user: AuthUser, b: Infer<typeof harvestSchema>, ctx: Ctx | null) {
  if (b.client_event_id) {
    const ex = await one('SELECT * FROM harvests WHERE client_event_id = $1', [b.client_event_id], db);
    if (ex) {
      if (ex.created_by !== user.id) throw conflict('Ідентифікатор події вже використано');
      await getCycleFor(db, user, ex.crop_cycle_id, 'read');
      return { harvest: ex, duplicate: true };
    }
  }
  const { cycle, field } = await getCycleFor(db, user, b.crop_cycle_id, 'record');
  if (user.role === 'student' && !field.is_assigned && field.created_by !== user.id) throw forbidden();
  if (!cycle.sowing_date) throw unprocessable('Урожай можна зафіксувати лише після факту посіву');
  if (b.harvested_on < cycle.sowing_date) throw unprocessable('Дата збору раніше за дату посіву');
  if (b.harvested_on > dateInTz(new Date(Date.now() + 86400000), field.farm_timezone)) throw unprocessable('Дата збору не може бути в майбутньому — урожай фіксується після збору');
  const area = b.area_ha ?? Number(field.area_ha);
  const tons = convert(b.quantity, 't').value;
  const yieldTHa = round(tons / area, 3);
  if (yieldTHa > 30) throw unprocessable(`Урожайність ${yieldTHa} т/га виглядає нереалістично — перевірте кількість і площу`);
  const row = await one(
    `INSERT INTO harvests (id, crop_cycle_id, field_id, harvested_on, quantity_value, quantity_unit, moisture_pct, quality, storage,
                           measurement_source, area_ha, yield_t_ha, notes, created_by, client_event_id)
     VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
    [b.id ?? null, cycle.id, field.id, b.harvested_on, b.quantity.value, b.quantity.unit, b.moisture_pct ?? null, JSON.stringify(b.quality ?? {}), b.storage ?? null, b.measurement_source, area, yieldTHa, b.notes ?? null, user.id, b.client_event_id ?? null],
    db
  );
  await query(`UPDATE crop_cycles SET status = 'harvested', updated_at = now(), version = version + 1 WHERE id = $1`, [cycle.id], db);
  await closeCalendarAfterHarvest(db, cycle.id, user.id);
  await audit(db, ctx, { action: 'harvest.create', objectType: 'harvest', objectId: row.id, after: { field_id: field.id, quantity: b.quantity, yield_t_ha: yieldTHa, measurement_source: b.measurement_source } }, { id: user.id, role: user.role });
  return { harvest: row, duplicate: false };
}
