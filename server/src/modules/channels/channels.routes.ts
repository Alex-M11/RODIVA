// Канали сповіщень (ТЗ §18.1 «POST /api/v1/devices», §18.2, §31.3): підписки браузера на Web Push,
// прив'язка Telegram, тестове повідомлення, відписка з листа в один клік (RFC 8058), webhook бота.
import { createHash, timingSafeEqual } from 'node:crypto';
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, HttpError, badRequest, created, idParam, me, notFound, rawReply, tooMany, type Ctx } from '../../http/core.js';
import { RateLimiter } from '../../http/rate-limit.js';
import { v } from '../../../../shared/src/validation.js';
import { categoryTitle, CATEGORIES, type Channel } from '../../../../shared/src/notifications.js';
import { config } from '../../config.js';
import { audit } from '../audit/audit.js';
import { getSettings, saveSettings } from '../notifications/settings.js';
import { channelConfigured, processOne, unsubscribeToken, verifyUnsubscribeToken, vapidKeys } from './delivery.js';
import { botUsername, createLinkCode, handleUpdate, telegramEnabled, unlinkTelegram } from './telegram.js';
import { b64u } from './webpush.js';
import { isAllowedPushEndpoint } from '../../http/safe-url.js';

const MAX_DEVICES = 10;
const testLimiter = new RateLimiter(5, 10 * 60_000);
const unsubLimiter = new RateLimiter(30, 60_000);

function validEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  // лише відомі служби доставки браузерів: інакше будь-який користувач змусив би сервер надсилати запити
  // на довільні адреси, зокрема у внутрішню мережу (SSRF)
  if (isAllowedPushEndpoint(endpoint, config.pushHosts)) return true;
  // локальні служби доставки дозволені лише в тестах/розробці
  return config.env !== 'production' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
}

const deviceSchema = v.object({
  platform: v.enum(['web'] as const),
  endpoint: v.string({ min: 10, max: 1000 }),
  keys: v.object({ p256dh: v.string({ min: 80, max: 100 }), auth: v.string({ min: 16, max: 32 }) })
});

async function addDevice(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(deviceSchema);
  if (!vapidKeys()) throw new HttpError(503, 'Push-сповіщення на сервері не налаштовано (VAPID-ключі)', 'push_unavailable');
  if (!validEndpoint(b.endpoint)) throw badRequest('Неправильна адреса підписки: потрібна служба push браузера (https)');
  const pub = b64u.dec(b.keys.p256dh);
  const auth = b64u.dec(b.keys.auth);
  if (pub.length !== 65 || pub[0] !== 4 || auth.length !== 16) throw badRequest('Неправильні ключі підписки');
  const ua = String(ctx.req.headers['user-agent'] ?? '').slice(0, 300);
  return tx(async (db) => {
    const count = await one<{ n: number }>(`SELECT count(*)::int AS n FROM device_tokens WHERE user_id = $1 AND revoked_at IS NULL AND token <> $2`, [u.id, b.endpoint], db);
    if ((count?.n ?? 0) >= MAX_DEVICES) throw new HttpError(409, `Забагато пристроїв (${MAX_DEVICES}). Вимкніть push на одному зі старих.`, 'too_many_devices');
    // браузер, яким тепер користується інша людина, не повинен отримувати чужі нагадування
    await query(`UPDATE device_tokens SET revoked_at = now() WHERE token = $1 AND user_id <> $2 AND revoked_at IS NULL`, [b.endpoint, u.id], db);
    const row = await one<{ id: string; created_at: string }>(
      `INSERT INTO device_tokens (user_id, platform, token, keys, user_agent) VALUES ($1, 'web', $2, $3, $4)
       ON CONFLICT (user_id, token) DO UPDATE SET keys = EXCLUDED.keys, user_agent = EXCLUDED.user_agent, revoked_at = NULL, failures = 0, last_seen_at = now()
       RETURNING id, created_at`,
      [u.id, b.endpoint, JSON.stringify(b.keys), ua],
      db
    );
    // підписка — явна дія користувача: вмикаємо канал push
    const s = await getSettings(db, u.id);
    let version = s.version;
    if (!s.settings.channels.push) {
      const r = await saveSettings(db, u.id, { ...s.settings, channels: { ...s.settings.channels, push: true } }, null);
      version = r?.version ?? version;
    }
    await audit(db, ctx, { action: 'channels.device_add', objectType: 'device', objectId: row!.id, after: { platform: 'web', host: new URL(b.endpoint).host } });
    return created({ id: row!.id, created_at: row!.created_at, settings_version: version });
  });
}

export function deviceLabel(ua: string | null): string {
  if (!ua) return 'Браузер';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Браузер';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} · ${os}` : browser;
}

async function listDevices(ctx: Ctx) {
  const u = me(ctx);
  const rows = await query<{ id: string; token: string; user_agent: string | null; created_at: string; last_seen_at: string; failures: number }>(
    `SELECT id, token, user_agent, created_at, last_seen_at, failures FROM device_tokens WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`,
    [u.id]
  );
  // кінцеві точки — секрет підписки, назовні віддаємо лише хост і відбиток для «цей пристрій»
  return {
    items: rows.map((r) => ({
      id: r.id,
      label: deviceLabel(r.user_agent),
      service: new URL(r.token).host,
      // відбиток для позначки «цей пристрій» (клієнт рахує SHA-256 своєї адреси так само)
      fingerprint: createHash('sha256').update(r.token).digest('hex').slice(0, 16),
      created_at: r.created_at,
      last_seen_at: r.last_seen_at,
      failures: r.failures
    }))
  };
}

async function revoke(ctx: Ctx, where: string, param: string) {
  const u = me(ctx);
  return tx(async (db) => {
    const row = await one<{ id: string }>(`UPDATE device_tokens SET revoked_at = now() WHERE user_id = $1 AND ${where} AND revoked_at IS NULL RETURNING id`, [u.id, param], db);
    if (row) await audit(db, ctx, { action: 'channels.device_remove', objectType: 'device', objectId: row.id });
    const left = await one<{ n: number }>('SELECT count(*)::int AS n FROM device_tokens WHERE user_id = $1 AND revoked_at IS NULL', [u.id], db);
    return { removed: Boolean(row), remaining: left?.n ?? 0 };
  });
}

async function removeDevice(ctx: Ctx) {
  const id = idParam(ctx);
  const r = await revoke(ctx, 'id = $2', id);
  if (!r.removed) throw notFound();
  return r;
}

async function removeDeviceByEndpoint(ctx: Ctx) {
  const b = await ctx.body(v.object({ endpoint: v.string({ min: 10, max: 1000 }) }));
  return revoke(ctx, 'token = $2', b.endpoint);
}

// ── Telegram ─────────────────────────────────────────────────────────────────
async function telegramStatus(ctx: Ctx) {
  const u = me(ctx);
  const row = await one<{ chat_id: string | null; username: string | null; linked_at: string | null }>('SELECT chat_id, username, linked_at FROM telegram_links WHERE user_id = $1', [u.id]);
  return {
    available: telegramEnabled(),
    linked: Boolean(row?.chat_id),
    username: row?.chat_id ? row.username : null,
    linked_at: row?.chat_id ? row.linked_at : null,
    bot_username: telegramEnabled() ? await botUsername() : null
  };
}

async function telegramLink(ctx: Ctx) {
  const u = me(ctx);
  if (!telegramEnabled()) throw new HttpError(503, 'Telegram-бота на сервері не налаштовано', 'telegram_unavailable');
  const bot = await botUsername();
  if (!bot) throw new HttpError(503, 'Telegram тимчасово недоступний. Спробуйте пізніше.', 'telegram_unavailable');
  const { code, expires_at } = await createLinkCode(getPool(), u.id);
  return { deep_link: `https://t.me/${bot}?start=${code}`, command: `/start ${code}`, bot_username: bot, expires_at };
}

async function telegramUnlink(ctx: Ctx) {
  const u = me(ctx);
  return tx(async (db) => {
    await unlinkTelegram(db, u.id);
    await audit(db, ctx, { action: 'channels.telegram_unlink', objectType: 'user', objectId: u.id });
    return { linked: false };
  });
}

// ── Тестове повідомлення ──────────────────────────────────────────────────────
const CHANNEL_TITLES: Record<Exclude<Channel, 'in_app'>, string> = { push: 'push у браузері', email: 'email', telegram: 'Telegram' };

async function testChannel(ctx: Ctx) {
  const u = me(ctx);
  const b = await ctx.body(v.object({ channel: v.enum(['push', 'email', 'telegram'] as const) }));
  if (!channelConfigured(b.channel)) throw new HttpError(503, `Канал «${CHANNEL_TITLES[b.channel]}» на сервері не налаштовано`, 'channel_unavailable');
  if (!testLimiter.hit(u.id)) throw tooMany('Забагато тестових повідомлень. Спробуйте через кілька хвилин.', testLimiter.retryAfterSec(u.id));
  const db = getPool();
  const n = await one<{ id: string }>(
    `INSERT INTO notifications (user_id, category, type, title, body, link, fire_at, status, delivered_at, dedupe_key)
     VALUES ($1, 'system', 'test', 'Тестове сповіщення RODIVA', $2, '/settings/notifications', now(), 'sent', now(), $3) RETURNING id`,
    [u.id, `Канал «${CHANNEL_TITLES[b.channel]}» працює. Так виглядатимуть нагадування про роботи на полі.`, `test:${b.channel}:${Date.now()}`],
    db
  );
  const d = await one<{ id: string; notification_id: string; user_id: string; channel: 'push' | 'email' | 'telegram'; attempts: number }>(
    `INSERT INTO deliveries (notification_id, user_id, channel) VALUES ($1, $2, $3) RETURNING id, notification_id, user_id, channel, attempts`,
    [n!.id, u.id, b.channel],
    db
  );
  const r = await processOne(db, d!);
  const messages: Record<string, string> = {
    sent: 'Надіслано. Перевірте пристрій.',
    retry: 'Служба доставки зараз не відповідає — спробуємо ще раз автоматично.',
    skipped: r.error ? `Не надіслано: ${r.error}.` : 'Не надіслано.',
    failed: r.error ? `Не вдалося: ${r.error}.` : 'Не вдалося надіслати.',
    gave_up: 'Не вдалося надіслати.'
  };
  return { status: r.status, message: messages[r.status] ?? r.status };
}

// ── Відписка з листа (RFC 8058) ─────────────────────────────────────────────
function maskEmail(e: string): string {
  const [name, domain] = e.split('@');
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(6, name.length - 2)))}@${domain}`;
}

async function readToken(ctx: Ctx) {
  if (!unsubLimiter.hit(ctx.ip)) throw tooMany();
  const token = ctx.query.get('token') ?? '';
  const t = verifyUnsubscribeToken(token);
  if (!t) throw new HttpError(400, 'Посилання для відписки недійсне або пошкоджене', 'bad_token');
  const user = await one<{ id: string; email: string }>('SELECT id, email FROM users WHERE id = $1', [t.userId]);
  if (!user) throw new HttpError(400, 'Посилання для відписки недійсне', 'bad_token');
  const category = t.scope.startsWith('category:') ? t.scope.slice(9) : null;
  if (category && !CATEGORIES.some((c) => c.id === category)) throw new HttpError(400, 'Посилання для відписки недійсне', 'bad_token');
  if (!category && t.scope !== 'email') throw new HttpError(400, 'Посилання для відписки недійсне', 'bad_token');
  return { user, category };
}

async function unsubscribeInfo(ctx: Ctx) {
  const { user, category } = await readToken(ctx);
  const { settings } = await getSettings(getPool(), user.id);
  return {
    email: maskEmail(user.email),
    scope: category ? 'category' : 'email',
    category: category ? { id: category, title: categoryTitle(category) } : null,
    already: category ? !settings.categories[category as keyof typeof settings.categories] : !settings.channels.email
  };
}

async function unsubscribe(ctx: Ctx) {
  const { user, category } = await readToken(ctx);
  await tx(async (db) => {
    const s = await getSettings(db, user.id);
    const next = category
      ? { ...s.settings, categories: { ...s.settings.categories, [category]: false } }
      : { ...s.settings, channels: { ...s.settings.channels, email: false } };
    await saveSettings(db, user.id, next, null);
    await audit(db, ctx, { action: 'notifications.unsubscribe', objectType: 'user', objectId: user.id, after: { scope: category ? `category:${category}` : 'email' } }, { id: user.id, role: 'self' });
  });
  return {
    ok: true,
    message: category
      ? `Сповіщення категорії «${categoryTitle(category)}» вимкнено в усіх каналах. Увімкнути знову можна в налаштуваннях сповіщень.`
      : 'Email-сповіщення вимкнено. Нагадування й далі видно в застосунку; увімкнути листи можна в налаштуваннях.'
  };
}

/** Перехід за посиланням з листа (GET) нічого не змінює — сканери посилань у поштових сервісах
 *  відкривають усі посилання. Ведемо на сторінку з кнопкою підтвердження. */
function unsubscribeRedirect(ctx: Ctx) {
  const token = ctx.query.get('token') ?? '';
  return rawReply(303, '', { Location: `/unsubscribe?token=${encodeURIComponent(token)}` });
}

// ── Webhook Telegram ─────────────────────────────────────────────────────────
async function telegramWebhook(ctx: Ctx) {
  if (!telegramEnabled() || config.telegramMode !== 'webhook' || !config.telegramWebhookSecret) throw notFound();
  const got = Buffer.from(String(ctx.req.headers['x-telegram-bot-api-secret-token'] ?? ''));
  const expected = Buffer.from(config.telegramWebhookSecret);
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new HttpError(401, 'Неправильний секрет webhook', 'unauthorized');
  const raw = await ctx.rawBody(256 * 1024);
  let update: unknown;
  try {
    update = JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('Неправильний JSON');
  }
  await handleUpdate(update).catch((e) => console.error('[telegram] webhook:', (e as Error).message));
  return { ok: true };
}

// ── Статистика доставки для адміністратора ───────────────────────────────────
async function deliveryStats() {
  const byChannel = await query(
    `SELECT channel, status, count(*)::int AS n FROM deliveries WHERE created_at > now() - interval '7 days' GROUP BY channel, status ORDER BY channel, status`
  );
  const recentErrors = await query(
    `SELECT d.channel, d.status, d.attempts, d.last_error, d.created_at FROM deliveries d
      WHERE d.status IN ('failed', 'gave_up') OR (d.status = 'queued' AND d.attempts > 0)
      ORDER BY d.created_at DESC LIMIT 20`
  );
  const devices = await one<{ n: number }>('SELECT count(*)::int AS n FROM device_tokens WHERE revoked_at IS NULL');
  const tg = await one<{ n: number }>('SELECT count(*)::int AS n FROM telegram_links WHERE chat_id IS NOT NULL');
  return {
    configured: { push: channelConfigured('push'), email: channelConfigured('email'), telegram: channelConfigured('telegram'), telegram_mode: config.telegramMode },
    last_7_days: byChannel,
    recent_errors: recentErrors,
    push_devices: devices?.n ?? 0,
    telegram_links: tg?.n ?? 0
  };
}

export function registerChannelRoutes(r: Router): void {
  r.get('/api/v1/push/vapid-key', () => ({ available: Boolean(vapidKeys()), public_key: vapidKeys()?.publicKey ?? null }));
  r.get('/api/v1/me/devices', listDevices, { auth: true });
  r.post('/api/v1/me/devices', addDevice, { auth: true });
  r.post('/api/v1/devices', addDevice, { auth: true }); // ТЗ §18.1
  r.post('/api/v1/me/devices/remove', removeDeviceByEndpoint, { auth: true });
  r.delete('/api/v1/me/devices/:id', removeDevice, { auth: true });
  r.get('/api/v1/me/telegram', telegramStatus, { auth: true });
  r.post('/api/v1/me/telegram/link', telegramLink, { auth: true });
  r.delete('/api/v1/me/telegram', telegramUnlink, { auth: true });
  r.post('/api/v1/me/channels/test', testChannel, { auth: true });
  r.get('/api/v1/hooks/unsubscribe', unsubscribeRedirect);
  r.post('/api/v1/hooks/unsubscribe', unsubscribe);
  r.get('/api/v1/hooks/unsubscribe/info', unsubscribeInfo);
  r.post('/api/v1/hooks/telegram', telegramWebhook);
  r.get('/api/v1/admin/deliveries', deliveryStats, { auth: ['admin'] });
}

export { unsubscribeToken };
