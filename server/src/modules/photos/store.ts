// Сховище вмісту фото: файли поза webroot (за замовчуванням) або таблиця photo_blobs у PostgreSQL
// (PHOTO_STORAGE=database) — для хостингу без постійного диска, де локальні файли зникають після перезапуску.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { getPool, one, query, type Queryable } from '../../db/pool.js';

export function photosDir(): string {
  return path.join(config.storageDir, 'photos');
}

const inDb = () => config.photoStorage === 'database';

export async function writePhotoData(db: Queryable, key: string, data: Buffer): Promise<void> {
  if (inDb()) {
    await query('INSERT INTO photo_blobs (storage_key, data) VALUES ($1, $2) ON CONFLICT (storage_key) DO NOTHING', [key, data], db);
    return;
  }
  await fs.mkdir(photosDir(), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(photosDir(), path.basename(key)), data, { mode: 0o600 });
}

export async function readPhotoData(key: string, db?: Queryable): Promise<Buffer | null> {
  // Спершу там, куди пишемо зараз; потім — інше сховище (після зміни PHOTO_STORAGE старі фото не губляться)
  const fromDb = async () => (await one<{ data: Buffer }>('SELECT data FROM photo_blobs WHERE storage_key = $1', [key], db))?.data ?? null;
  const fromFs = () => fs.readFile(path.join(photosDir(), path.basename(key))).catch(() => null);
  return inDb() ? (await fromDb()) ?? (await fromFs()) : (await fromFs()) ?? (await fromDb().catch(() => null));
}

export async function deletePhotoData(db: Queryable, key: string): Promise<void> {
  await query('DELETE FROM photo_blobs WHERE storage_key = $1', [key], db);
  await fs.rm(path.join(photosDir(), path.basename(key)), { force: true });
}

/**
 * Остаточно прибрати вміст видаленого фото чи голосової нотатки — ПІСЛЯ того, як позначку видалення в базі
 * підтверджено (інакше відкат транзакції лишив би видимий запис без файла). Повторювано: помилка лише в журнал,
 * а незачищене прибере purgeDeletedMedia під час наступного запуску.
 */
export async function purgeMediaData(key: string): Promise<void> {
  try {
    await deletePhotoData(getPool(), key);
  } catch (e) {
    console.warn(`[media] вміст ${key} не прибрано (повториться під час запуску):`, (e as Error).message);
  }
}

/** Прибрати вміст усіх позначених видаленими фото й нотаток (ідемпотентно; викликається під час запуску). */
export async function purgeDeletedMedia(): Promise<number> {
  const rows = await query<{ storage_key: string }>(
    `SELECT storage_key FROM photos WHERE deleted_at IS NOT NULL
      UNION ALL SELECT storage_key FROM voice_notes WHERE deleted_at IS NOT NULL`
  );
  for (const r of rows) await purgeMediaData(r.storage_key);
  return rows.length;
}
