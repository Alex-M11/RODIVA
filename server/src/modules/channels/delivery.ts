// Черга доставки зовнішніми каналами з повторами (ТЗ §18.2 «черга + повторна доставка; сервер не
// надсилає вимкнені користувачем категорії»; «видалення недійсних токенів»).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../../config.js';
import { one, query, type Queryable } from '../../db/pool.js';
import type { Channel } from '../../../../shared/src/notifications.js';
import { categoryTitle } from '../../../../shared/src/notifications.js';
import type { NotificationRow } from '../notifications/notify.js';
import { getSettings } from '../notifications/settings.js';
import { appUrl, sendMail } from './email.js';
import { notificationButtons, sendTelegram, telegramEnabled, unlinkTelegram } from './telegram.js';
import { sendPush, type VapidKeys } from './webpush.js';

export const BACKOFF_MIN = [1, 5, 30, 120, 720];
export const MAX_ATTEMPTS = BACKOFF_MIN.length + 1;

export function vapidKeys(): VapidKeys | null {
  return config.vapidPublicKey && config.vapidPrivateKey ? { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey } : null;
}

export function channelConfigured(c: Channel): boolean {
  if (c === 'push') return Boolean(vapidKeys());
  if (c === 'email') return Boolean(config.smtpUrl);
  if (c === 'telegram') return telegramEnabled();
  return true;
}

/** Хук сповіщень: поставити доставку в чергу для вибраних і налаштованих каналів. */
export async function enqueueDeliveries(db: Queryable, n: NotificationRow, channels: Channel[]): Promise<void> {
  for (const c of channels) {
    if (c === 'in_app' || !channelConfigured(c)) continue;
    await query(
      // повторна доставка після «Відкласти» — та сама черга, лічильник спроб з нуля
      `INSERT INTO deliveries (notification_id, user_id, channel) VALUES ($1, $2, $3)
       ON CONFLICT (notification_id, channel) DO UPDATE SET status = 'queued', attempts = 0, next_attempt_at = now(), last_error = NULL
        WHERE deliveries.status <> 'queued'`,
      [n.id, n.user_id, c],
      db
    );
  }
  kickDeliveries();
}

let kickTimer: NodeJS.Timeout | null = null;
let kickRunner: (() => Promise<unknown>) | null = null;
/** Запускач негайної обробки (під'єднується в extensions — через runJobOnce з advisory lock). */
export function setDeliveryKicker(fn: (() => Promise<unknown>) | null): void {
  kickRunner = fn;
}
/** Не чекати наступного такту фонових завдань: обробити чергу за ~2 с (після фіксації транзакції). */
function kickDeliveries(): void {
  if (!kickRunner || kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void kickRunner?.().catch((e) => console.error('[deliveries]', (e as Error).message));
  }, 2000);
  // у Node таймер не тримає процес; в автономній версії (браузер) unref немає
  (kickTimer as { unref?: () => void }).unref?.();
}

// ── Відписка в один клік (RFC 8058) ───────────────────────────────────────────
export function unsubscribeToken(userId: string, scope: string): string {
  const payload = Buffer.from(JSON.stringify({ u: userId, s: scope })).toString('base64url');
  const sig = createHmac('sha256', config.appSecret).update(`unsub.${payload}`).digest('base64url').slice(0, 32);
  return `${payload}.${sig}`;
}

export function verifyUnsubscribeToken(token: string): { userId: string; scope: string } | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = createHmac('sha256', config.appSecret).update(`unsub.${payload}`).digest('base64url').slice(0, 32);
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof p.u === 'string' && typeof p.s === 'string' ? { userId: p.u, scope: p.s } : null;
  } catch {
    return null;
  }
}

export interface DeliveryRow {
  id: string;
  notification_id: string;
  user_id: string;
  channel: 'push' | 'email' | 'telegram';
  attempts: number;
}

export type Outcome = { status: 'sent' | 'failed' | 'skipped'; retry: boolean; error?: string; detail?: unknown };

async function deliverPush(db: Queryable, d: DeliveryRow, n: any): Promise<Outcome> {
  const keys = vapidKeys();
  if (!keys) return { status: 'skipped', retry: false, error: 'VAPID не налаштовано' };
  const subs = await query<{ id: string; token: string; keys: { p256dh: string; auth: string } }>(
    `SELECT id, token, keys FROM device_tokens WHERE user_id = $1 AND platform = 'web' AND revoked_at IS NULL`,
    [d.user_id],
    db
  );
  if (!subs.length) return { status: 'skipped', retry: false, error: 'Немає підписок браузера' };
  const payload = { id: n.id, title: n.title, body: (n.body ?? '').slice(0, 600), link: n.link ?? '/notifications', category: n.category, event: Boolean(n.event_id), critical: Boolean(n.is_critical), type: n.type };
  let sent = 0;
  let retry = false;
  const errors: string[] = [];
  for (const s of subs) {
    const r = await sendPush({ endpoint: s.token, keys: s.keys }, payload, keys, config.vapidSubject, { urgency: n.is_critical ? 'high' : 'normal', topic: `n${n.id.slice(0, 8)}` });
    if (r.ok) {
      sent++;
      await query('UPDATE device_tokens SET last_seen_at = now(), failures = 0 WHERE id = $1', [s.id], db);
    } else if (r.gone) {
      await query(`UPDATE device_tokens SET revoked_at = now() WHERE id = $1`, [s.id], db);
      errors.push(`підписку видалено (${r.status})`);
    } else {
      retry = retry || r.retry;
      await query('UPDATE device_tokens SET failures = failures + 1 WHERE id = $1', [s.id], db);
      errors.push(r.error ?? 'помилка');
    }
  }
  if (sent) return { status: 'sent', retry: false, detail: { devices: sent } };
  return { status: 'failed', retry, error: errors.join('; ') };
}

async function deliverEmail(db: Queryable, d: DeliveryRow, n: any): Promise<Outcome> {
  const u = await one<{ email: string; display_name: string }>('SELECT email, display_name FROM users WHERE id = $1', [d.user_id], db);
  if (!u) return { status: 'skipped', retry: false };
  const unsubAll = appUrl(`/api/v1/hooks/unsubscribe?token=${unsubscribeToken(d.user_id, 'email')}`);
  const unsubCat = appUrl(`/unsubscribe?token=${unsubscribeToken(d.user_id, `category:${n.category}`)}`);
  const link = appUrl(n.link ?? '/notifications');
  const text = [
    n.body ? `${n.title}\n\n${n.body}` : n.title,
    '',
    `Відкрити: ${link}`,
    '',
    '—',
    `Ви отримали цей лист, бо ввімкнули email-сповіщення RODIVA (категорія «${categoryTitle(n.category)}»).`,
    `Вимкнути такі сповіщення: ${unsubCat}`,
    `Відписатися від усіх листів: ${unsubAll}`
  ].join('\n');
  const r = await sendMail({
    to: u.email,
    subject: `RODIVA: ${n.title}`,
    text,
    headers: { 'List-Unsubscribe': `<${unsubAll}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'Auto-Submitted': 'auto-generated' }
  });
  if (r.skipped) return { status: 'skipped', retry: false, error: 'SMTP не налаштовано' };
  return r.ok ? { status: 'sent', retry: false } : { status: 'failed', retry: true, error: r.error };
}

async function deliverTelegram(db: Queryable, d: DeliveryRow, n: any): Promise<Outcome> {
  const link = await one<{ chat_id: string | null }>('SELECT chat_id FROM telegram_links WHERE user_id = $1', [d.user_id], db);
  if (!link?.chat_id) return { status: 'skipped', retry: false, error: 'Telegram не під’єднано' };
  const text = `${n.is_critical ? '⚠️ ' : ''}${n.title}${n.body ? `\n\n${n.body}` : ''}`;
  const r = await sendTelegram(link.chat_id, text, notificationButtons(n));
  if (r.ok) return { status: 'sent', retry: false };
  if (r.blocked) {
    await unlinkTelegram(db, d.user_id);
    return { status: 'failed', retry: false, error: 'Бота заблоковано користувачем — Telegram відключено' };
  }
  return { status: 'failed', retry: r.retry, error: r.error };
}

/** Одна доставка. Перед відправкою ще раз перевіряються налаштування (крім тестового повідомлення,
 *  яке користувач щойно сам замовив). */
export async function processOne(db: Queryable, d: DeliveryRow, now = new Date()): Promise<{ status: string; error?: string }> {
  const n = await one('SELECT * FROM notifications WHERE id = $1', [d.notification_id], db);
  const { settings } = await getSettings(db, d.user_id);
  let out: Outcome;
  try {
    if (!n || n.status === 'cancelled') out = { status: 'skipped', retry: false, error: 'сповіщення скасовано' };
    else if (n.type !== 'test' && (!settings.allEnabled || !settings.channels[d.channel] || (n.type !== 'digest' && !settings.categories[n.category as keyof typeof settings.categories]))) {
      out = { status: 'skipped', retry: false, error: 'вимкнено в налаштуваннях' };
    } else if (d.channel === 'push') out = await deliverPush(db, d, n);
    else if (d.channel === 'email') out = await deliverEmail(db, d, n);
    else out = await deliverTelegram(db, d, n);
  } catch (e) {
    out = { status: 'failed', retry: true, error: (e as Error).message };
  }

  const attempts = d.attempts + 1;
  if (out.status === 'failed' && out.retry && attempts < MAX_ATTEMPTS) {
    await query(
      `UPDATE deliveries SET attempts = $2, last_error = $3, next_attempt_at = $4::timestamptz + make_interval(mins => $5) WHERE id = $1`,
      [d.id, attempts, out.error ?? null, now, BACKOFF_MIN[attempts - 1]],
      db
    );
    return { status: 'retry', error: out.error };
  }
  const final = out.status === 'failed' && out.retry ? 'gave_up' : out.status;
  await query(
    `UPDATE deliveries SET status = $2, attempts = $3, last_error = $4, detail = $5, sent_at = CASE WHEN $2 = 'sent' THEN $6::timestamptz ELSE sent_at END WHERE id = $1`,
    [d.id, final, attempts, out.error ?? null, out.detail ? JSON.stringify(out.detail) : null, now],
    db
  );
  return { status: final, error: out.error };
}

/** Обробка черги доставки (фонове завдання). */
export async function processDeliveries(db: Queryable, now = new Date(), limit = 100): Promise<Record<string, number>> {
  const stats: Record<string, number> = { sent: 0, failed: 0, gave_up: 0, skipped: 0, retry: 0 };
  const rows = await query<DeliveryRow>(
    `SELECT id, notification_id, user_id, channel, attempts FROM deliveries
      WHERE status = 'queued' AND next_attempt_at <= $1 ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED`,
    [now, limit],
    db
  );
  for (const d of rows) {
    const r = await processOne(db, d, now);
    stats[r.status] = (stats[r.status] ?? 0) + 1;
  }
  return stats;
}
