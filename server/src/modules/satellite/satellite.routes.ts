// Супутниковий моніторинг поля (ТЗ §5.12, §11.3, §18.1 GET /api/v1/satellite?field_id=…): історія знімків
// з метаданими, NDVI в динаміці, зони, аномалії «потрібен огляд» і їх перегляд агрономом.
import { config } from '../../config.js';
import { getPool, one, query } from '../../db/pool.js';
import { Router, HttpError, badRequest, idParam, me, notFound, tooMany, type Ctx } from '../../http/core.js';
import { fieldAccessSql, getFieldFor, isStaff, REVIEWERS } from '../access.js';
import { audit } from '../audit/audit.js';
import { v } from '../../../../shared/src/validation.js';
import {
  DEMO_SATELLITE_SOURCE, NDVI_METHOD, SATELLITE_DISCLAIMER, SATELLITE_SOURCE, ndviContext, trend, usable
} from '../../../../shared/src/satellite.js';
import { refreshField, SatelliteUnavailable, seriesOf } from './satellite.service.js';
import { StacError } from './stac.js';

const SCENE_COLS = `id, provider, collection, scene_id, captured_at, cloud_pct, field_cloud_pct, valid_pct, quality,
  ndvi_mean, ndvi_median, ndvi_p10, ndvi_p90, ndvi_min, ndvi_max, ndvi_std, pixels_total, pixels_valid, zones, meta, error, processed_at`;

async function fieldSatellite(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const f = await getFieldFor(db, user, id, 'read');
  const scenes = await query(`SELECT ${SCENE_COLS} FROM satellite_scenes WHERE field_id = $1 ORDER BY captured_at DESC LIMIT 200`, [f.id]);
  const series = await seriesOf(db, f.id, f.farm_timezone);
  const ok = series.filter(usable);
  const latestPoint = ok[ok.length - 1] ?? null;
  const latest = latestPoint ? scenes.find((s) => s.id === latestPoint.id) ?? null : null;
  const anomalies = await query(
    `SELECT a.id, a.kind, a.zone, a.value, a.reference, a.delta, a.text, a.status, a.review_note, a.reviewed_at, a.created_at, a.observation_id,
            u.display_name AS reviewed_by_name, s.captured_at
       FROM satellite_anomalies a JOIN satellite_scenes s ON s.id = a.scene_id LEFT JOIN users u ON u.id = a.reviewed_by
      WHERE a.field_id = $1 ORDER BY a.created_at DESC LIMIT 50`,
    [f.id]
  );
  const lastRefresh = await one(
    'SELECT started_at, finished_at, result, error, source FROM satellite_refreshes WHERE field_id = $1 ORDER BY started_at DESC LIMIT 1',
    [f.id]
  );
  const demo = scenes.length > 0 && scenes.every((s) => s.provider === 'demo');
  return {
    enabled: config.satelliteEnabled,
    has_boundary: Boolean(f.boundary),
    source: demo ? DEMO_SATELLITE_SOURCE : SATELLITE_SOURCE,
    demo,
    method: NDVI_METHOD,
    disclaimer: SATELLITE_DISCLAIMER,
    timezone: f.farm_timezone,
    latest,
    context: latest ? ndviContext(latest.ndvi_mean) : null,
    trend: trend(series),
    series: series.map((p) => ({ id: p.id, date: p.date, quality: p.quality, mean: p.mean, median: p.median, valid_pct: p.valid_pct })),
    scenes,
    anomalies,
    last_refresh: lastRefresh,
    can_refresh: config.satelliteEnabled && Boolean(f.boundary) && !f.archived_at,
    can_review: REVIEWERS.includes(user.role) || (isStaff(user) && f.is_member)
  };
}

async function refresh(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const f = await getFieldFor(db, user, id, 'read');
  if (!config.satelliteEnabled) throw new HttpError(503, 'Супутниковий модуль вимкнено налаштуваннями сервера', 'satellite_disabled');
  if (!f.boundary) throw new HttpError(422, 'У поля немає меж — знімки неможливо прив’язати до місця', 'no_boundary');
  if (f.archived_at) throw new HttpError(409, 'Поле в архіві', 'archived');
  // невдалі спроби (наприклад, фонове завдання без інтернету) не забороняють повторити вручну
  const last = await one<{ started_at: Date }>('SELECT started_at FROM satellite_refreshes WHERE field_id = $1 AND error IS NULL ORDER BY started_at DESC LIMIT 1', [f.id]);
  const cooldownMs = config.satelliteCooldownMin * 60_000;
  if (last && cooldownMs > 0 && Date.now() - new Date(last.started_at).getTime() < cooldownMs) {
    const wait = Math.ceil((cooldownMs - (Date.now() - new Date(last.started_at).getTime())) / 60_000);
    throw tooMany(`Знімки цього поля щойно оновлювалися. Спробуйте за ${wait} хв.`, wait * 60);
  }
  try {
    const result = await refreshField(db, f.id, { requestedBy: user.id, source: 'user' });
    await audit(db, ctx, { action: 'satellite.refresh', objectType: 'field', objectId: f.id, after: result });
    return { result };
  } catch (e) {
    if (e instanceof StacError || e instanceof SatelliteUnavailable) throw new HttpError(503, e.message, 'satellite_unavailable');
    throw e;
  }
}

const ReviewBody = v.object({
  status: v.enum(['reviewed', 'dismissed'] as const),
  note: v.optional(v.string({ max: 1000 })),
  observation_id: v.optional(v.uuid())
});

async function review(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const a = await one<{ id: string; field_id: string; status: string }>('SELECT id, field_id, status FROM satellite_anomalies WHERE id = $1', [id]);
  if (!a) throw notFound();
  const f = await getFieldFor(db, user, a.field_id, 'read');
  if (!(REVIEWERS.includes(user.role) || (isStaff(user) && f.is_member))) throw new HttpError(403, 'Позначати перевірку може агроном або викладач', 'forbidden');
  const b = await ctx.body(ReviewBody);
  if (b.observation_id) {
    const obs = await one('SELECT id FROM observations WHERE id = $1 AND field_id = $2', [b.observation_id, a.field_id]);
    if (!obs) throw badRequest('Спостереження не належить цьому полю');
  }
  const row = await one(
    `UPDATE satellite_anomalies SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now(), observation_id = COALESCE($5, observation_id)
      WHERE id = $1 RETURNING id, status, review_note, reviewed_at, observation_id`,
    [a.id, b.status, b.note ?? null, user.id, b.observation_id ?? null]
  );
  await audit(db, ctx, { action: 'satellite.anomaly.review', objectType: 'satellite_anomaly', objectId: a.id, before: { status: a.status }, after: row });
  return row;
}

/** Огляд для всіх доступних полів: останній придатний знімок, динаміка, відкриті аномалії. */
async function overview(ctx: Ctx) {
  const user = me(ctx);
  const fieldId = ctx.query.get('field_id');
  if (fieldId) {
    ctx.params = { id: fieldId };
    return fieldSatellite(ctx);
  }
  const db = getPool();
  const fields = await query(
    `SELECT f.id, f.name, f.area_ha, (f.boundary IS NOT NULL) AS has_boundary, fm.timezone,
            (SELECT cr.name FROM crop_cycles cc JOIN crops cr ON cr.id = cc.crop_id WHERE cc.field_id = f.id AND cc.status IN ('planned', 'sown') ORDER BY cc.created_at DESC LIMIT 1) AS crop_name,
            (SELECT count(*)::int FROM satellite_anomalies a WHERE a.field_id = f.id AND a.status = 'open') AS open_anomalies,
            (SELECT max(started_at) FROM satellite_refreshes r WHERE r.field_id = f.id) AS refreshed_at
       FROM fields f JOIN farms fm ON fm.id = f.farm_id
      WHERE f.archived_at IS NULL AND ${fieldAccessSql('f', '$1', '$2')}
      ORDER BY f.name`,
    [user.id, user.role]
  );
  const items = [];
  for (const f of fields) {
    const series = await seriesOf(db, f.id, f.timezone);
    const ok = series.filter(usable);
    const last = ok[ok.length - 1] ?? null;
    const demo = series.length > 0 && (await one<{ n: number }>(`SELECT count(*)::int AS n FROM satellite_scenes WHERE field_id = $1 AND provider <> 'demo'`, [f.id]))?.n === 0;
    items.push({
      id: f.id,
      name: f.name,
      area_ha: f.area_ha,
      crop_name: f.crop_name,
      has_boundary: f.has_boundary,
      scenes: series.length,
      latest: last ? { date: last.date, mean: last.mean, quality: last.quality } : null,
      trend: trend(series),
      sparkline: ok.slice(-12).map((p) => ({ date: p.date, mean: p.mean })),
      open_anomalies: f.open_anomalies,
      refreshed_at: f.refreshed_at,
      demo
    });
  }
  return { enabled: config.satelliteEnabled, source: SATELLITE_SOURCE, method: NDVI_METHOD, disclaimer: SATELLITE_DISCLAIMER, items };
}

export function registerSatelliteRoutes(r: Router): void {
  r.get('/api/v1/satellite', overview, { auth: true });
  r.get('/api/v1/fields/:id/satellite', fieldSatellite, { auth: true });
  r.post('/api/v1/fields/:id/satellite/refresh', refresh, { auth: true });
  r.post('/api/v1/satellite/anomalies/:id/review', review, { auth: true });
}
