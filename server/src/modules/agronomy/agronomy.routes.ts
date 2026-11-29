// Довідники (культури, сорти, джерела), сезони, цикли «поле × сезон», плани. Склад і техніка — модулі inventory, machinery.
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, conflict, created, forbidden, idParam, me, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { audit } from '../audit/audit.js';
import { getCycleFor, getFarmFor, getFieldFor } from '../access.js';
import { computeReadiness, createPlan, getPlanFor, planInputSchema, planPatchSchema, updatePlan } from './plans.service.js';

async function referenceCrops() {
  const crops = await query(
    `SELECT c.id, c.name, c.name_genitive, c.latin, c.is_winter, c.base_temp_c, c.emergence_days_min, c.emergence_days_max, c.emergence_check_days,
            c.scouting_interval_days, c.veg_days_min, c.veg_days_max, c.gdd_required, c.spring_resume, c.status, c.version, c.review_note, c.param_sources,
            c.source_id, s.title AS source_title, s.url AS source_url, s.checked_at AS source_checked_at
       FROM crops c LEFT JOIN sources s ON s.id = c.source_id
      WHERE c.status <> 'retired' ORDER BY c.name`
  );
  const varieties = await query(
    `SELECT v.id, v.crop_id, v.name, v.originator, v.maturity_group, v.veg_days_min, v.veg_days_max, v.gdd_required, v.registry_ref, v.status, v.version,
            v.source_id, s.title AS source_title
       FROM varieties v LEFT JOIN sources s ON s.id = v.source_id WHERE v.status <> 'retired' ORDER BY v.crop_id, v.name`
  );
  // джерела, на які посилаються параметри культур (назва й посилання для «Звідки ці числа»)
  const ids = new Set<string>();
  for (const c of crops) for (const p of Object.values((c.param_sources ?? {}) as Record<string, { source_id?: string }>)) if (p?.source_id) ids.add(p.source_id);
  const sources = ids.size ? await query('SELECT id, title, publisher, url, region, checked_at FROM sources WHERE id = ANY($1)', [[...ids]]) : [];
  return { crops, varieties, sources };
}

async function referenceSources() {
  return { items: await query('SELECT * FROM sources ORDER BY title') };
}

async function listSeasons(ctx: Ctx) {
  const user = me(ctx);
  const farmId = ctx.query.get('farm_id');
  if (!farmId) throw unprocessable('Вкажіть farm_id');
  await getFarmFor(getPool(), user, farmId, 'read');
  return { items: await query('SELECT * FROM seasons WHERE farm_id = $1 ORDER BY year DESC', [farmId]) };
}

const seasonSchema = v.object({ farm_id: v.uuid(), year: v.number({ int: true, min: 2000, max: 2100 }) });

/** Сезон «рік збору»: для озимих посів восени попереднього року. Межі — з 1 серпня до 31 липня наступного... */
export async function ensureSeason(db: Parameters<typeof query>[2], farmId: string, year: number) {
  const s = await one('SELECT * FROM seasons WHERE farm_id = $1 AND year = $2', [farmId, year], db);
  if (s) return s;
  return one(
    `INSERT INTO seasons (farm_id, year, title, start_at, end_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (farm_id, year) DO UPDATE SET title = EXCLUDED.title RETURNING *`,
    [farmId, year, `Сезон ${year - 1}/${year}`, `${year - 1}-08-01`, `${year}-10-31`],
    db
  );
}

async function createSeason(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(seasonSchema);
  return tx(async (db) => {
    await getFarmFor(db, user, b.farm_id, 'read');
    const s = await ensureSeason(db, b.farm_id, b.year);
    await audit(db, ctx, { action: 'season.ensure', objectType: 'season', objectId: s.id, after: s });
    return created(s);
  });
}

const cycleSchema = v.object({
  season_year: v.number({ int: true, min: 2000, max: 2100 }),
  crop_id: v.string({ min: 2, max: 40 }),
  variety_id: v.optional(v.nullable(v.uuid())),
  predecessor_status: v.optional(v.nullable(v.enum(['known', 'unknown'] as const))),
  predecessor_crop_id: v.optional(v.nullable(v.string({ min: 2, max: 40 }))),
  predecessor_note: v.optional(v.nullable(v.string({ max: 500 }))),
  technology_note: v.optional(v.nullable(v.string({ max: 2000 })))
});

async function checkCropRefs(db: Parameters<typeof query>[2], b: { crop_id?: string; variety_id?: string | null; predecessor_crop_id?: string | null; predecessor_status?: string | null }, cropId: string) {
  const crop = await one("SELECT id, status FROM crops WHERE id = $1 AND status <> 'retired'", [cropId], db);
  if (!crop) throw unprocessable('Культуру не знайдено в довіднику', [{ path: 'crop_id', message: 'Оберіть культуру' }]);
  if (b.variety_id) {
    const vr = await one('SELECT crop_id FROM varieties WHERE id = $1', [b.variety_id], db);
    if (!vr || vr.crop_id !== cropId) throw unprocessable('Сорт не належить обраній культурі', [{ path: 'variety_id', message: 'Інша культура' }]);
  }
  if (b.predecessor_crop_id) {
    const pc = await one('SELECT id FROM crops WHERE id = $1', [b.predecessor_crop_id], db);
    if (!pc) throw unprocessable('Невідомий попередник', [{ path: 'predecessor_crop_id', message: 'Оберіть зі списку' }]);
  }
  if (b.predecessor_status === 'known' && !b.predecessor_crop_id) throw unprocessable('Оберіть культуру-попередник або позначте «дані відсутні»', [{ path: 'predecessor_crop_id', message: 'Оберіть попередника' }]);
}

async function createCycle(ctx: Ctx) {
  const user = me(ctx);
  const fieldId = idParam(ctx);
  const b = await ctx.body(cycleSchema);
  return tx(async (db) => {
    const field = await getFieldFor(db, user, fieldId, 'read');
    if (field.archived_at) throw unprocessable('Поле в архіві');
    if (user.role === 'student' && !field.is_assigned && field.created_by !== user.id) throw forbidden('Планувати культуру може призначений на поле студент або персонал');
    await checkCropRefs(db, b, b.crop_id);
    const season = await ensureSeason(db, field.farm_id, b.season_year);
    const exists = await one('SELECT id FROM crop_cycles WHERE field_id = $1 AND season_id = $2', [fieldId, season.id], db);
    if (exists) throw conflict(`На цьому полі вже є культура в сезоні ${season.title}`, { cycle_id: exists.id });
    const row = await one(
      `INSERT INTO crop_cycles (field_id, season_id, crop_id, variety_id, predecessor_crop_id, predecessor_status, predecessor_note, technology_note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [fieldId, season.id, b.crop_id, b.variety_id ?? null, b.predecessor_crop_id ?? null, b.predecessor_status ?? null, b.predecessor_note ?? null, b.technology_note ?? null, user.id],
      db
    );
    await audit(db, ctx, { action: 'cycle.create', objectType: 'cycle', objectId: row.id, after: { field_id: fieldId, season: season.year, crop_id: b.crop_id, variety_id: b.variety_id ?? null, predecessor_status: b.predecessor_status ?? null } });
    return created(row);
  });
}

const cyclePatchSchema = v.object({
  version: v.number({ int: true, min: 1 }),
  crop_id: v.optional(v.string({ min: 2, max: 40 })),
  variety_id: v.optional(v.nullable(v.uuid())),
  predecessor_status: v.optional(v.nullable(v.enum(['known', 'unknown'] as const))),
  predecessor_crop_id: v.optional(v.nullable(v.string({ min: 2, max: 40 }))),
  predecessor_note: v.optional(v.nullable(v.string({ max: 500 }))),
  technology_note: v.optional(v.nullable(v.string({ max: 2000 })))
});

async function patchCycle(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(cyclePatchSchema);
  return tx(async (db) => {
    const { cycle, field } = await getCycleFor(db, user, id, 'read');
    if (user.role === 'student' && !field.is_assigned && field.created_by !== user.id) throw forbidden();
    if (cycle.version !== b.version) throw conflict('Дані культури вже змінено. Оновіть сторінку.', { server: cycle });
    if (b.crop_id && b.crop_id !== cycle.crop_id && cycle.status !== 'planned') throw unprocessable('Культуру не можна змінити після посіву');
    const merged = {
      crop_id: b.crop_id ?? cycle.crop_id,
      variety_id: 'variety_id' in b ? b.variety_id ?? null : cycle.variety_id,
      predecessor_status: 'predecessor_status' in b ? b.predecessor_status ?? null : cycle.predecessor_status,
      predecessor_crop_id: 'predecessor_crop_id' in b ? b.predecessor_crop_id ?? null : cycle.predecessor_crop_id,
      predecessor_note: 'predecessor_note' in b ? b.predecessor_note ?? null : cycle.predecessor_note,
      technology_note: 'technology_note' in b ? b.technology_note ?? null : cycle.technology_note
    };
    if (merged.predecessor_status !== 'known') merged.predecessor_crop_id = merged.predecessor_status === 'unknown' ? null : merged.predecessor_crop_id;
    await checkCropRefs(db, merged, merged.crop_id);
    const row = await one(
      `UPDATE crop_cycles SET crop_id = $2, variety_id = $3, predecessor_status = $4, predecessor_crop_id = $5, predecessor_note = $6,
              technology_note = $7, updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
      [id, merged.crop_id, merged.variety_id, merged.predecessor_status, merged.predecessor_crop_id, merged.predecessor_note, merged.technology_note],
      db
    );
    await audit(db, ctx, { action: 'cycle.update', objectType: 'cycle', objectId: id, before: { crop_id: cycle.crop_id, variety_id: cycle.variety_id, predecessor_status: cycle.predecessor_status, predecessor_crop_id: cycle.predecessor_crop_id }, after: { ...merged, field_id: field.id } });
    return row;
  });
}

async function getCycle(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const { cycle, field } = await getCycleFor(db, user, id, 'read');
  const plans = await query(
    `SELECT o.*, m.model AS machinery_model, m.asset_code AS machinery_code, l.lot_code, l.name AS lot_name
       FROM operations o LEFT JOIN machinery m ON m.id = o.machinery_id LEFT JOIN input_lots l ON l.id = o.seed_lot_id
      WHERE o.crop_cycle_id = $1 AND o.kind = 'plan' ORDER BY o.planned_date DESC, o.created_at DESC`,
    [id]
  );
  const facts = await query(
    `SELECT o.*, m.model AS machinery_model, m.asset_code AS machinery_code, l.lot_code, l.name AS lot_name, u.display_name AS author_name,
            vu.display_name AS verifier_name,
            EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id) AS superseded
       FROM operations o LEFT JOIN machinery m ON m.id = o.machinery_id LEFT JOIN input_lots l ON l.id = o.seed_lot_id
       JOIN users u ON u.id = o.created_by LEFT JOIN users vu ON vu.id = o.verified_by
      WHERE o.crop_cycle_id = $1 AND o.kind = 'fact' ORDER BY o.performed_from DESC`,
    [id]
  );
  const harvests = await query('SELECT * FROM harvests WHERE crop_cycle_id = $1 ORDER BY harvested_on DESC', [id]);
  const activePlan = plans.find((p) => p.type === 'sowing' && p.status !== 'cancelled') ?? null;
  const readiness = activePlan && activePlan.status !== 'done' ? await computeReadiness(db, activePlan.id) : activePlan?.readiness ?? null;
  return { cycle, field: { id: field.id, name: field.name, area_ha: field.area_ha, farm_id: field.farm_id }, plans, facts, harvests, readiness };
}

async function createCyclePlan(ctx: Ctx) {
  const user = me(ctx);
  const cycleId = idParam(ctx);
  const b = await ctx.body(planInputSchema);
  return tx(async (db) => {
    const { field } = await getCycleFor(db, user, cycleId, 'read');
    if (user.role === 'student' && !field.is_assigned && field.created_by !== user.id) throw forbidden('План може створити призначений студент або персонал');
    const r = await createPlan(db, user, cycleId, b, ctx);
    return r.duplicate ? r : created(r);
  });
}

async function getPlan(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const { plan } = await getPlanFor(getPool(), user, id);
  return { plan, readiness: plan.status === 'done' ? plan.readiness : await computeReadiness(getPool(), id) };
}

async function patchPlan(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(planPatchSchema);
  return tx(async (db) => {
    const { field } = await getPlanFor(db, user, id);
    if (user.role === 'student' && !field.is_assigned && field.created_by !== user.id) throw forbidden();
    return updatePlan(db, user, id, b, ctx);
  });
}

async function planReadiness(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  await getPlanFor(getPool(), user, id);
  return computeReadiness(getPool(), id);
}

export function registerAgronomyRoutes(r: Router): void {
  r.get('/api/v1/reference/crops', referenceCrops, { auth: true });
  r.get('/api/v1/reference/sources', referenceSources, { auth: true });
  r.get('/api/v1/seasons', listSeasons, { auth: true });
  r.post('/api/v1/seasons', createSeason, { auth: true });
  r.post('/api/v1/fields/:id/cycles', createCycle, { auth: true });
  r.get('/api/v1/cycles/:id', getCycle, { auth: true });
  r.patch('/api/v1/cycles/:id', patchCycle, { auth: true });
  r.post('/api/v1/cycles/:id/plans', createCyclePlan, { auth: true });
  r.get('/api/v1/plans/:id', getPlan, { auth: true });
  r.patch('/api/v1/plans/:id', patchPlan, { auth: true });
  r.get('/api/v1/plans/:id/readiness', planReadiness, { auth: true });
}
