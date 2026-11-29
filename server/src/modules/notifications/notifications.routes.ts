// Центр сповіщень (ТЗ §5.19, §31.3): список, «Відкласти», «Виконано», «Вимкнути такі»,
// головний перемикач, категорії, поля, тихі години, канали, ліміт і дайджест.
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, conflict, idParam, intQuery, me, notFound, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { CATEGORIES, CHANNELS, normalizeSettings, type NotificationCategory, type NotificationSettings } from '../../../../shared/src/notifications.js';
import { config } from '../../config.js';
import { audit } from '../audit/audit.js';
import { getSettings, markPermissionPrompted, saveSettings } from './settings.js';

const categoryIds = CATEGORIES.map((c) => c.id) as NotificationCategory[];

const settingsSchema = v.object({
  allEnabled: v.boolean(),
  categories: v.object(Object.fromEntries(categoryIds.map((c) => [c, v.boolean()])) as Record<NotificationCategory, ReturnType<typeof v.boolean>>),
  mutedFieldIds: v.array(v.uuid(), { max: 500 }),
  mutedCropIds: v.array(v.string({ min: 2, max: 40 }), { max: 100 }),
  quietFrom: v.nullable(v.time()),
  quietTo: v.nullable(v.time()),
  criticalBypassQuiet: v.boolean(),
  channels: v.object({ in_app: v.boolean(), push: v.boolean(), email: v.boolean(), telegram: v.boolean() }),
  dailyLimit: v.number({ int: true, min: 1, max: 20 }),
  digestEnabled: v.boolean(),
  digestTime: v.time(),
  timezone: v.optional(v.enum(['Europe/Kyiv', 'UTC'] as const))
});

export function channelAvailability() {
  return {
    in_app: true,
    push: Boolean(config.vapidPublicKey && config.vapidPrivateKey),
    email: Boolean(config.smtpUrl),
    telegram: Boolean(config.telegramBotToken) && config.telegramMode !== 'off'
  };
}

async function getMySettings(ctx: Ctx) {
  const u = me(ctx);
  const s = await getSettings(getPool(), u.id);
  return { ...s, categories: CATEGORIES, channels: CHANNELS, channel_availability: channelAvailability() };
}

async function putMySettings(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(v.object({ version: v.number({ int: true, min: 0 }), settings: settingsSchema }));
  const settings = normalizeSettings(b.settings as Partial<NotificationSettings>);
  if (settings.quietFrom && !settings.quietTo) throw unprocessable('Вкажіть кінець тихих годин');
  return tx(async (db) => {
    const before = await getSettings(db, u.id);
    const r = await saveSettings(db, u.id, settings, b.version);
    if (!r) throw conflict('Налаштування змінено на іншому пристрої. Оновіть сторінку.', { server: before });
    await audit(db, ctx, { action: 'notifications.settings', objectType: 'user', objectId: u.id, before: before.settings, after: settings });
    return { settings, version: r.version, permission_prompted_at: before.permission_prompted_at };
  });
}

async function listNotifications(ctx: Ctx) {
  const u = me(ctx);
  const limit = intQuery(ctx, 'limit', 50, 1, 200);
  const filter = ctx.query.get('filter') ?? 'all';
  const statuses = filter === 'unread' ? ['sent'] : filter === 'suppressed' ? ['suppressed'] : ['sent', 'read', 'done', 'digested'];
  const rows = await query(
    `SELECT n.id, n.category, n.type, n.title, n.body, n.field_id, n.event_id, n.link, n.fire_at, n.is_critical, n.status,
            n.suppressed_reason, n.delivered_at, n.read_at, f.name AS field_name
       FROM notifications n LEFT JOIN fields f ON f.id = n.field_id
      WHERE n.user_id = $1 AND n.status = ANY($2)
      ORDER BY COALESCE(n.delivered_at, n.fire_at) DESC LIMIT $3`,
    [u.id, statuses, limit]
  );
  const unread = await one<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND status = 'sent'`, [u.id]);
  const upcoming = await query(
    `SELECT id, category, type, title, fire_at, field_id FROM notifications WHERE user_id = $1 AND status = 'scheduled' AND fire_at > now()
      ORDER BY fire_at LIMIT 20`,
    [u.id]
  );
  return { items: rows, unread: unread?.n ?? 0, upcoming };
}

async function getOwn(ctx: Ctx) {
  const u = me(ctx);
  const id = idParam(ctx);
  const n = await one('SELECT * FROM notifications WHERE id = $1 AND user_id = $2', [id, u.id]);
  if (!n) throw notFound('Сповіщення не знайдено');
  return n;
}

async function markRead(ctx: Ctx) {
  const n = await getOwn(ctx);
  await query(`UPDATE notifications SET status = 'read', read_at = now() WHERE id = $1 AND status IN ('sent', 'digested')`, [n.id]);
  return { ok: true };
}

async function markAllRead(ctx: Ctx) {
  const u = me(ctx);
  const r = await query(`UPDATE notifications SET status = 'read', read_at = now() WHERE user_id = $1 AND status = 'sent' RETURNING id`, [u.id]);
  return { ok: true, count: r.length };
}

async function markDone(ctx: Ctx) {
  const u = me(ctx);
  const n = await getOwn(ctx);
  await tx(async (db) => {
    await query(`UPDATE notifications SET status = 'done', read_at = COALESCE(read_at, now()) WHERE id = $1`, [n.id], db);
    if (n.event_id) {
      await query(`UPDATE calendar_events SET status = 'done', done_at = now(), done_by = $2, updated_at = now() WHERE id = $1 AND status = 'scheduled'`, [n.event_id, u.id], db);
    }
  });
  return { ok: true };
}

async function snooze(ctx: Ctx) {
  const n = await getOwn(ctx);
  const b = await ctx.body(v.object({ days: v.number({ int: true, min: 1, max: 7 }) }));
  if (![1, 7].includes(b.days)) throw unprocessable('Відкласти можна на 1 день або 1 тиждень');
  await query(`UPDATE notifications SET status = 'scheduled', fire_at = now() + make_interval(days => $2), read_at = NULL WHERE id = $1`, [n.id, b.days]);
  return { ok: true, fire_at: new Date(Date.now() + b.days * 86400000).toISOString() };
}

/** «Вимкнути такі сповіщення» — прямо зі сповіщення: категорію або конкретне поле. */
async function muteSimilar(ctx: Ctx) {
  const u = me(ctx);
  const n = await getOwn(ctx);
  const b = await ctx.body(v.object({ scope: v.enum(['category', 'field'] as const) }));
  return tx(async (db) => {
    const cur = await getSettings(db, u.id);
    const s = { ...cur.settings, categories: { ...cur.settings.categories }, mutedFieldIds: [...cur.settings.mutedFieldIds] };
    if (b.scope === 'category') s.categories[n.category as NotificationCategory] = false;
    else {
      if (!n.field_id) throw unprocessable('Це сповіщення не стосується конкретного поля');
      if (!s.mutedFieldIds.includes(n.field_id)) s.mutedFieldIds.push(n.field_id);
    }
    const r = await saveSettings(db, u.id, s, null);
    await query(`UPDATE notifications SET status = 'read', read_at = COALESCE(read_at, now()) WHERE id = $1 AND status = 'sent'`, [n.id], db);
    await audit(db, ctx, { action: 'notifications.mute', objectType: 'user', objectId: u.id, after: { scope: b.scope, category: n.category, field_id: n.field_id } });
    return { settings: s, version: r?.version };
  });
}

async function permissionPrompted(ctx: Ctx) {
  const u = me(ctx);
  await markPermissionPrompted(getPool(), u.id);
  return { ok: true };
}

export function registerNotificationRoutes(r: Router): void {
  r.get('/api/v1/me/notification-settings', getMySettings, { auth: true });
  r.put('/api/v1/me/notification-settings', putMySettings, { auth: true });
  r.post('/api/v1/me/notification-permission', permissionPrompted, { auth: true });
  r.get('/api/v1/notifications', listNotifications, { auth: true });
  r.post('/api/v1/notifications/read-all', markAllRead, { auth: true });
  r.post('/api/v1/notifications/:id/read', markRead, { auth: true });
  r.post('/api/v1/notifications/:id/done', markDone, { auth: true });
  r.post('/api/v1/notifications/:id/snooze', snooze, { auth: true });
  r.post('/api/v1/notifications/:id/mute', muteSimilar, { auth: true });
}
