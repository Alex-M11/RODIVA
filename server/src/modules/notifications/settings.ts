// Налаштування сповіщень користувача: синхронізуються між пристроями, сервер їх поважає.
import { one, query, type Queryable } from '../../db/pool.js';
import { defaultSettings, normalizeSettings, type NotificationSettings } from '../../../../shared/src/notifications.js';

export async function getSettings(db: Queryable, userId: string): Promise<{ settings: NotificationSettings; version: number; permission_prompted_at: string | null }> {
  const row = await one<{ settings: Partial<NotificationSettings>; version: number; permission_prompted_at: string | null }>(
    'SELECT settings, version, permission_prompted_at FROM notification_settings WHERE user_id = $1',
    [userId],
    db
  );
  if (!row) return { settings: defaultSettings(), version: 0, permission_prompted_at: null };
  return { settings: normalizeSettings(row.settings), version: row.version, permission_prompted_at: row.permission_prompted_at };
}

export async function saveSettings(db: Queryable, userId: string, settings: NotificationSettings, expectedVersion: number | null): Promise<{ version: number } | null> {
  if (expectedVersion === 0 || expectedVersion === null) {
    const ins = await one<{ version: number }>(
      `INSERT INTO notification_settings (user_id, settings) VALUES ($1, $2)
       ON CONFLICT (user_id) DO ${expectedVersion === null ? 'UPDATE SET settings = EXCLUDED.settings, updated_at = now(), version = notification_settings.version + 1' : 'NOTHING'}
       RETURNING version`,
      [userId, JSON.stringify(settings)],
      db
    );
    return ins;
  }
  const r = await one<{ version: number }>(
    `UPDATE notification_settings SET settings = $2, updated_at = now(), version = version + 1
      WHERE user_id = $1 AND version = $3 RETURNING version`,
    [userId, JSON.stringify(settings), expectedVersion],
    db
  );
  return r;
}

export async function markPermissionPrompted(db: Queryable, userId: string): Promise<void> {
  const { settings } = await getSettings(db, userId);
  await query(
    `INSERT INTO notification_settings (user_id, settings, permission_prompted_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET permission_prompted_at = COALESCE(notification_settings.permission_prompted_at, now())`,
    [userId, JSON.stringify(settings)],
    db
  );
}
