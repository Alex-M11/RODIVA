// Створення сповіщень і рішення про доставку. Одне правило (shared/notifications.decideDelivery)
// для сервера й клієнта; повтор не дублює (UNIQUE user_id + dedupe_key).
import { query, type Queryable } from '../../db/pool.js';
import { decideDelivery, type Channel, type NotificationCategory } from '../../../../shared/src/notifications.js';
import { dateInTz, zonedTimeToUtc } from '../../../../shared/src/dates.js';
import { getSettings } from './settings.js';

export interface NotifyInput {
  category: NotificationCategory;
  type: string;
  title: string;
  body?: string | null;
  fieldId?: string | null;
  cropId?: string | null;
  eventId?: string | null;
  link?: string | null;
  fireAt?: Date;
  critical?: boolean;
  dedupeKey: string;
}

export interface NotificationRow {
  id: string;
  user_id: string;
  category: NotificationCategory;
  type: string;
  title: string;
  body: string | null;
  field_id: string | null;
  crop_id: string | null;
  event_id: string | null;
  link: string | null;
  fire_at: Date;
  is_critical: boolean;
  status: string;
  dedupe_key: string;
}

/** Хук для зовнішніх каналів (Web Push, email, Telegram) — під'єднується модулем каналів. */
type ChannelHook = (db: Queryable, n: NotificationRow, channels: Channel[]) => Promise<void>;
let channelHook: ChannelHook | null = null;
export function setChannelHook(h: ChannelHook | null): void {
  channelHook = h;
}

export async function notifyUsers(db: Queryable, userIds: string[], n: NotifyInput): Promise<number> {
  let createdCount = 0;
  const unique = [...new Set(userIds)];
  for (const userId of unique) {
    const rows = await query<NotificationRow>(
      `INSERT INTO notifications (user_id, category, type, title, body, field_id, crop_id, event_id, link, fire_at, is_critical, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (user_id, dedupe_key) DO NOTHING
       RETURNING *`,
      [userId, n.category, n.type, n.title, n.body ?? null, n.fieldId ?? null, n.cropId ?? null, n.eventId ?? null, n.link ?? null, n.fireAt ?? new Date(), n.critical ?? false, n.dedupeKey],
      db
    );
    if (rows[0]) {
      createdCount++;
      if (new Date(rows[0].fire_at).getTime() <= Date.now()) await dispatchOne(db, rows[0], new Date());
    }
  }
  return createdCount;
}

async function sentTodayCount(db: Queryable, userId: string, tz: string, now: Date): Promise<number> {
  const start = zonedTimeToUtc(dateInTz(now, tz), '00:00', tz);
  // Лише в межах цієї доби (і до моменту now), щоб відкладена обробка не рахувала пізніші доставки
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM notifications
      WHERE user_id = $1 AND delivered_at >= $2 AND delivered_at <= $3 AND is_critical = false AND type <> 'digest'`,
    [userId, start, now],
    db
  );
  return r[0]?.n ?? 0;
}

export type DispatchOutcome = 'sent' | 'deferred' | 'digested' | 'suppressed';

export async function dispatchOne(db: Queryable, n: NotificationRow, now: Date): Promise<DispatchOutcome> {
  const { settings } = await getSettings(db, n.user_id);
  const sent = await sentTodayCount(db, n.user_id, settings.timezone, now);
  const d = decideDelivery(settings, { category: n.category, fieldId: n.field_id, cropId: n.crop_id, critical: n.is_critical, fireAt: new Date(n.fire_at) }, now, sent);
  switch (d.action) {
    case 'deliver':
      await query(`UPDATE notifications SET status = 'sent', delivered_at = $2 WHERE id = $1`, [n.id, now], db);
      if (channelHook) await channelHook(db, n, d.channels.filter((c) => c !== 'in_app'));
      return 'sent';
    case 'defer':
      await query(`UPDATE notifications SET fire_at = $2 WHERE id = $1`, [n.id, d.until], db);
      return 'deferred';
    case 'digest':
      await query(`UPDATE notifications SET status = 'digested', suppressed_reason = 'daily_limit' WHERE id = $1`, [n.id], db);
      return 'digested';
    case 'suppress':
      await query(`UPDATE notifications SET status = 'suppressed', suppressed_reason = $2 WHERE id = $1`, [n.id, d.reason], db);
      return 'suppressed';
  }
}

/** Обробка всіх сповіщень, час яких настав (фонове завдання). */
export async function dispatchDue(db: Queryable, now = new Date(), limit = 500): Promise<Record<DispatchOutcome, number>> {
  const stats: Record<DispatchOutcome, number> = { sent: 0, deferred: 0, digested: 0, suppressed: 0 };
  const due = await query<NotificationRow>(
    `SELECT * FROM notifications WHERE status = 'scheduled' AND fire_at <= $1 ORDER BY fire_at LIMIT $2 FOR UPDATE SKIP LOCKED`,
    [now, limit],
    db
  );
  for (const n of due) stats[await dispatchOne(db, n, now)]++;
  return stats;
}

/** Денний дайджест (ТЗ §20, §31.3): некритичні понад ліміт — одним повідомленням. */
export async function sendDigests(db: Queryable, now = new Date()): Promise<number> {
  const users = await query<{ user_id: string }>(`SELECT DISTINCT user_id FROM notifications WHERE status = 'digested'`, [], db);
  let count = 0;
  for (const { user_id } of users) {
    const { settings } = await getSettings(db, user_id);
    if (!settings.allEnabled || !settings.digestEnabled) continue;
    const tz = settings.timezone;
    const today = dateInTz(now, tz);
    if (now.getTime() < zonedTimeToUtc(today, settings.digestTime, tz).getTime()) continue;
    const items = await query<{ id: string; title: string }>(
      `UPDATE notifications SET status = 'sent', delivered_at = $2, suppressed_reason = 'in_digest'
        WHERE user_id = $1 AND status = 'digested' RETURNING id, title`,
      [user_id, now],
      db
    );
    if (!items.length) continue;
    const body = items.map((i) => `• ${i.title}`).join('\n');
    const rows = await query<NotificationRow>(
      `INSERT INTO notifications (user_id, category, type, title, body, link, fire_at, status, delivered_at, dedupe_key)
       VALUES ($1, 'system', 'digest', $2, $3, '/notifications', $4, 'sent', $4, $5)
       ON CONFLICT (user_id, dedupe_key) DO UPDATE SET body = notifications.body || E'\n' || EXCLUDED.body
       RETURNING *`,
      [user_id, `Денний дайджест: ${items.length} нагадувань`, body, now, `digest:${today}`],
      db
    );
    if (rows[0] && channelHook) {
      const channels = (Object.keys(settings.channels) as Channel[]).filter((c) => settings.channels[c] && c !== 'in_app');
      await channelHook(db, rows[0], channels);
    }
    count++;
  }
  return count;
}
