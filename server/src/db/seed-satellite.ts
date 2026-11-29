// Демо-дані супутникового модуля: навчальний синтетичний ряд NDVI для полів №3 і №7 (позначений як демо —
// не справжні знімки). Справжні сцени Sentinel-2 замінюють його після «Оновити знімки» з інтернетом.
import type pg from 'pg';
import { one } from './pool.js';
import { NDVI_METHOD, ZONES, qualityOf, type ZoneId } from '../../../shared/src/satellite.js';
import { updateAnomalies, fieldGeo } from '../modules/satellite/satellite.service.js';

interface DemoScene {
  date: string;
  cloud: number; // хмарність сцени, %
  valid: number; // чисті пікселі поля, %
  mean: number;
  zones?: Partial<Record<ZoneId, number>>;
}

const SPREAD: Record<ZoneId, number> = { nw: 0.01, n: 0.02, ne: -0.01, w: 0.0, c: 0.015, e: -0.005, sw: -0.015, s: 0.01, se: 0.005 };

function zonesFor(mean: number, pixels: number, override: Partial<Record<ZoneId, number>> = {}) {
  return ZONES.map((z) => ({ id: z.id, label: z.label, mean: Math.round((override[z.id] ?? mean + SPREAD[z.id] * (mean > 0.2 ? 2 : 1)) * 1000) / 1000, count: Math.round(pixels / 9) }));
}

async function insertSeries(db: pg.PoolClient, fieldId: string, key: string, pixels: number, scenes: DemoScene[]): Promise<void> {
  for (const s of scenes) {
    const validPx = Math.round((pixels * s.valid) / 100);
    const quality = qualityOf(s.valid);
    const zones = zonesFor(s.mean, validPx, s.zones);
    const counted = zones.filter((z) => z.mean !== null);
    const zoneMean = counted.reduce((a, z) => a + (z.mean as number), 0) / counted.length;
    const sorted = counted.map((z) => z.mean as number).sort((a, b) => a - b);
    const median = Math.round((s.zones ? sorted[Math.floor(sorted.length / 2)] : s.mean) * 1000) / 1000;
    const mean = Math.round((s.zones ? zoneMean : s.mean) * 1000) / 1000;
    await one(
      `INSERT INTO satellite_scenes (field_id, provider, collection, scene_id, captured_at, cloud_pct, field_cloud_pct, valid_pct, quality,
                                     ndvi_mean, ndvi_median, ndvi_p10, ndvi_p90, ndvi_min, ndvi_max, ndvi_std, pixels_total, pixels_valid, zones, meta, processed_at)
       VALUES ($1, 'demo', 'sentinel-2-l2a', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $3)`,
      [
        fieldId, `DEMO-${key}-${s.date}`, `${s.date}T09:20:00Z`, s.cloud, Math.round((100 - s.valid) * 10) / 10, s.valid, quality,
        mean, median, Math.round((mean - 0.08) * 1000) / 1000, Math.round((mean + 0.07) * 1000) / 1000, Math.round((mean - 0.2) * 1000) / 1000,
        Math.round(Math.min(0.95, mean + 0.15) * 1000) / 1000, 0.05, pixels, validPx, JSON.stringify(zones),
        JSON.stringify({ demo: true, method: NDVI_METHOD.id, resolution_m: 10, note: 'Навчальні синтетичні значення, не справжній знімок' })
      ],
      db
    );
  }
}

export async function seedSatelliteDemo(db: pg.PoolClient, fieldIds: Record<string, string>): Promise<void> {
  // №7 ріпак озимий (посів 28.08): рівномірне наростання, на останньому кадрі — слабша північно-західна частина
  await insertSeries(db, fieldIds.f7, 'F7', 3150, [
    { date: '2026-09-02', cloud: 4, valid: 99, mean: 0.14 },
    { date: '2026-09-07', cloud: 81, valid: 18, mean: 0.2 },
    { date: '2026-09-12', cloud: 12, valid: 96, mean: 0.24 },
    { date: '2026-09-17', cloud: 37, valid: 63, mean: 0.31 },
    { date: '2026-09-22', cloud: 2, valid: 100, mean: 0.38 },
    { date: '2026-09-27', cloud: 9, valid: 97, mean: 0.46 },
    { date: '2026-10-02', cloud: 92, valid: 6, mean: 0.29 },
    { date: '2026-10-07', cloud: 6, valid: 98, mean: 0.57, zones: { nw: 0.38, n: 0.55, ne: 0.6, w: 0.52, c: 0.61, e: 0.62, sw: 0.58, s: 0.63, se: 0.62 } }
  ]);
  // №3 пшениця озима (посів 25.09): ґрунт перед посівом, перші сходи
  await insertSeries(db, fieldIds.f3, 'F3', 2400, [
    { date: '2026-09-17', cloud: 35, valid: 71, mean: 0.13 },
    { date: '2026-09-22', cloud: 3, valid: 99, mean: 0.12 },
    { date: '2026-09-27', cloud: 8, valid: 98, mean: 0.11 },
    { date: '2026-10-02', cloud: 88, valid: 9, mean: 0.16 },
    { date: '2026-10-07', cloud: 5, valid: 97, mean: 0.17 }
  ]);
  for (const id of [fieldIds.f7, fieldIds.f3]) {
    const f = await fieldGeo(db, id);
    if (f) await updateAnomalies(db, f, new Date('2026-10-07T12:00:00Z'));
  }
}
