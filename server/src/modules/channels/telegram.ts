// Telegram-бот (ТЗ §31.3, §32.1): вмикається лише за бажанням користувача; прив'язка через
// одноразовий код /start; дії «Відкласти», «Виконано», «Вимкнути такі» прямо з повідомлення.
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.js';
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { getSettings, saveSettings } from '../notifications/settings.js';
import { appUrl } from './email.js';
import { audit } from '../audit/audit.js';

export function telegramEnabled(): boolean {
  return Boolean(config.telegramBotToken) && config.telegramMode !== 'off';
}

async function tg(method: string, body: Record<string, unknown>, timeoutMs = 15_000): Promise<{ ok: boolean; result?: any; description?: string; error_code?: number }> {
  const r = await fetch(`${config.telegramApiBase}/bot${config.telegramBotToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  return r.json() as Promise<{ ok: boolean; result?: any; description?: string; error_code?: number }>;
}

export async function botUsername(db: Queryable = getPool()): Promise<string | null> {
  const st = await one<{ bot_username: string | null }>('SELECT bot_username FROM telegram_state WHERE id = 1', [], db);
  if (st?.bot_username) return st.bot_username;
  try {
    const me = await tg('getMe', {});
    if (me.ok) {
      await query('UPDATE telegram_state SET bot_username = $1, updated_at = now() WHERE id = 1', [me.result.username], db);
      return me.result.username;
    }
  } catch {
    /* бот тимчасово недоступний */
  }
  return null;
}

const hashCode = (c: string) => createHash('sha256').update(c).digest('hex');

export async function createLinkCode(db: Queryable, userId: string): Promise<{ code: string; expires_at: string }> {
  const code = randomBytes(9).toString('base64url');
  const r = await one<{ link_code_expires_at: string }>(
    `INSERT INTO telegram_links (user_id, link_code_hash, link_code_expires_at) VALUES ($1, $2, now() + interval '15 minutes')
     ON CONFLICT (user_id) DO UPDATE SET link_code_hash = EXCLUDED.link_code_hash, link_code_expires_at = EXCLUDED.link_code_expires_at, updated_at = now()
     RETURNING link_code_expires_at`,
    [userId, hashCode(code)],
    db
  );
  return { code, expires_at: r!.link_code_expires_at };
}

export async function sendTelegram(chatId: number | string, text: string, buttons?: Array<Array<{ text: string; url?: string; callback_data?: string }>>): Promise<{ ok: boolean; blocked: boolean; retry: boolean; error?: string }> {
  try {
    const r = await tg('sendMessage', {
      chat_id: chatId,
      text: text.slice(0, 4000),
      disable_web_page_preview: true,
      ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {})
    });
    if (r.ok) return { ok: true, blocked: false, retry: false };
    const blocked = r.error_code === 403 || r.error_code === 400 && /chat not found/i.test(r.description ?? '');
    return { ok: false, blocked, retry: !blocked && (r.error_code === 429 || (r.error_code ?? 500) >= 500), error: r.description };
  } catch (e) {
    return { ok: false, blocked: false, retry: true, error: (e as Error).message };
  }
}

/** Кнопки дій для сповіщення: callback_data ≤ 64 байти. */
export function notificationButtons(n: { id: string; link: string | null; event_id: string | null; type: string }) {
  const rows: Array<Array<{ text: string; url?: string; callback_data?: string }>> = [];
  const url = appUrl(n.link ?? '/notifications');
  if (url.startsWith('https://')) rows.push([{ text: 'Відкрити в RODIVA', url }]);
  if (n.type === 'digest' || n.type === 'test') return rows.length ? rows : undefined;
  rows.push([{ text: 'Відкласти на день', callback_data: `s1:${n.id}` }, ...(n.event_id ? [{ text: 'Виконано', callback_data: `d:${n.id}` }] : [])]);
  rows.push([{ text: 'Вимкнути такі сповіщення', callback_data: `m:${n.id}` }]);
  return rows;
}

async function linkedUser(db: Queryable, chatId: number): Promise<string | null> {
  const r = await one<{ user_id: string }>('SELECT user_id FROM telegram_links WHERE chat_id = $1', [chatId], db);
  return r?.user_id ?? null;
}

/** Обробка одного оновлення Bot API (і для polling, і для webhook). */
export async function handleUpdate(update: any): Promise<void> {
  const msg = update.message;
  if (msg?.text && msg.chat?.type === 'private') {
    const chatId = Number(msg.chat.id);
    const text = String(msg.text).trim();
    if (text.startsWith('/start')) {
      const code = text.split(/\s+/)[1];
      if (!code) {
        await sendTelegram(chatId, 'Вітаємо в RODIVA! Щоб отримувати нагадування, натисніть «Під’єднати Telegram» у налаштуваннях сповіщень на сайті.');
        return;
      }
      const linked = await tx(async (db) => {
        const row = await one<{ user_id: string }>(
          `SELECT user_id FROM telegram_links WHERE link_code_hash = $1 AND link_code_expires_at > now() FOR UPDATE`,
          [hashCode(code)],
          db
        );
        if (!row) return null;
        await query('UPDATE telegram_links SET chat_id = NULL WHERE chat_id = $1 AND user_id <> $2', [chatId, row.user_id], db);
        await query(
          `UPDATE telegram_links SET chat_id = $2, username = $3, link_code_hash = NULL, link_code_expires_at = NULL, linked_at = now(), updated_at = now() WHERE user_id = $1`,
          [row.user_id, chatId, msg.from?.username ?? null],
          db
        );
        const s = await getSettings(db, row.user_id);
        await saveSettings(db, row.user_id, { ...s.settings, channels: { ...s.settings.channels, telegram: true } }, null);
        await audit(db, null, { action: 'channels.telegram_link', objectType: 'user', objectId: row.user_id, after: { username: msg.from?.username ?? null } }, { id: row.user_id, role: 'self' });
        return row.user_id;
      });
      await sendTelegram(chatId, linked ? 'Готово! Telegram під’єднано до RODIVA. Керувати сповіщеннями можна в налаштуваннях; щоб відключитися — надішліть /stop.' : 'Код недійсний або прострочений. Отримайте новий у налаштуваннях сповіщень RODIVA.');
      return;
    }
    if (text === '/stop') {
      const uid = await linkedUser(getPool(), chatId);
      if (uid) await unlinkTelegram(getPool(), uid);
      await sendTelegram(chatId, 'Telegram відключено від RODIVA. Нагадування сюди більше не надходитимуть.');
      return;
    }
    await sendTelegram(chatId, 'Цей бот лише надсилає нагадування RODIVA. Команди: /stop — відключитися.');
    return;
  }
  const cb = update.callback_query;
  if (cb?.data && cb.message?.chat?.id) {
    const chatId = Number(cb.message.chat.id);
    const [action, id] = String(cb.data).split(':');
    let answer = 'Немає доступу';
    const uid = await linkedUser(getPool(), chatId);
    if (uid && /^[0-9a-f-]{36}$/i.test(id ?? '')) {
      answer = await tx(async (db) => {
        const n = await one<{ id: string; category: string; event_id: string | null }>('SELECT id, category, event_id FROM notifications WHERE id = $1 AND user_id = $2', [id, uid], db);
        if (!n) return 'Сповіщення не знайдено';
        if (action === 's1') {
          await query(`UPDATE notifications SET status = 'scheduled', fire_at = now() + interval '1 day' WHERE id = $1`, [id], db);
          return 'Відкладено на 1 день';
        }
        if (action === 'd') {
          await query(`UPDATE notifications SET status = 'done' WHERE id = $1`, [id], db);
          if (n.event_id) await query(`UPDATE calendar_events SET status = 'done', done_at = now(), done_by = $2 WHERE id = $1 AND status = 'scheduled'`, [n.event_id, uid], db);
          return 'Позначено виконаним';
        }
        if (action === 'm') {
          const s = await getSettings(db, uid);
          await saveSettings(db, uid, { ...s.settings, categories: { ...s.settings.categories, [n.category]: false } }, null);
          return 'Такі сповіщення вимкнено';
        }
        return 'Невідома дія';
      });
    }
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: answer }).catch(() => undefined);
  }
}

export async function unlinkTelegram(db: Queryable, userId: string): Promise<void> {
  await query('UPDATE telegram_links SET chat_id = NULL, linked_at = NULL, updated_at = now() WHERE user_id = $1', [userId], db);
  const s = await getSettings(db, userId);
  if (s.settings.channels.telegram) await saveSettings(db, userId, { ...s.settings, channels: { ...s.settings.channels, telegram: false } }, null);
}

let polling = false;
let stopFlag = false;

/** Довге опитування getUpdates (режим polling) — окремий цикл, не блокує сервер. */
export function startTelegramPolling(): void {
  if (polling || !telegramEnabled() || config.telegramMode !== 'polling') return;
  polling = true;
  stopFlag = false;
  void (async () => {
    await tg('deleteWebhook', {}).catch(() => undefined);
    while (!stopFlag) {
      try {
        const st = await one<{ update_offset: number }>('SELECT update_offset FROM telegram_state WHERE id = 1');
        const r = await tg('getUpdates', { offset: Number(st?.update_offset ?? 0), timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35_000);
        if (r.ok && Array.isArray(r.result)) {
          for (const u of r.result) {
            await handleUpdate(u).catch((e) => console.error('[telegram] оновлення:', (e as Error).message));
            await query('UPDATE telegram_state SET update_offset = $1, updated_at = now() WHERE id = 1', [Number(u.update_id) + 1]);
          }
        } else if (!r.ok) await new Promise((res) => setTimeout(res, 5000));
      } catch {
        await new Promise((res) => setTimeout(res, 5000));
      }
    }
    polling = false;
  })();
}

export function stopTelegramPolling(): void {
  stopFlag = true;
}

/** Режим webhook: зареєструвати адресу з секретним токеном (Bot API перевіряє його в заголовку
 *  X-Telegram-Bot-Api-Secret-Token). Потрібен публічний HTTPS PUBLIC_URL. */
export async function setupTelegramWebhook(): Promise<{ ok: boolean; error?: string }> {
  if (!telegramEnabled() || config.telegramMode !== 'webhook') return { ok: false, error: 'режим webhook вимкнено' };
  if (!config.telegramWebhookSecret || !/^[A-Za-z0-9_-]{16,256}$/.test(config.telegramWebhookSecret)) {
    return { ok: false, error: 'TELEGRAM_WEBHOOK_SECRET: 16–256 символів A-Z, a-z, 0-9, _ або -' };
  }
  const url = appUrl('/api/v1/hooks/telegram');
  if (!url.startsWith('https://')) return { ok: false, error: 'Для webhook потрібен PUBLIC_URL з https://' };
  try {
    const r = await tg('setWebhook', { url, secret_token: config.telegramWebhookSecret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false });
    return r.ok ? { ok: true } : { ok: false, error: r.description };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
