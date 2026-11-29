// Після перевірки спостереження агрономом (ТЗ §30.2): фіксуємо підтвердження чи виправлення ШІ-гіпотези
// (verified_class — для метрик top-1/top-3) і, за бажанням користувачів, повідомляємо про осередок поруч (§30.7).
import { one, query, type Queryable } from '../../db/pool.js';
import type { AuthUser } from '../../http/core.js';
import { notifyUsers } from '../notifications/notify.js';

const NEARBY_KM = 10;

function km(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export async function guideExists(db: Queryable, id: string): Promise<boolean> {
  return Boolean(await one("SELECT 1 FROM guide_entries WHERE id = $1 AND status <> 'retired'", [id], db));
}

export async function afterObservationReview(db: Queryable, user: AuthUser, obs: { id: string; field_id: string; created_by: string }, status: 'confirmed' | 'rejected', guideId: string | null): Promise<void> {
  const dets = await query<{ id: string; user_choice: string | null }>('SELECT id, user_choice FROM ai_detections WHERE observation_id = $1', [obs.id], db);
  for (const d of dets) {
    const st = status === 'rejected' ? 'rejected' : guideId && d.user_choice === guideId ? 'confirmed' : 'corrected';
    await query(
      `UPDATE ai_detections SET status = $2, verified_class = $3, verified_by = $4, verified_at = now() WHERE id = $1`,
      [d.id, st, status === 'confirmed' ? guideId : null, user.id],
      db
    );
  }
  if (status !== 'confirmed' || !guideId) return;
  const entry = await one<{ name: string; kind: string; regulated: boolean }>('SELECT name, kind, regulated FROM guide_entries WHERE id = $1', [guideId], db);
  if (!entry || (entry.kind === 'weed' && !entry.regulated)) return;
  const src = await one<{ centroid_lat: number | null; centroid_lon: number | null; name: string }>('SELECT centroid_lat::float8 AS centroid_lat, centroid_lon::float8 AS centroid_lon, name FROM fields WHERE id = $1', [obs.field_id], db);
  if (src?.centroid_lat === null || src?.centroid_lat === undefined || src.centroid_lon === null) return;
  // Сусідні поля в радіусі: отримувачі — учасники їхніх господарств і закріплені студенти. Без автора й точних координат.
  const near = await query<{ id: string; name: string; lat: number; lon: number }>(
    `SELECT id, name, centroid_lat::float8 AS lat, centroid_lon::float8 AS lon FROM fields
      WHERE id <> $1 AND archived_at IS NULL AND centroid_lat IS NOT NULL
        AND abs(centroid_lat - $2) < 0.2 AND abs(centroid_lon - $3) < 0.3`,
    [obs.field_id, src.centroid_lat, src.centroid_lon],
    db
  );
  // Кожному користувачеві — одне сповіщення з найближчим «його» полем
  const best = new Map<string, { field: { id: string; name: string }; d: number }>();
  for (const f of near) {
    const d = km(src.centroid_lat, src.centroid_lon, f.lat, f.lon);
    if (d > NEARBY_KM) continue;
    const users = await query<{ user_id: string }>(
      `SELECT fm.user_id FROM fields fl JOIN farm_members fm ON fm.farm_id = fl.farm_id WHERE fl.id = $1
       UNION SELECT fa.user_id FROM field_assignments fa WHERE fa.field_id = $1`,
      [f.id],
      db
    );
    for (const u of users) {
      if (u.user_id === obs.created_by || u.user_id === user.id) continue;
      const prev = best.get(u.user_id);
      if (!prev || d < prev.d) best.set(u.user_id, { field: f, d });
    }
  }
  for (const [uid, { field, d }] of best) {
    await notifyUsers(db, [uid], {
      category: 'nearby',
      type: 'nearby_outbreak',
      title: `Осередок поруч: ${entry.name}`,
      body: `Підтверджено агрономом приблизно за ${Math.max(1, Math.round(d))} км від поля ${field.name}. Варто оглянути посіви.`,
      fieldId: field.id,
      link: `/identifier/${guideId}`,
      dedupeKey: `nearby:${obs.id}`
    });
  }
}
