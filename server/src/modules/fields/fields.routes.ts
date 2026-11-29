// Поля і карта (ТЗ §5.2–5.3, §11.2), ґрунт (§7.2), проблемні зони, історія.
import { getPool, hasPostgis, one, query, tx, type Queryable } from '../../db/pool.js';
import { Router, conflict, created, forbidden, idParam, me, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { CADASTRAL_RE, normalizeCadastral } from '../../../../shared/src/domain.js';
import { coarsePoint, isPoint, polygonCentroid, validateFieldPolygon, type Polygon } from '../../../../shared/src/geo.js';
import { audit } from '../audit/audit.js';
import { FIELD_SELECT, fieldAccessSql, getFarmFor, getFieldFor, isStaff, type FieldRow } from '../access.js';
import { notifyUsers } from '../notifications/notify.js';
import { stripStaffOnly } from '../audit/history.routes.js';

const manualAreaSchema = v.object({
  value: v.number({ min: 0.01, max: 20000 }),
  unit: v.enum(['ha'] as const),
  reason: v.string({ min: 5, max: 500 })
});

// кадастровий номер: 1234567890:12:345:6789 (пробіли прибираються); бачить і змінює лише персонал
const cadastralSchema = v.refine(v.string({ max: 40 }), (x) => (CADASTRAL_RE.test(normalizeCadastral(x)) ? null : 'Формат: 1234567890:12:345:6789'));

const fieldCreateSchema = v.object({
  id: v.optional(v.uuid()),
  farm_id: v.optional(v.uuid()),
  name: v.string({ min: 1, max: 80 }),
  boundary: v.optional(v.any()),
  geometry_source: v.optional(v.enum(['drawn', 'gps', 'import', 'demo'] as const)),
  geometry_accuracy_m: v.optional(v.number({ min: 0, max: 10000 })),
  area_manual: v.optional(manualAreaSchema),
  soil_type: v.optional(v.string({ max: 120 })),
  privacy_level: v.optional(v.enum(['private', 'coarse'] as const)),
  cadastral_number: v.optional(v.nullable(cadastralSchema)),
  client_event_id: v.optional(v.uuid())
});

const fieldPatchSchema = v.object({
  version: v.number({ int: true, min: 1 }),
  name: v.optional(v.string({ min: 1, max: 80 })),
  boundary: v.optional(v.any()),
  geometry_source: v.optional(v.enum(['drawn', 'gps', 'import', 'demo'] as const)),
  geometry_accuracy_m: v.optional(v.number({ min: 0, max: 10000 })),
  area_manual: v.optional(v.nullable(manualAreaSchema)),
  soil_type: v.optional(v.nullable(v.string({ max: 120 }))),
  privacy_level: v.optional(v.enum(['private', 'coarse'] as const)),
  cadastral_number: v.optional(v.nullable(cadastralSchema))
});

interface GeometryResult {
  boundary: Polygon | null;
  geometryAreaHa: number | null;
  areaHa: number;
  areaSource: 'geometry' | 'manual';
  manualReason: string | null;
  centroid: [number, number] | null;
}

async function resolveGeometry(db: Queryable, boundaryRaw: unknown, manual: { value: number; reason: string } | null | undefined): Promise<GeometryResult> {
  let boundary: Polygon | null = null;
  let geometryAreaHa: number | null = null;
  if (boundaryRaw !== undefined && boundaryRaw !== null) {
    const check = validateFieldPolygon(boundaryRaw);
    if (!check.ok) throw unprocessable(check.problems.join(' '), check.problems.map((m) => ({ path: 'boundary', message: m })));
    boundary = check.polygon!;
    geometryAreaHa = check.areaHa!;
    // Перехресна перевірка PostGIS (за наявності): валідність і площа на еліпсоїді.
    if (await hasPostgis(db)) {
      const r = await one<{ valid: boolean; reason: string; ha: number }>(
        `SELECT ST_IsValid(g) AS valid, ST_IsValidReason(g) AS reason, ST_Area(g::geography) / 10000 AS ha
           FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1), 4326) AS g) t`,
        [JSON.stringify(boundary)],
        db
      );
      if (r && !r.valid) throw unprocessable(`Геометрія некоректна (PostGIS): ${r.reason}`);
      if (r) geometryAreaHa = Number(r.ha);
    }
  }
  if (manual) {
    return { boundary, geometryAreaHa, areaHa: manual.value, areaSource: 'manual', manualReason: manual.reason, centroid: boundary ? polygonCentroid(boundary) : null };
  }
  if (!boundary || !geometryAreaHa) throw unprocessable('Намалюйте межі поля на карті або вкажіть площу вручну з причиною');
  return { boundary, geometryAreaHa, areaHa: geometryAreaHa, areaSource: 'geometry', manualReason: null, centroid: polygonCentroid(boundary) };
}

/** Господарство для нового поля: вказане (з правом) або перше доступне; студенту без групи — особистий навчальний стенд. */
async function resolveFarmForNewField(db: Queryable, user: AuthUser, farmId?: string): Promise<string> {
  if (farmId) {
    const farm = await getFarmFor(db, user, farmId, 'read');
    return farm.id;
  }
  const own = await one<{ id: string }>(
    `SELECT f.id FROM farms f
      WHERE f.id IN (SELECT farm_id FROM farm_members WHERE user_id = $1)
         OR f.id IN (SELECT g.farm_id FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.user_id = $1 AND g.archived_at IS NULL)
         OR (f.type = 'virtual' AND f.created_by = $1)
      ORDER BY (f.type = 'virtual') DESC, f.created_at LIMIT 1`,
    [user.id],
    db
  );
  if (own) return own.id;
  const u = await one<{ display_name: string }>('SELECT display_name FROM users WHERE id = $1', [user.id], db);
  const farm = await one<{ id: string }>(
    `INSERT INTO farms (name, type, region, created_by) VALUES ($1, 'virtual', NULL, $2) RETURNING id`,
    [`Навчальний стенд — ${u?.display_name ?? 'студент'}`, user.id],
    db
  );
  return farm!.id;
}

export function presentField(f: FieldRow & Record<string, unknown>, user: AuthUser) {
  const canManage = user.role === 'admin' || (isStaff(user) && f.is_member) || f.created_by === user.id;
  return {
    id: f.id,
    farm_id: f.farm_id,
    farm_name: f.farm_name,
    farm_type: f.farm_type,
    timezone: f.farm_timezone,
    name: f.name,
    boundary: f.boundary,
    area_ha: f.area_ha,
    area_source: f.area_source,
    area_manual_reason: f.area_manual_reason,
    geometry_area_ha: f.geometry_area_ha,
    geometry_source: f.geometry_source,
    geometry_accuracy_m: f.geometry_accuracy_m,
    geometry_updated_at: f.geometry_updated_at,
    crs: f.crs,
    centroid: f.centroid_lat !== null ? { lat: f.centroid_lat, lon: f.centroid_lon } : null,
    soil_type: f.soil_type,
    // кадастровий номер пов’язаний із власником у публічній кадастровій карті — студентам не показуємо
    ...(isStaff(user) ? { cadastral_number: f.cadastral_number ?? null } : {}),
    soil_status: f.soil_status,
    soil_unknown_marked_at: f.soil_unknown_marked_at,
    privacy_level: f.privacy_level,
    archived_at: f.archived_at,
    created_at: f.created_at,
    updated_at: f.updated_at,
    version: f.version,
    permissions: {
      can_manage: canManage,
      can_record: !f.archived_at,
      can_assign: user.role === 'admin' || (isStaff(user) && f.is_member)
    }
  };
}

async function listFields(ctx: Ctx) {
  const user = me(ctx);
  const archived = ctx.query.get('archived') === '1';
  const rows = await query(
    `SELECT ${FIELD_SELECT},
            (f.farm_id IN (SELECT farm_id FROM farm_members WHERE user_id = $1::uuid)) AS is_member,
            EXISTS (SELECT 1 FROM field_assignments fa WHERE fa.field_id = f.id AND fa.user_id = $1::uuid) AS is_assigned,
            cc.id AS cycle_id, cc.status AS cycle_status, cc.sowing_date, cc.harvest_from, cc.harvest_to, cc.harvest_method,
            cr.name AS crop_name, cc.crop_id, vr.name AS variety_name, s.year AS season_year,
            (SELECT count(*) FROM observations o WHERE o.field_id = f.id AND o.status = 'needs_review')::int AS open_observations
       FROM fields f
       JOIN farms fm ON fm.id = f.farm_id
       LEFT JOIN LATERAL (
         SELECT c.* FROM crop_cycles c JOIN seasons se ON se.id = c.season_id
          WHERE c.field_id = f.id AND c.status <> 'archived' ORDER BY se.year DESC, c.created_at DESC LIMIT 1
       ) cc ON true
       LEFT JOIN crops cr ON cr.id = cc.crop_id
       LEFT JOIN varieties vr ON vr.id = cc.variety_id
       LEFT JOIN seasons s ON s.id = cc.season_id
      WHERE ${fieldAccessSql('f', '$1', '$2')} AND (f.archived_at IS NOT NULL) = $3
      ORDER BY f.name`,
    [user.id, user.role, archived]
  );
  const items = rows.map((r) => ({
    ...presentField(r, user),
    current_cycle: r.cycle_id
      ? { id: r.cycle_id, status: r.cycle_status, crop_id: r.crop_id, crop_name: r.crop_name, variety_name: r.variety_name, season_year: r.season_year, sowing_date: r.sowing_date, harvest_from: r.harvest_from, harvest_to: r.harvest_to, harvest_method: r.harvest_method }
      : null,
    open_observations: r.open_observations
  }));
  // Поля одногрупників з режимом «приблизно» — лише назва, культура й загрублена точка (без меж).
  let groupFields: unknown[] = [];
  if (user.role === 'student') {
    const g = await query(
      `SELECT f.id, f.name, f.boundary, f.area_ha, cr.name AS crop_name
         FROM fields f
         JOIN groups gr ON gr.farm_id = f.farm_id AND gr.archived_at IS NULL
         JOIN group_members gm ON gm.group_id = gr.id AND gm.user_id = $1
         LEFT JOIN LATERAL (SELECT crop_id FROM crop_cycles c WHERE c.field_id = f.id ORDER BY c.created_at DESC LIMIT 1) cc ON true
         LEFT JOIN crops cr ON cr.id = cc.crop_id
        WHERE f.privacy_level = 'coarse' AND f.archived_at IS NULL AND NOT ${fieldAccessSql('f', '$1', '$2')}`,
      [user.id, user.role]
    );
    groupFields = g.map((x) => ({
      id: x.id,
      name: x.name,
      crop_name: x.crop_name,
      area_ha: Math.round(Number(x.area_ha)),
      approx_point: x.boundary ? coarsePoint(x.boundary as Polygon) : null,
      precision_note: 'Розташування приблизне (~1 км), межі приховано налаштуванням приватності.'
    }));
  }
  return { items, group_fields: groupFields };
}

async function getField(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const f = await getFieldFor(db, user, id, 'read');
  const cycles = await query(
    `SELECT cc.id, cc.status, cc.crop_id, cr.name AS crop_name, cr.status AS crop_status, cc.variety_id, v.name AS variety_name,
            cc.predecessor_crop_id, pc.name AS predecessor_name, cc.predecessor_status, cc.predecessor_note,
            cc.sowing_date, cc.harvest_from, cc.harvest_to, cc.harvest_method, cc.harvest_note, cc.season_id, s.year AS season_year, s.title AS season_title,
            cc.technology_note, cc.version, cc.updated_at,
            (SELECT CASE WHEN sum(h.area_ha) > 0 THEN sum(h.yield_t_ha * h.area_ha) / sum(h.area_ha) END FROM harvests h WHERE h.crop_cycle_id = cc.id) AS yield_t_ha
       FROM crop_cycles cc JOIN crops cr ON cr.id = cc.crop_id JOIN seasons s ON s.id = cc.season_id
       LEFT JOIN varieties v ON v.id = cc.variety_id LEFT JOIN crops pc ON pc.id = cc.predecessor_crop_id
      WHERE cc.field_id = $1 ORDER BY s.year DESC, cc.created_at DESC`,
    [id]
  );
  const soil = await query('SELECT id, sampled_at, lab, source, is_simulated, metrics, note, created_at FROM soil_tests WHERE field_id = $1 ORDER BY sampled_at DESC', [id]);
  const zones = await query('SELECT id, kind, geometry, note, created_at FROM field_zones WHERE field_id = $1 ORDER BY created_at DESC', [id]);
  const assignments = isStaff(user)
    ? await query(
        `SELECT u.id, u.display_name, u.role, fa.assigned_at FROM field_assignments fa JOIN users u ON u.id = fa.user_id WHERE fa.field_id = $1 ORDER BY u.display_name`,
        [id]
      )
    : [];
  await audit(db, ctx, { action: 'field.view', objectType: 'field', objectId: id });
  return { field: presentField(f as FieldRow & Record<string, unknown>, user), cycles, soil_tests: soil, zones, assignments };
}

async function createField(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(fieldCreateSchema);
  return tx(async (db) => {
    if (b.client_event_id) {
      const existing = await one('SELECT id FROM fields WHERE id = $1', [b.id ?? b.client_event_id], db);
      if (existing) return { field: presentField(await getFieldFor(db, user, existing.id) as any, user), duplicate: true };
    }
    const farmId = await resolveFarmForNewField(db, user, b.farm_id);
    const farm = await getFarmFor(db, user, farmId, 'read');
    // студент створює поле лише у своєму стенді або в господарстві своєї групи
    if (user.role === 'student' && farm.type === 'real') throw forbidden('Студент не може додавати поля реального господарства');
    const g = await resolveGeometry(db, b.boundary, b.area_manual);
    const row = await one<{ id: string }>(
      `INSERT INTO fields (id, farm_id, name, boundary, area_ha, area_source, area_manual_reason, geometry_area_ha,
                           geometry_source, geometry_accuracy_m, geometry_updated_at, centroid_lon, centroid_lat,
                           soil_type, privacy_level, created_by)
       VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $4::jsonb IS NULL THEN NULL ELSE now() END,
               $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        b.id ?? null, farmId, b.name, g.boundary ? JSON.stringify(g.boundary) : null, g.areaHa, g.areaSource, g.manualReason,
        g.geometryAreaHa, g.boundary ? b.geometry_source ?? 'drawn' : null, b.geometry_accuracy_m ?? null,
        g.centroid?.[0] ?? null, g.centroid?.[1] ?? null, b.soil_type ?? null, b.privacy_level ?? 'private', user.id
      ],
      db
    );
    if (b.cadastral_number) {
      if (!isStaff(user)) throw forbidden('Кадастровий номер вносить персонал господарства');
      await query('UPDATE fields SET cadastral_number = $2 WHERE id = $1', [row!.id, normalizeCadastral(b.cadastral_number)], db);
    }
    if (user.role === 'student') {
      await query('INSERT INTO field_assignments (field_id, user_id, assigned_by) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING', [row!.id, user.id], db);
    }
    await audit(db, ctx, { action: 'field.create', objectType: 'field', objectId: row!.id, after: { name: b.name, area_ha: g.areaHa, area_source: g.areaSource, manual_reason: g.manualReason, farm_id: farmId, ...(b.cadastral_number ? { cadastral_number: normalizeCadastral(b.cadastral_number) } : {}) } });
    const f = await getFieldFor(db, user, row!.id);
    return created({ field: presentField(f as any, user) });
  });
}

async function patchField(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(fieldPatchSchema);
  return tx(async (db) => {
    const f = await getFieldFor(db, user, id, 'manage', { forUpdate: true });
    if (f.version !== b.version) {
      throw conflict('Поле вже змінив інший користувач. Перегляньте актуальну версію.', { server: presentField(f as any, user) });
    }
    const before = { name: f.name, area_ha: f.area_ha, area_source: f.area_source, area_manual_reason: f.area_manual_reason, boundary_changed: false, privacy_level: f.privacy_level, soil_type: f.soil_type, cadastral_number: f.cadastral_number ?? null };
    if (b.cadastral_number !== undefined && !isStaff(user)) throw forbidden('Кадастровий номер змінює персонал господарства');
    let boundary = f.boundary as Polygon | null;
    let geometryChanged = false;
    if (b.boundary !== undefined) {
      boundary = b.boundary as Polygon;
      geometryChanged = true;
    }
    const manual = b.area_manual === undefined ? (f.area_source === 'manual' ? { value: f.area_ha, reason: f.area_manual_reason ?? '' } : null) : b.area_manual;
    const g = await resolveGeometry(db, boundary, manual);
    await query(
      `UPDATE fields SET name = COALESCE($2, name), boundary = $3, area_ha = $4, area_source = $5, area_manual_reason = $6,
              geometry_area_ha = $7, geometry_source = CASE WHEN $8 THEN COALESCE($9, geometry_source, 'drawn') ELSE geometry_source END,
              geometry_accuracy_m = CASE WHEN $8 THEN $10 ELSE geometry_accuracy_m END,
              geometry_updated_at = CASE WHEN $8 THEN now() ELSE geometry_updated_at END,
              centroid_lon = $11, centroid_lat = $12,
              soil_type = CASE WHEN $15 THEN $13 ELSE soil_type END,
              privacy_level = COALESCE($14, privacy_level),
              updated_at = now(), version = version + 1
        WHERE id = $1`,
      [
        id, b.name ?? null, g.boundary ? JSON.stringify(g.boundary) : null, g.areaHa, g.areaSource, g.manualReason, g.geometryAreaHa,
        geometryChanged, b.geometry_source ?? null, b.geometry_accuracy_m ?? null, g.centroid?.[0] ?? null, g.centroid?.[1] ?? null,
        b.soil_type ?? null, b.privacy_level ?? null, 'soil_type' in b
      ],
      db
    );
    if (b.cadastral_number !== undefined) await query('UPDATE fields SET cadastral_number = $2 WHERE id = $1', [id, b.cadastral_number ? normalizeCadastral(b.cadastral_number) : null], db);
    const after = await getFieldFor(db, user, id);
    await audit(db, ctx, {
      action: 'field.update',
      objectType: 'field',
      objectId: id,
      before,
      after: { name: after.name, area_ha: after.area_ha, area_source: after.area_source, area_manual_reason: after.area_manual_reason, boundary_changed: geometryChanged, privacy_level: after.privacy_level, soil_type: after.soil_type, cadastral_number: after.cadastral_number ?? null }
    });
    return { field: presentField(after as any, user) };
  });
}

async function archiveField(ctx: Ctx, archive: boolean) {
  const user = me(ctx);
  const id = idParam(ctx);
  return tx(async (db) => {
    await getFieldFor(db, user, id, 'manage', { forUpdate: true });
    await query(`UPDATE fields SET archived_at = ${archive ? 'now()' : 'NULL'}, updated_at = now(), version = version + 1 WHERE id = $1`, [id], db);
    await audit(db, ctx, { action: archive ? 'field.archive' : 'field.unarchive', objectType: 'field', objectId: id });
    return { field: presentField((await getFieldFor(db, user, id)) as any, user) };
  });
}

async function addAssignment(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ user_id: v.uuid() }));
  return tx(async (db) => {
    const f = await getFieldFor(db, user, id, 'read');
    if (!(user.role === 'admin' || (isStaff(user) && f.is_member))) throw forbidden('Призначати поля можуть працівники господарства');
    const target = await one<{ id: string; role: string }>("SELECT id, role FROM users WHERE id = $1 AND status = 'active'", [b.user_id], db);
    if (!target) throw notFound('Користувача не знайдено');
    await query('INSERT INTO field_assignments (field_id, user_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, b.user_id, user.id], db);
    await audit(db, ctx, { action: 'field.assign', objectType: 'field', objectId: id, after: { user_id: b.user_id } });
    await notifyUsers(db, [b.user_id], { category: 'learning', type: 'field_assigned', title: `Вам призначено поле «${f.name}» для практики`, fieldId: id, link: `/fields/${id}`, dedupeKey: `assign:${id}:${b.user_id}` });
    return created({ ok: true });
  });
}

async function removeAssignment(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const uid = idParam(ctx, 'userId');
  return tx(async (db) => {
    const f = await getFieldFor(db, user, id, 'read');
    if (!(user.role === 'admin' || (isStaff(user) && f.is_member))) throw forbidden();
    await query('DELETE FROM field_assignments WHERE field_id = $1 AND user_id = $2', [id, uid], db);
    await audit(db, ctx, { action: 'field.unassign', objectType: 'field', objectId: id, after: { user_id: uid } });
    return { ok: true };
  });
}

const soilMetricSchema = v.object({
  name: v.string({ min: 1, max: 60 }),
  value: v.number({ min: -1000, max: 100000 }),
  unit: v.enum(['ph', 'pct', 'kg_ha', 'mg_kg', 'cmol_kg', 'g_cm3'] as const),
  method: v.string({ min: 2, max: 200 })
});

const soilSchema = v.object({
  sampled_at: v.date({ min: '1990-01-01' }),
  lab: v.optional(v.string({ max: 200 })),
  source: v.optional(v.string({ max: 300 })),
  is_simulated: v.optional(v.boolean()),
  metrics: v.array(soilMetricSchema, { max: 30 }),
  note: v.optional(v.string({ max: 2000 }))
});

async function addSoilTest(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(soilSchema);
  if (!b.is_simulated && !b.lab && !b.source) throw unprocessable('Вкажіть лабораторію або джерело аналізу, або позначте профіль як навчальний (симуляційний)');
  if (b.metrics.some((m) => m.name.toLowerCase() === 'ph' && (m.value < 0 || m.value > 14))) throw unprocessable('pH має бути в діапазоні 0–14');
  return tx(async (db) => {
    await getFieldFor(db, user, id, 'record');
    const row = await one(
      `INSERT INTO soil_tests (field_id, sampled_at, lab, source, is_simulated, metrics, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, b.sampled_at, b.lab ?? null, b.source ?? null, b.is_simulated ?? false, JSON.stringify(b.metrics), b.note ?? null, user.id],
      db
    );
    await query(
      `UPDATE fields SET soil_status = CASE WHEN $2 THEN 'simulated' ELSE 'known' END, updated_at = now(), version = version + 1 WHERE id = $1`,
      [id, b.is_simulated ?? false],
      db
    );
    await audit(db, ctx, { action: 'soil.add', objectType: 'field', objectId: id, after: row });
    return created(row);
  });
}

async function markSoilUnknown(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  return tx(async (db) => {
    await getFieldFor(db, user, id, 'record');
    await query(`UPDATE fields SET soil_unknown_marked_at = now(), updated_at = now(), version = version + 1 WHERE id = $1`, [id], db);
    await audit(db, ctx, { action: 'soil.mark_unknown', objectType: 'field', objectId: id });
    return { ok: true };
  });
}

const zoneSchema = v.object({
  id: v.optional(v.uuid()),
  kind: v.enum(['waterlogging', 'compaction', 'erosion', 'stones', 'ruts', 'nonstandard', 'other'] as const),
  geometry: v.any(),
  note: v.optional(v.string({ max: 1000 })),
  client_event_id: v.optional(v.uuid())
});

export async function createZone(db: Queryable, user: AuthUser, fieldId: string, b: { id?: string; kind: string; geometry: unknown; note?: string; client_event_id?: string }, ctx: Ctx | null) {
  await getFieldFor(db, user, fieldId, 'record');
  let geometry: unknown = b.geometry;
  if (!isPoint(b.geometry)) {
    const check = validateFieldPolygon(b.geometry);
    if (!check.ok) throw unprocessable(`Зона: ${check.problems.join(' ')}`);
    geometry = check.polygon;
  }
  if (b.client_event_id) {
    const ex = await one('SELECT * FROM field_zones WHERE client_event_id = $1', [b.client_event_id], db);
    if (ex) {
      if (ex.created_by !== user.id) throw conflict('Ідентифікатор події вже використано');
      await getFieldFor(db, user, ex.field_id, 'read');
      return ex;
    }
  }
  const row = await one(
    `INSERT INTO field_zones (id, field_id, kind, geometry, note, created_by, client_event_id)
     VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7) RETURNING *`,
    [b.id ?? null, fieldId, b.kind, JSON.stringify(geometry), b.note ?? null, user.id, b.client_event_id ?? null],
    db
  );
  await audit(db, ctx, { action: 'zone.create', objectType: 'field', objectId: fieldId, after: { kind: b.kind, note: b.note ?? null } }, { id: user.id, role: user.role });
  return row;
}

async function addZone(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(zoneSchema);
  return tx(async (db) => created(await createZone(db, user, id, b, ctx)));
}

async function fieldHistory(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  await getFieldFor(getPool(), user, id, 'read');
  const showActors = isStaff(user);
  const rows = await query(
    `SELECT a.id, a.at, a.action, a.object_type, a.object_id, a.before_json, a.after_json, a.actor_role,
            CASE WHEN $2 OR a.actor_id = $3 THEN u.display_name ELSE NULL END AS actor_name
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
      WHERE ((a.object_type = 'field' AND a.object_id = $1)
         OR (a.object_type IN ('operation', 'observation', 'cycle', 'plan', 'harvest') AND a.after_json->>'field_id' = $1))
        AND a.action <> 'field.view' AND a.action NOT LIKE 'consultant.%'
      ORDER BY a.at DESC LIMIT 200`,
    [id, showActors, user.id]
  );
  return { items: showActors ? rows : rows.map((r) => ({ ...r, before_json: stripStaffOnly(r.before_json), after_json: stripStaffOnly(r.after_json) })) };
}

async function listFarms(ctx: Ctx) {
  const user = me(ctx);
  const rows = await query(
    `SELECT f.id, f.name, f.type, f.region, f.timezone,
            EXISTS (SELECT 1 FROM farm_members m WHERE m.farm_id = f.id AND m.user_id = $1) AS is_member,
            (SELECT count(*) FROM fields x WHERE x.farm_id = f.id AND x.archived_at IS NULL)::int AS fields_count
       FROM farms f
      WHERE $2 = 'admin'
         OR f.id IN (SELECT farm_id FROM farm_members WHERE user_id = $1)
         OR f.id IN (SELECT g.farm_id FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.user_id = $1)
         OR (f.type = 'virtual' AND f.created_by = $1)
      ORDER BY f.name`,
    [user.id, user.role]
  );
  return { items: rows };
}

const farmSchema = v.object({
  name: v.string({ min: 2, max: 120 }),
  type: v.enum(['virtual', 'educational', 'real'] as const),
  region: v.optional(v.string({ max: 120 })),
  timezone: v.optional(v.enum(['Europe/Kyiv'] as const))
});

async function createFarm(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(farmSchema);
  if (!['admin', 'manager'].includes(user.role) && b.type !== 'virtual') throw forbidden('Створювати навчальні та реальні господарства може керівник або адміністратор');
  return tx(async (db) => {
    const f = await one(
      `INSERT INTO farms (name, type, region, timezone, created_by, responsible_user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [b.name, b.type, b.region ?? null, b.timezone ?? 'Europe/Kyiv', user.id, isStaff(user) ? user.id : null],
      db
    );
    if (isStaff(user)) await query('INSERT INTO farm_members (farm_id, user_id) VALUES ($1, $2)', [f.id, user.id], db);
    await audit(db, ctx, { action: 'farm.create', objectType: 'farm', objectId: f.id, after: f });
    return created(f);
  });
}

async function farmPeople(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const farm = await getFarmFor(getPool(), user, id, 'read');
  if (!(user.role === 'admin' || (isStaff(user) && farm.is_member))) throw forbidden();
  const students = await query(
    `SELECT DISTINCT u.id, u.display_name, u.study_year, g.name AS group_name
       FROM users u JOIN group_members gm ON gm.user_id = u.id JOIN groups g ON g.id = gm.group_id
      WHERE g.farm_id = $1 AND u.status = 'active' ORDER BY u.display_name`,
    [id]
  );
  const staff = await query(
    `SELECT u.id, u.display_name, u.role FROM farm_members m JOIN users u ON u.id = m.user_id WHERE m.farm_id = $1 ORDER BY u.display_name`,
    [id]
  );
  return { students, staff };
}

export function registerFieldRoutes(r: Router): void {
  r.get('/api/v1/farms', listFarms, { auth: true });
  r.post('/api/v1/farms', createFarm, { auth: true });
  r.get('/api/v1/farms/:id/people', farmPeople, { auth: true });
  r.get('/api/v1/fields', listFields, { auth: true });
  r.post('/api/v1/fields', createField, { auth: true });
  r.get('/api/v1/fields/:id', getField, { auth: true });
  r.patch('/api/v1/fields/:id', patchField, { auth: true });
  r.post('/api/v1/fields/:id/archive', (ctx) => archiveField(ctx, true), { auth: true });
  r.post('/api/v1/fields/:id/unarchive', (ctx) => archiveField(ctx, false), { auth: true });
  r.post('/api/v1/fields/:id/assignments', addAssignment, { auth: true });
  r.delete('/api/v1/fields/:id/assignments/:userId', removeAssignment, { auth: true });
  r.post('/api/v1/fields/:id/soil-tests', addSoilTest, { auth: true });
  r.post('/api/v1/fields/:id/soil-unknown', markSoilUnknown, { auth: true });
  r.post('/api/v1/fields/:id/zones', addZone, { auth: true });
  r.get('/api/v1/fields/:id/history', fieldHistory, { auth: true });
}
