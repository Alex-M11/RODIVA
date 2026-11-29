// Голосові нотатки до спостережень: запис у полі без набору тексту. Як і фото — лише дозволені формати
// за сигнатурою файлу (не за розширенням), обмеження розміру й тривалості, непрогнозовані імена,
// видача лише з перевіркою доступу (ТЗ §15.3).
import { createHash, randomBytes } from 'node:crypto';
import { getPool, one, query, tx } from '../../db/pool.js';
import { canReadAnyObservation } from '../photos/photos.routes.js';
import { HttpError, Router, idParam, isUuid, me, notFound, rawReply, tooMany, unprocessable, type Ctx } from '../../http/core.js';
import { limiters } from '../../http/rate-limit.js';
import { audit } from '../audit/audit.js';
import { getFieldFor } from '../access.js';
import { deletePhotoData, purgeMediaData, readPhotoData, writePhotoData } from '../photos/store.js';

export const MAX_VOICE_BYTES = 3 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 180;
const MAX_PER_DAY = 100;

type AudioMime = 'audio/webm' | 'audio/ogg' | 'audio/mp4' | 'audio/mpeg' | 'audio/wav';
const EXT: Record<AudioMime, string> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };

/** Формат аудіо за сигнатурою (magic bytes). */
export function sniffAudio(b: Uint8Array): AudioMime | null {
  const ascii = (o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  if (b.length >= 4 && ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (b.length >= 12 && ascii(4, 4) === 'ftyp') return 'audio/mp4';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return 'audio/wav';
  if (b.length >= 3 && ascii(0, 3) === 'ID3') return 'audio/mpeg';
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  return null;
}

function normalizeDeclared(ct: string): AudioMime | null {
  const t = ct.split(';')[0].trim().toLowerCase();
  if (t === 'audio/webm' || t === 'video/webm') return 'audio/webm';
  if (t === 'audio/ogg' || t === 'audio/opus') return 'audio/ogg';
  if (t === 'audio/mp4' || t === 'audio/x-m4a' || t === 'audio/aac' || t === 'video/mp4') return 'audio/mp4';
  if (t === 'audio/mpeg' || t === 'audio/mp3') return 'audio/mpeg';
  if (t === 'audio/wav' || t === 'audio/x-wav' || t === 'audio/wave') return 'audio/wav';
  return null;
}

async function upload(ctx: Ctx) {
  const user = me(ctx);
  if (!limiters.upload.hit(`u:${user.id}`)) throw tooMany('Забагато завантажень за хвилину. Зачекайте.');
  const today = await one<{ n: number }>(`SELECT count(*)::int AS n FROM voice_notes WHERE owner_id = $1 AND created_at > now() - interval '1 day'`, [user.id]);
  if ((today?.n ?? 0) >= MAX_PER_DAY) throw tooMany(`Досягнуто ліміту ${MAX_PER_DAY} голосових нотаток на добу`, 3600);
  const id = ctx.query.get('id');
  if (id && !isUuid(id)) throw unprocessable('Неправильний ідентифікатор нотатки');
  const fieldId = ctx.query.get('field_id');
  if (fieldId) {
    if (!isUuid(fieldId)) throw notFound();
    await getFieldFor(getPool(), user, fieldId, 'record');
  }
  const durationRaw = ctx.query.get('duration');
  const duration = durationRaw === null ? null : Number(durationRaw);
  if (duration !== null && !(Number.isFinite(duration) && duration > 0 && duration <= MAX_VOICE_SECONDS)) throw unprocessable(`Голосова нотатка — до ${MAX_VOICE_SECONDS / 60} хв`);
  const declared = normalizeDeclared(String(ctx.req.headers['content-type'] ?? ''));
  if (!declared) throw unprocessable('Підтримуються записи WebM, Ogg, MP4/M4A, MP3 або WAV');
  const buf = await ctx.rawBody(MAX_VOICE_BYTES);
  if (!buf.length) throw unprocessable('Порожній запис');
  const sniffed = sniffAudio(buf);
  if (!sniffed || sniffed !== declared) throw unprocessable('Файл не є аудіозаписом заявленого формату');

  if (id) {
    const existing = await one('SELECT id, owner_id, mime, bytes, duration_s FROM voice_notes WHERE id = $1', [id]);
    if (existing) {
      if (existing.owner_id !== user.id) throw new HttpError(409, 'Нотатка з таким ідентифікатором уже існує', 'duplicate');
      return { id: existing.id, mime: existing.mime, bytes: existing.bytes, duration_s: existing.duration_s, duplicate: true };
    }
  }
  const key = `${randomBytes(16).toString('hex')}.${EXT[sniffed]}`;
  await writePhotoData(getPool(), key, buf);
  try {
    const row = await one(
      `INSERT INTO voice_notes (id, owner_id, field_id, mime, bytes, duration_s, sha256, storage_key)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8) RETURNING id, mime, bytes, duration_s`,
      [id, user.id, fieldId, sniffed, buf.length, duration === null ? null : Math.round(duration * 10) / 10, createHash('sha256').update(buf).digest('hex'), key]
    );
    await audit(getPool(), ctx, { action: 'voice.upload', objectType: 'voice_note', objectId: row!.id, after: { bytes: buf.length, mime: sniffed, field_id: fieldId } });
    return row;
  } catch (e) {
    await deletePhotoData(getPool(), key);
    throw e;
  }
}

/** Доступ: автор або той, хто бачить поле, до спостереження якого прикріплено нотатку. */
async function accessible(ctx: Ctx, id: string) {
  const user = me(ctx);
  const n = await one('SELECT id, owner_id, field_id, mime, storage_key, deleted_at FROM voice_notes WHERE id = $1', [id]);
  if (!n || n.deleted_at) throw notFound();
  if (n.owner_id === user.id) return n;
  // нотатка відкривається через будь-яке спостереження, яке людина бачить (чужа чернетка — ні, навіть за доступу до поля)
  const refs = await query<{ status: string; created_by: string; field_id: string }>(
    'SELECT status, created_by, field_id FROM observations WHERE $1 = ANY(voice_note_ids)', [id]);
  if (!(await canReadAnyObservation(user, refs))) throw notFound();
  return n;
}

async function download(ctx: Ctx) {
  const n = await accessible(ctx, idParam(ctx));
  const data = await readPhotoData(n.storage_key);
  if (!data) throw notFound('Запис недоступний');
  return rawReply(200, data, {
    'Content-Type': n.mime,
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `inline; filename="rodiva-voice-${n.id.slice(0, 8)}.${EXT[n.mime as AudioMime] ?? 'audio'}"`
  });
}

async function remove(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  // позначка видалення й аудит — однією транзакцією; вміст прибирається лише після її підтвердження
  const key = await tx(async (db) => {
    const n = await one('SELECT id, owner_id, storage_key FROM voice_notes WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id], db);
    if (!n || n.owner_id !== user.id) throw notFound();
    if (await one('SELECT 1 FROM observations WHERE $1 = ANY(voice_note_ids)', [id], db)) throw new HttpError(409, 'Нотатка вже прикріплена до спостереження', 'linked');
    await query('UPDATE voice_notes SET deleted_at = now() WHERE id = $1', [id], db);
    await audit(db, ctx, { action: 'voice.delete', objectType: 'voice_note', objectId: id });
    return n.storage_key as string;
  });
  await purgeMediaData(key);
  return { ok: true };
}

export function registerVoiceRoutes(r: Router): void {
  r.post('/api/v1/voice-notes', upload, { auth: true });
  r.get('/api/v1/voice-notes/:id', download, { auth: true });
  r.delete('/api/v1/voice-notes/:id', remove, { auth: true });
}
