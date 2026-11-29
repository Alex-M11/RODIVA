// Супутниковий моніторинг поля: пошук сцен Sentinel-2, обробка NDVI лише в межах поля (тайли COG
// частинами), збереження метаданих і статистики, аномалії → сповіщення «потрібен огляд» (ТЗ §5.12, §11.3).
import { config } from '../../config.js';
import { getPool, one, query, type Queryable } from '../../db/pool.js';
import type { Polygon } from '../../../../shared/src/geo.js';
import { addDays, dateInTz } from '../../../../shared/src/dates.js';
import {
  detectAnomalies, detectBoaOffset, fieldNdviStats, NDVI_METHOD, projectPolygon, ringsBbox, windowFor,
  type FieldNdviStats, type GeoGrid, type RasterWindow, type SeriesPoint
} from '../../../../shared/src/satellite.js';
import { fieldRecipients } from '../access.js';
import { notifyUsers } from '../notifications/notify.js';
import { GeoTiff, httpRangeSource, type RangeSource } from './cog.js';
import { searchScenes, type AssetRef, type SceneItem } from './stac.js';

export class SatelliteUnavailable extends Error {}

/** Найбільше вікно, яке обробляємо за раз (пікселі 10 м з запасом): ~40 × 40 км. */
const MAX_WINDOW_PX = 4_000_000;
/** Запас навколо поля для визначення зсуву відбиття за пікселями (100 × 10 м = 1 км). */
const OFFSET_MARGIN_PX = 100;

export interface ProcessedScene {
  stats: FieldNdviStats;
  meta: Record<string, unknown>;
}

function gridOf(a: AssetRef, tiff: GeoTiff): GeoGrid {
  if (a.transform) return { x0: a.transform[2], y0: a.transform[5], dx: a.transform[0], dy: a.transform[4] };
  if (tiff.info.grid) return tiff.info.grid;
  throw new SatelliteUnavailable('Знімок без геоприв’язки');
}

/** Відкриття COG за адресою (у тестах підміняється). */
export type SourceFactory = (url: string, stats: { bytes: number; requests: number }) => RangeSource;
let sourceFactory: SourceFactory = (url, stats) => httpRangeSource(url, { stats, timeoutMs: 30_000 });
export function setSourceFactory(f: SourceFactory | null): void {
  sourceFactory = f ?? ((url, stats) => httpRangeSource(url, { stats, timeoutMs: 30_000 }));
}

/** NDVI поля за однією сценою: читаються лише тайли червоного, NIR і SCL, що перетинають поле. */
export async function processScene(polygon: Polygon, item: SceneItem): Promise<ProcessedScene> {
  const dl = { bytes: 0, requests: 0 };
  const [red, nir, scl] = await Promise.all([
    GeoTiff.open(sourceFactory(item.red.href, dl)),
    GeoTiff.open(sourceFactory(item.nir.href, dl)),
    item.scl ? GeoTiff.open(sourceFactory(item.scl.href, dl)) : Promise.resolve(null)
  ]);
  const epsg = item.epsg ?? red.info.epsg;
  if (!epsg) throw new SatelliteUnavailable('Невідома система координат знімка');
  const rings = projectPolygon(polygon, epsg);
  const fb = ringsBbox(rings);
  const redGrid = gridOf(item.red, red);
  const nirGrid = gridOf(item.nir, nir);
  const win = windowFor(redGrid, fb, red.info.width, red.info.height, OFFSET_MARGIN_PX);
  if (!win) throw new SatelliteUnavailable('Поле поза межами знімка');
  if (win.width * win.height > MAX_WINDOW_PX) throw new SatelliteUnavailable('Поле завелике для обробки за один знімок');
  const nirWin = windowFor(nirGrid, fb, nir.info.width, nir.info.height, OFFSET_MARGIN_PX) ?? win;
  const sclGrid = scl ? gridOf(item.scl!, scl) : null;
  const sclWin = scl && sclGrid ? windowFor(sclGrid, fb, scl.info.width, scl.info.height, 2) : null;
  const [redData, nirData, sclData] = await Promise.all([
    red.readWindow(win.col0, win.row0, win.width, win.height),
    nir.readWindow(nirWin.col0, nirWin.row0, nirWin.width, nirWin.height),
    scl && sclWin ? scl.readWindow(sclWin.col0, sclWin.row0, sclWin.width, sclWin.height) : Promise.resolve(null)
  ]);
  const redW: RasterWindow = { grid: redGrid, ...win, data: redData };
  const nirW: RasterWindow = { grid: nirGrid, ...nirWin, data: nirData };
  const sclW: RasterWindow | null = sclData && sclWin && sclGrid ? { grid: sclGrid, ...sclWin, data: sclData } : null;
  const nodata = item.red.nodata ?? red.info.nodata ?? 0;
  const off = detectBoaOffset(redData, item.processing_baseline, nodata);
  const scale = item.red.scale || 0.0001;
  const stats = fieldNdviStats(rings, redW, nirW, sclW, { scale, offset: -off.offsetDn * scale, nodata });
  return {
    stats,
    meta: {
      platform: item.platform,
      processing_baseline: item.processing_baseline,
      epsg,
      item_url: item.self_url,
      thumbnail: item.thumbnail,
      resolution_m: Math.abs(redGrid.dx),
      method: NDVI_METHOD.id,
      boa_offset_dn: off.offsetDn,
      boa_offset_mode: off.mode,
      cloud_mask: Boolean(sclW),
      downloaded_kb: Math.round(dl.bytes / 1024),
      requests: dl.requests
    }
  };
}

export interface FieldGeo {
  id: string;
  name: string;
  boundary: Polygon | null;
  timezone: string;
  crop_id: string | null;
}

export async function fieldGeo(db: Queryable, fieldId: string): Promise<FieldGeo | null> {
  return one<FieldGeo>(
    `SELECT f.id, f.name, f.boundary, fm.timezone,
            (SELECT cc.crop_id FROM crop_cycles cc WHERE cc.field_id = f.id AND cc.status IN ('planned', 'sown') ORDER BY cc.created_at DESC LIMIT 1) AS crop_id
       FROM fields f JOIN farms fm ON fm.id = f.farm_id WHERE f.id = $1`,
    [fieldId],
    db
  );
}

export interface RefreshResult {
  found: number;
  processed: number;
  skipped: number;
  failed: number;
  anomalies: number;
  errors: string[];
}

/** Знайти нові сцени поля, обробити до maxScenes найновіших, оновити аномалії. */
export async function refreshField(
  db: Queryable,
  fieldId: string,
  opts: { now?: Date; lookbackDays?: number; maxScenes?: number; requestedBy?: string | null; source?: 'user' | 'job' } = {}
): Promise<RefreshResult> {
  const now = opts.now ?? new Date();
  const f = await fieldGeo(db, fieldId);
  if (!f) throw new SatelliteUnavailable('Поле не знайдено');
  if (!f.boundary) throw new SatelliteUnavailable('У поля немає меж — знімки неможливо прив’язати');
  const log = await one<{ id: string }>(
    `INSERT INTO satellite_refreshes (field_id, requested_by, source) VALUES ($1, $2, $3) RETURNING id`,
    [f.id, opts.requestedBy ?? null, opts.source ?? 'user'],
    db
  );
  const result: RefreshResult = { found: 0, processed: 0, skipped: 0, failed: 0, anomalies: 0, errors: [] };
  try {
    const to = dateInTz(now, f.timezone);
    const from = addDays(to, -(opts.lookbackDays ?? config.satelliteLookbackDays));
    const items = await searchScenes({ stacUrl: config.stacUrl, polygon: f.boundary, from, to, maxCloud: config.satelliteMaxCloud });
    result.found = items.length;
    const known = new Map(
      (await query<{ scene_id: string; quality: string; created_at: Date }>('SELECT scene_id, quality, created_at FROM satellite_scenes WHERE field_id = $1', [f.id], db)).map((r) => [r.scene_id, r])
    );
    const todo = items.filter((it) => {
      const k = known.get(it.id);
      // невдалі спроби повторюємо не частіше за раз на добу
      return !k || (k.quality === 'failed' && now.getTime() - new Date(k.created_at).getTime() > 24 * 3600_000);
    });
    result.skipped = items.length - todo.length;
    for (const it of todo.slice(0, opts.maxScenes ?? config.satelliteMaxScenes)) {
      try {
        const p = await processScene(f.boundary, it);
        const s = p.stats;
        await query(
          `INSERT INTO satellite_scenes (field_id, provider, collection, scene_id, captured_at, cloud_pct, field_cloud_pct, valid_pct, quality,
                                         ndvi_mean, ndvi_median, ndvi_p10, ndvi_p90, ndvi_min, ndvi_max, ndvi_std, pixels_total, pixels_valid, zones, meta, error, processed_at)
           VALUES ($1, 'earth-search', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, NULL, now())
           ON CONFLICT (field_id, scene_id) DO UPDATE SET field_cloud_pct = EXCLUDED.field_cloud_pct, valid_pct = EXCLUDED.valid_pct, quality = EXCLUDED.quality,
             ndvi_mean = EXCLUDED.ndvi_mean, ndvi_median = EXCLUDED.ndvi_median, ndvi_p10 = EXCLUDED.ndvi_p10, ndvi_p90 = EXCLUDED.ndvi_p90,
             ndvi_min = EXCLUDED.ndvi_min, ndvi_max = EXCLUDED.ndvi_max, ndvi_std = EXCLUDED.ndvi_std, pixels_total = EXCLUDED.pixels_total,
             pixels_valid = EXCLUDED.pixels_valid, zones = EXCLUDED.zones, meta = EXCLUDED.meta, error = NULL, processed_at = now()`,
          [
            f.id, it.collection, it.id, it.datetime, it.cloud_pct, s.field_cloud_pct, s.valid_pct, s.quality,
            s.ndvi?.mean ?? null, s.ndvi?.median ?? null, s.ndvi?.p10 ?? null, s.ndvi?.p90 ?? null, s.ndvi?.min ?? null, s.ndvi?.max ?? null, s.ndvi?.std ?? null,
            s.pixels_total, s.pixels_valid, JSON.stringify(s.zones), JSON.stringify(p.meta)
          ],
          db
        );
        result.processed++;
      } catch (e) {
        result.failed++;
        result.errors.push(`${it.datetime.slice(0, 10)}: ${(e as Error).message}`);
        await query(
          `INSERT INTO satellite_scenes (field_id, provider, collection, scene_id, captured_at, cloud_pct, quality, meta, error)
           VALUES ($1, 'earth-search', $2, $3, $4, $5, 'failed', $6, $7)
           ON CONFLICT (field_id, scene_id) DO UPDATE SET quality = 'failed', error = EXCLUDED.error, created_at = now()`,
          [f.id, it.collection, it.id, it.datetime, it.cloud_pct, JSON.stringify({ platform: it.platform, item_url: it.self_url, thumbnail: it.thumbnail }), (e as Error).message.slice(0, 500)],
          db
        );
      }
    }
    // справжні знімки замінюють навчальний синтетичний ряд, щоб їх не змішувати
    if (result.processed) await query(`DELETE FROM satellite_scenes WHERE field_id = $1 AND provider = 'demo'`, [f.id], db);
    result.anomalies = await updateAnomalies(db, f, now);
    return result;
  } catch (e) {
    await query('UPDATE satellite_refreshes SET finished_at = now(), error = $2 WHERE id = $1', [log!.id, (e as Error).message.slice(0, 500)], db);
    throw e;
  } finally {
    await query('UPDATE satellite_refreshes SET finished_at = COALESCE(finished_at, now()), result = $2 WHERE id = $1', [log!.id, JSON.stringify(result)], db);
  }
}

interface SceneRow {
  id: string;
  scene_id: string;
  captured_at: Date;
  quality: SeriesPoint['quality'];
  ndvi_mean: number | null;
  ndvi_median: number | null;
  zones: SeriesPoint['zones'];
  valid_pct: number | null;
}

export async function seriesOf(db: Queryable, fieldId: string, tz: string): Promise<Array<SeriesPoint & { id: string }>> {
  const rows = await query<SceneRow>(
    `SELECT id, scene_id, captured_at, quality, ndvi_mean, ndvi_median, zones, valid_pct FROM satellite_scenes
      WHERE field_id = $1 ORDER BY captured_at`,
    [fieldId],
    db
  );
  return rows.map((r) => ({
    id: r.id,
    scene_id: r.scene_id,
    date: dateInTz(new Date(r.captured_at), tz),
    quality: r.quality,
    mean: r.ndvi_mean,
    median: r.ndvi_median,
    zones: r.zones,
    valid_pct: r.valid_pct
  }));
}

/** Хто отримує підказку «потрібен огляд»: призначені на поле та агрономи/викладачі господарства. */
export async function satelliteRecipients(db: Queryable, fieldId: string): Promise<string[]> {
  const staff = await query<{ id: string }>(
    `SELECT u.id FROM fields f JOIN farm_members m ON m.farm_id = f.farm_id JOIN users u ON u.id = m.user_id
      WHERE f.id = $1 AND u.role IN ('agronomist', 'teacher') AND u.status = 'active'`,
    [fieldId],
    db
  );
  return [...new Set([...(await fieldRecipients(db, fieldId)), ...staff.map((s) => s.id)])];
}

/** Аномалії останнього придатного кадру → записи «потрібен огляд» і сповіщення (без повторів). */
export async function updateAnomalies(db: Queryable, f: FieldGeo, now = new Date()): Promise<number> {
  const series = await seriesOf(db, f.id, f.timezone);
  const { scene_id, anomalies } = detectAnomalies(series);
  if (!scene_id || !anomalies.length) return 0;
  const scene = series.find((s) => s.scene_id === scene_id)!;
  let created = 0;
  for (const a of anomalies) {
    const row = await one<{ id: string }>(
      `INSERT INTO satellite_anomalies (field_id, scene_id, kind, zone, value, reference, delta, text)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING id`,
      [f.id, scene.id, a.kind, a.zone, a.value, a.reference, a.delta, a.text],
      db
    );
    if (!row) continue;
    created++;
    await notifyUsers(db, await satelliteRecipients(db, f.id), {
      category: 'scouting',
      type: 'satellite_anomaly',
      title: `Супутник: огляньте поле ${f.name}`,
      body: `${a.text} Джерело: Sentinel-2, знімок ${scene.date.slice(8, 10)}.${scene.date.slice(5, 7)}.`,
      fieldId: f.id,
      cropId: f.crop_id,
      link: `/fields/${f.id}?tab=satellite`,
      fireAt: now,
      dedupeKey: `satellite:${row.id}`
    });
  }
  return created;
}

/**
 * Фонове завдання: нові знімки для полів з культурою в сезоні (кілька сцен за раз, без перевантаження).
 * Мережеві запити тривають довго, тож записи йдуть без загальної транзакції завдання (кожен — атомарний).
 */
export async function satelliteJob(_tx: Queryable | null, now = new Date()): Promise<{ fields: number; processed: number; anomalies: number; failed: number }> {
  const db = getPool();
  const fields = await query<{ id: string }>(
    `SELECT DISTINCT f.id FROM fields f JOIN crop_cycles cc ON cc.field_id = f.id AND cc.status IN ('planned', 'sown')
      WHERE f.archived_at IS NULL AND f.boundary IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM satellite_refreshes r WHERE r.field_id = f.id AND r.started_at > $1::timestamptz - interval '6 hours')`,
    [now],
    db
  );
  const out = { fields: fields.length, processed: 0, anomalies: 0, failed: 0 };
  for (const f of fields) {
    try {
      const r = await refreshField(db, f.id, { now, lookbackDays: 20, maxScenes: 2, source: 'job' });
      out.processed += r.processed;
      out.anomalies += r.anomalies;
      out.failed += r.failed;
    } catch {
      out.failed++;
    }
  }
  return out;
}
