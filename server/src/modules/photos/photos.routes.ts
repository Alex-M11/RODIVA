// Фото польових записів (ТЗ §15.3): allowlist форматів, magic bytes, очищення метаданих,
// непрогнозовані імена, зберігання поза webroot, видача лише з перевіркою доступу.
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.js';
import { getPool, one, query, tx } from '../../db/pool.js';
import { HttpError, Router, created, idParam, isUuid, me, notFound, rawReply, tooMany, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { limiters } from '../../http/rate-limit.js';
import { audit } from '../audit/audit.js';
import { getFieldFor } from '../access.js';
import { cleanImage, ImageError } from './image.js';
import { deletePhotoData, purgeMediaData, readPhotoData, writePhotoData } from './store.js';

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export { photosDir } from './store.js';

export async function storePhoto(user: AuthUser, buf: Buffer, declared: string, fieldId: string | null, id?: string): Promise<{ id: string; mime: string; width: number; height: number; bytes: number; removed: string[]; duplicate?: boolean }> {
  let img;
  try {
    img = cleanImage(buf, declared);
  } catch (e) {
    if (e instanceof ImageError) throw unprocessable(e.message);
    throw e;
  }
  const photoId = id ?? (await one<{ id: string }>('SELECT gen_random_uuid() AS id'))!.id;
  const existing = await one('SELECT id, owner_id, mime, width, height, bytes FROM photos WHERE id = $1', [photoId]);
  if (existing) {
    if (existing.owner_id !== user.id) throw new HttpError(409, 'Фото з таким ідентифікатором уже існує', 'duplicate');
    return { ...existing, removed: [], duplicate: true };
  }
  const key = `${randomBytes(16).toString('hex')}.${EXT[img.mime]}`;
  await writePhotoData(getPool(), key, img.data);
  const sha = createHash('sha256').update(img.data).digest('hex');
  try {
    await query(
      `INSERT INTO photos (id, owner_id, field_id, mime, bytes, width, height, sha256, storage_key, metadata_removed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)`,
      [photoId, user.id, fieldId, img.mime, img.data.length, img.width, img.height, sha, key]
    );
  } catch (e) {
    await deletePhotoData(getPool(), key);
    throw e;
  }
  return { id: photoId, mime: img.mime, width: img.width, height: img.height, bytes: img.data.length, removed: img.removed };
}

async function upload(ctx: Ctx) {
  const user = me(ctx);
  if (!limiters.upload.hit(`u:${user.id}`)) throw tooMany('Забагато завантажень за хвилину. Зачекайте.');
  const today = await one<{ n: number }>(`SELECT count(*)::int AS n FROM photos WHERE owner_id = $1 AND created_at > now() - interval '1 day'`, [user.id]);
  if ((today?.n ?? 0) >= config.maxPhotosPerDay) throw tooMany(`Досягнуто ліміту ${config.maxPhotosPerDay} фото на добу`, 3600);
  const fieldId = ctx.query.get('field_id');
  if (fieldId) {
    if (!isUuid(fieldId)) throw notFound();
    await getFieldFor(getPool(), user, fieldId, 'record');
  }
  const id = ctx.query.get('id');
  if (id && !isUuid(id)) throw unprocessable('Неправильний ідентифікатор фото');
  const declared = String(ctx.req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(declared)) throw unprocessable('Підтримуються лише фото JPEG, PNG або WebP');
  const buf = await ctx.rawBody(config.maxPhotoBytes);
  if (!buf.length) throw unprocessable('Порожній файл');
  const r = await storePhoto(user, buf, declared, fieldId, id ?? undefined);
  if (!r.duplicate) await audit(getPool(), ctx, { action: 'photo.upload', objectType: 'photo', objectId: r.id, after: { field_id: fieldId, bytes: r.bytes, mime: r.mime, metadata_removed: r.removed } });
  return created(r);
}

/** Чи може користувач бачити фото: власник або має доступ до поля, до якого фото прив'язане. */
/** Чи бачить людина хоча б одне з цих спостережень (не чужа чернетка + доступ до поля). */
export async function canReadAnyObservation(user: AuthUser, refs: Array<{ status: string; created_by: string; field_id: string }>): Promise<boolean> {
  for (const r of refs) {
    if (r.status === 'draft' && r.created_by !== user.id) continue;
    try {
      await getFieldFor(getPool(), user, r.field_id, 'read');
      return true;
    } catch {
      /* наступне */
    }
  }
  return false;
}

export async function canSeePhoto(user: AuthUser, photo: { id?: string; owner_id: string; field_id: string | null }): Promise<boolean> {
  if (photo.owner_id === user.id) return true;
  // Еталонні фото довідника-визначника бачать усі користувачі (ТЗ §30.2 «еталонні фото»)
  if (photo.id && (await one('SELECT 1 FROM guide_entries WHERE $1 = ANY(photo_ids) AND status <> \'retired\'', [photo.id]))) return true;
  // Вкладення спостереження успадковує його видимість: чужу чернетку не бачить ніхто, крім автора, — і її фото
  // теж, навіть за доступу до поля. Фото, прикріплене ще й до операції чи події техніки, — за правилом поля.
  if (photo.id) {
    const refs = await query<{ status: string; created_by: string; field_id: string }>(
      'SELECT status, created_by, field_id FROM observations WHERE $1 = ANY(photo_ids)', [photo.id]);
    const elsewhere =
      (await one('SELECT 1 FROM operations WHERE $1 = ANY(photo_ids)', [photo.id])) ||
      (await one('SELECT 1 FROM machine_events WHERE $1 = ANY(photo_ids)', [photo.id]));
    if (refs.length && !elsewhere) return canReadAnyObservation(user, refs);
  }
  if (!photo.field_id) return user.role === 'admin';
  try {
    await getFieldFor(getPool(), user, photo.field_id, 'read');
    return true;
  } catch {
    return false;
  }
}

async function getPhoto(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const p = await one('SELECT * FROM photos WHERE id = $1 AND deleted_at IS NULL', [id]);
  if (!p || !(await canSeePhoto(user, p))) throw notFound('Фото не знайдено');
  const data = await readPhotoData(p.storage_key);
  if (!data) throw notFound('Файл фото відсутній у сховищі');
  return rawReply(200, data, {
    'Content-Type': p.mime,
    'Content-Disposition': 'inline',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
}

async function deletePhoto(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const key = await tx(async (db) => {
    const p = await one('SELECT * FROM photos WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id], db);
    if (!p || p.owner_id !== user.id) throw notFound('Фото не знайдено');
    const used = await one(
      `SELECT 1 FROM operations WHERE $1 = ANY(photo_ids) AND kind = 'fact' UNION ALL SELECT 1 FROM observations WHERE $1 = ANY(photo_ids) AND status IN ('confirmed')
       UNION ALL SELECT 1 FROM guide_entries WHERE $1 = ANY(photo_ids) UNION ALL SELECT 1 FROM ai_detections WHERE photo_id = $1 LIMIT 1`,
      [id],
      db
    );
    if (used) throw unprocessable('Фото прив’язане до факту, підтвердженого спостереження, розпізнавання чи довідника — його не можна видалити');
    await query('UPDATE photos SET deleted_at = now() WHERE id = $1', [id], db);
    await audit(db, ctx, { action: 'photo.delete', objectType: 'photo', objectId: id });
    return p.storage_key as string;
  });
  // вміст — лише після підтвердженої позначки видалення (збій аудиту чи транзакції не лишить запис без файла)
  await purgeMediaData(key);
  return { ok: true };
}

export function registerPhotoRoutes(r: Router): void {
  r.post('/api/v1/photos', upload, { auth: true });
  r.get('/api/v1/photos/:id', getPhoto, { auth: true });
  r.delete('/api/v1/photos/:id', deletePhoto, { auth: true });
}
