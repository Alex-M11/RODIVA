// Канали сповіщень (ТЗ §18.2, §31.3): Web Push (RFC 8291/8292), email з відпискою в один клік
// (RFC 8058), Telegram; повтори з відступом; вимкнене в налаштуваннях не надсилається.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login, query, setup, getPool, type TestEnv } from './helpers.js';
import { decryptPush, mailHeader, mailText, startFakePush, startFakeSmtp, startFakeTelegram, uaKeys, verifyVapid } from './fakes-channels.js';
import { config } from '../src/config.js';
import { dispatchOne, notifyUsers, type NotificationRow } from '../src/modules/notifications/notify.js';
import { BACKOFF_MIN, MAX_ATTEMPTS, processDeliveries } from '../src/modules/channels/delivery.js';
import { generateVapidKeys } from '../src/modules/channels/webpush.js';
import { addDays, dateInTz, zonedTimeToUtc } from '../../shared/src/dates.js';

let env: TestEnv;
let push: Awaited<ReturnType<typeof startFakePush>>;
let smtp: Awaited<ReturnType<typeof startFakeSmtp>>;
let tg: Awaited<ReturnType<typeof startFakeTelegram>>;
const saved = { ...config };
const WEBHOOK_SECRET = 'test-webhook-secret-0123456789';

before(async () => {
  env = await setup();
  push = await startFakePush();
  smtp = await startFakeSmtp();
  tg = await startFakeTelegram();
  const keys = generateVapidKeys();
  Object.assign(config, {
    vapidPublicKey: keys.publicKey,
    vapidPrivateKey: keys.privateKey,
    vapidSubject: 'mailto:test@rodiva.local',
    smtpUrl: `smtp://mailer:secret@127.0.0.1:${smtp.port}`,
    telegramBotToken: tg.token,
    telegramApiBase: tg.base,
    telegramMode: 'webhook',
    telegramWebhookSecret: WEBHOOK_SECRET,
    publicUrl: 'https://rodiva.example'
  });
});
after(async () => {
  Object.assign(config, saved);
  await push.close();
  await smtp.close();
  await tg.close();
  await env.close();
});

/** Полудень за Києвом через N днів — поза тихими годинами за замовчуванням. */
function noon(dayOffset: number): Date {
  return zonedTimeToUtc(addDays(dateInTz(new Date(), 'Europe/Kyiv'), dayOffset), '12:00', 'Europe/Kyiv');
}

async function enableChannels(c: Client, channels: Partial<Record<'push' | 'email' | 'telegram', boolean>>) {
  const cur = await c.get('/api/v1/me/notification-settings');
  const r = await c.put('/api/v1/me/notification-settings', { version: cur.body.version, settings: { ...cur.body.settings, channels: { ...cur.body.settings.channels, ...channels } } });
  assert.equal(r.status, 200, r.text);
}

let seq = 0;
async function notifyAndDispatch(userId: string, at: Date, opts: { category?: string; critical?: boolean } = {}): Promise<NotificationRow> {
  const key = `chan-test-${++seq}`;
  await notifyUsers(getPool(), [userId], {
    category: (opts.category ?? 'scouting') as any,
    type: 'reminder',
    title: `Огляд поля №${seq}`,
    body: 'Перевірте сходи на краю поля.',
    link: '/fields',
    fireAt: new Date(at.getTime() + 3600_000 * 24 * 365), // ще не настав — відправимо вручну
    critical: opts.critical ?? false,
    dedupeKey: key
  });
  const [row] = await query<NotificationRow>('SELECT * FROM notifications WHERE user_id = $1 AND dedupe_key = $2', [userId, key]);
  assert.equal(await dispatchOne(getPool(), { ...row, fire_at: at }, at), 'sent');
  return row;
}

const deliveryOf = async (nid: string, channel: string) => (await query('SELECT * FROM deliveries WHERE notification_id = $1 AND channel = $2', [nid, channel]))[0];

test('VAPID-ключ і підписка браузера: перевірка ключів, канал push вмикається, кінцева точка не видається', async () => {
  const anon = new Client(env.base);
  const k = await anon.get('/api/v1/push/vapid-key');
  assert.equal(k.status, 200);
  assert.equal(k.body.public_key, config.vapidPublicKey);

  const c = await login(env.base, 'student@rodiva.local');
  const ua = uaKeys();
  const bad = await c.post('/api/v1/me/devices', { platform: 'web', endpoint: `${push.base}/push/x`, keys: { p256dh: 'A'.repeat(87), auth: ua.auth } });
  assert.equal(bad.status, 400, bad.text);
  const evil = await c.post('/api/v1/me/devices', { platform: 'web', endpoint: 'http://evil.example/push', keys: { p256dh: ua.p256dh, auth: ua.auth } });
  assert.equal(evil.status, 400);
  const ok = await c.post('/api/v1/me/devices', { platform: 'web', endpoint: `${push.base}/push/student-1`, keys: { p256dh: ua.p256dh, auth: ua.auth } });
  assert.equal(ok.status, 201, ok.text);
  const s = await c.get('/api/v1/me/notification-settings');
  assert.equal(s.body.settings.channels.push, true);
  const list = await c.get('/api/v1/me/devices');
  assert.equal(list.body.items.length, 1);
  assert.ok(!JSON.stringify(list.body).includes('/push/student-1'), 'повна адреса підписки не видається');
  // чужий пристрій — 404
  const other = await login(env.base, 'student2@rodiva.local');
  assert.equal((await other.del(`/api/v1/me/devices/${ok.body.id}`)).status, 404);
  // секрети підписки не потрапляють в аудит
  const a = await query("SELECT after_json::text AS t FROM audit_logs WHERE action = 'channels.device_add'");
  assert.ok(a.length && !a[0].t.includes(ua.auth));
});

test('push: зашифровано за RFC 8291, VAPID-підпис дійсний, дані сповіщення доходять', async () => {
  const uid = env.s.users.student;
  const ua = uaKeys();
  const c = await login(env.base, 'student@rodiva.local');
  await c.post('/api/v1/me/devices', { platform: 'web', endpoint: `${push.base}/push/student-2`, keys: { p256dh: ua.p256dh, auth: ua.auth } });
  push.state.requests.length = 0;
  push.state.status.set('/push/student-1', 410); // перша підписка застаріла
  const at = noon(1);
  const n = await notifyAndDispatch(uid, at);
  const stats = await processDeliveries(getPool(), at);
  assert.equal(stats.sent, 1, JSON.stringify(stats));
  const req = push.state.requests.find((r) => r.path === '/push/student-2')!;
  assert.ok(req, 'запит до служби доставки');
  assert.equal(req.headers['content-encoding'], 'aes128gcm');
  assert.ok(Number(req.headers.ttl) > 0);
  const v = verifyVapid(String(req.headers.authorization), push.base);
  assert.ok(v.ok, v.error ?? "");
  assert.equal(v.claims.sub, 'mailto:test@rodiva.local');
  const payload = JSON.parse(decryptPush(req.body, ua));
  assert.equal(payload.id, n.id);
  assert.equal(payload.title, n.title);
  assert.equal(payload.link, '/fields');
  // 410 → підписку відкликано (ТЗ §18.2 «видалення недійсних токенів»)
  const gone = await query("SELECT revoked_at FROM device_tokens WHERE token LIKE '%/push/student-1'");
  assert.ok(gone[0].revoked_at);
  const d = await deliveryOf(n.id, 'push');
  assert.equal(d.status, 'sent');
  assert.deepEqual(d.detail, { devices: 1 });
});

test('повтори з відступом 1→5→30→120→720 хв, потім «gave_up»', async () => {
  const uid = env.s.users.student;
  push.state.status.set('/push/student-2', 503);
  let at = noon(2);
  const n = await notifyAndDispatch(uid, at);
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    await processDeliveries(getPool(), at);
    const d = await deliveryOf(n.id, 'push');
    assert.equal(d.attempts, i + 1);
    if (i < BACKOFF_MIN.length) {
      assert.equal(d.status, 'queued');
      const waitMin = (new Date(d.next_attempt_at).getTime() - at.getTime()) / 60000;
      assert.equal(waitMin, BACKOFF_MIN[i]);
      // раніше строку — не чіпаємо
      await processDeliveries(getPool(), new Date(at.getTime() + (waitMin - 0.5) * 60000));
      assert.equal((await deliveryOf(n.id, 'push')).attempts, i + 1);
      at = new Date(d.next_attempt_at);
    } else {
      assert.equal(d.status, 'gave_up');
      assert.match(d.last_error, /503/);
    }
  }
  push.state.status.delete('/push/student-2');
});

test('сервер перевіряє налаштування перед відправкою: вимкнений канал/категорія не надсилаються', async () => {
  const uid = env.s.users.student;
  const c = await login(env.base, 'student@rodiva.local');
  const at = noon(3);
  const n = await notifyAndDispatch(uid, at);
  assert.equal((await deliveryOf(n.id, 'push')).status, 'queued');
  await enableChannels(c, { push: false });
  push.state.requests.length = 0;
  await processDeliveries(getPool(), at);
  const d = await deliveryOf(n.id, 'push');
  assert.equal(d.status, 'skipped');
  assert.equal(push.state.requests.length, 0);
  await enableChannels(c, { push: true });
  // «Відкласти» → після нового часу доставка ставиться в чергу знову
  const snooze = await c.post(`/api/v1/notifications/${n.id}/snooze`, { days: 1 });
  assert.equal(snooze.status, 200, snooze.text);
  const [row] = await query<NotificationRow>('SELECT * FROM notifications WHERE id = $1', [n.id]);
  const at2 = noon(4);
  await dispatchOne(getPool(), { ...row, fire_at: at2 }, at2);
  const d2 = await deliveryOf(n.id, 'push');
  assert.equal(d2.status, 'queued');
  assert.equal(d2.attempts, 0);
  await processDeliveries(getPool(), at2);
  assert.equal((await deliveryOf(n.id, 'push')).status, 'sent');
});

test('email: лист через SMTP з List-Unsubscribe; відписка в один клік без входу (RFC 8058)', async () => {
  const uid = env.s.users.student2;
  const c = await login(env.base, 'student2@rodiva.local');
  await enableChannels(c, { email: true });
  smtp.state.messages.length = 0;
  smtp.state.failMailFrom = 1; // перша спроба — тимчасова помилка 451
  const at = noon(1);
  const n = await notifyAndDispatch(uid, at, { category: 'sowing_harvest' });
  await processDeliveries(getPool(), at);
  const d1 = await deliveryOf(n.id, 'email');
  assert.equal(d1.status, 'queued');
  assert.match(d1.last_error, /451/);
  await processDeliveries(getPool(), new Date(at.getTime() + 61_000));
  assert.equal((await deliveryOf(n.id, 'email')).status, 'sent');
  assert.equal(smtp.state.messages.length, 1);
  const m = smtp.state.messages[0];
  assert.equal(m.auth, '\u0000mailer\u0000secret');
  assert.deepEqual(m.to, ['<student2@rodiva.local>']);
  assert.match(mailHeader(m.data, 'Subject')!, /^=\?UTF-8\?B\?/);
  assert.equal(mailHeader(m.data, 'List-Unsubscribe-Post'), 'List-Unsubscribe=One-Click');
  const lu = mailHeader(m.data, 'List-Unsubscribe')!;
  assert.match(lu, /^<https:\/\/rodiva\.example\/api\/v1\/hooks\/unsubscribe\?token=[^>]+>$/);
  const text = mailText(m.data);
  assert.ok(text.includes(n.title));
  assert.ok(text.includes('https://rodiva.example/fields'));
  assert.match(text, /категорія «Посів і збір»/);

  const token = new URL(lu.slice(1, -1)).searchParams.get('token')!;
  const anon = new Client(env.base);
  // GET нічого не змінює — веде на сторінку підтвердження
  const g = await anon.get(`/api/v1/hooks/unsubscribe?token=${encodeURIComponent(token)}`);
  assert.equal(g.status, 303);
  assert.match(g.headers.get('location')!, /^\/unsubscribe\?token=/);
  const info = await anon.get(`/api/v1/hooks/unsubscribe/info?token=${encodeURIComponent(token)}`);
  assert.equal(info.status, 200);
  assert.equal(info.body.scope, 'email');
  assert.equal(info.body.already, false);
  assert.ok(!info.body.email.includes('student2@'), 'адреса замаскована');
  // підроблений токен
  const forged = token.slice(0, -2) + (token.endsWith('A') ? 'BB' : 'AA');
  assert.equal((await anon.req('POST', `/api/v1/hooks/unsubscribe?token=${encodeURIComponent(forged)}`, undefined, { csrf: false })).status, 400);
  // поштовий клієнт: POST без cookie та без CSRF-заголовка, тіло form-urlencoded
  const p = await anon.req('POST', `/api/v1/hooks/unsubscribe?token=${encodeURIComponent(token)}`, undefined, {
    csrf: false,
    raw: Buffer.from('List-Unsubscribe=One-Click'),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  });
  assert.equal(p.status, 200, p.text);
  const s = await c.get('/api/v1/me/notification-settings');
  assert.equal(s.body.settings.channels.email, false);
  assert.equal(s.body.settings.categories.sowing_harvest, true, 'категорії не зачеплено');
  const audit = await query("SELECT actor_id FROM audit_logs WHERE action = 'notifications.unsubscribe'");
  assert.equal(audit[0].actor_id, uid);
});

test('email: відписка від категорії за посиланням у тексті листа', async () => {
  const c = await login(env.base, 'student2@rodiva.local');
  await enableChannels(c, { email: true });
  const text = mailText(smtp.state.messages[0].data);
  const link = text.match(/Вимкнути такі сповіщення: (\S+)/)![1];
  const u = new URL(link);
  assert.equal(u.pathname, '/unsubscribe');
  const anon = new Client(env.base);
  const token = u.searchParams.get('token')!;
  const info = await anon.get(`/api/v1/hooks/unsubscribe/info?token=${encodeURIComponent(token)}`);
  assert.equal(info.body.scope, 'category');
  assert.equal(info.body.category.title, 'Посів і збір');
  const r = await anon.req('POST', `/api/v1/hooks/unsubscribe?token=${encodeURIComponent(token)}`, undefined, { csrf: false });
  assert.equal(r.status, 200);
  const s = await c.get('/api/v1/me/notification-settings');
  assert.equal(s.body.settings.categories.sowing_harvest, false);
  assert.equal(s.body.settings.channels.email, true);
});

test('Telegram: прив’язка кодом через webhook (секрет перевіряється), кнопки дій, /stop', async () => {
  const uid = env.s.users.teacher;
  const c = await login(env.base, 'teacher@rodiva.local');
  const st0 = await c.get('/api/v1/me/telegram');
  assert.equal(st0.body.available, true);
  assert.equal(st0.body.linked, false);
  const link = await c.post('/api/v1/me/telegram/link');
  assert.equal(link.status, 200, link.text);
  assert.match(link.body.deep_link, /^https:\/\/t\.me\/rodiva_test_bot\?start=[A-Za-z0-9_-]+$/);
  const code = new URL(link.body.deep_link).searchParams.get('start');
  const update = { update_id: 1, message: { message_id: 1, text: `/start ${code}`, chat: { id: 777001, type: 'private' }, from: { id: 777001, username: 'teacher_tg' } } };
  const anon = new Client(env.base);
  const wrong = await anon.req('POST', '/api/v1/hooks/telegram', update, { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': 'nope' } });
  assert.equal(wrong.status, 401);
  const right = await anon.req('POST', '/api/v1/hooks/telegram', update, { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } });
  assert.equal(right.status, 200, right.text);
  const st = await c.get('/api/v1/me/telegram');
  assert.equal(st.body.linked, true);
  assert.equal(st.body.username, 'teacher_tg');
  assert.equal((await c.get('/api/v1/me/notification-settings')).body.settings.channels.telegram, true);
  // код одноразовий
  tg.state.calls.length = 0;
  await anon.req('POST', '/api/v1/hooks/telegram', { ...update, update_id: 2, message: { ...update.message, chat: { id: 888, type: 'private' } } }, { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } });
  assert.match(tg.state.calls.find((x) => x.method === 'sendMessage')!.body.text, /недійсний/);

  const at = noon(1);
  const n = await notifyAndDispatch(uid, at, { category: 'scouting' });
  await query(`UPDATE notifications SET event_id = (SELECT id FROM calendar_events LIMIT 1) WHERE id = $1`, [n.id]);
  tg.state.calls.length = 0;
  await processDeliveries(getPool(), at);
  const sent = tg.state.calls.find((x) => x.method === 'sendMessage')!;
  assert.equal(String(sent.body.chat_id), '777001');
  assert.ok(sent.body.text.includes(n.title));
  const buttons = sent.body.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some((b: any) => b.url === 'https://rodiva.example/fields'));
  assert.ok(buttons.some((b: any) => b.callback_data === `s1:${n.id}`));
  assert.ok(buttons.some((b: any) => b.callback_data === `d:${n.id}`));
  assert.ok(buttons.every((b: any) => !b.callback_data || Buffer.byteLength(b.callback_data) <= 64));

  // «Вимкнути такі» з чужого чату — без ефекту
  const cb = (chatId: number, data: string, id: number) => ({ update_id: id, callback_query: { id: `cb${id}`, data, from: { id: chatId }, message: { message_id: 5, chat: { id: chatId, type: 'private' } } } });
  await anon.req('POST', '/api/v1/hooks/telegram', cb(999, `m:${n.id}`, 3), { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } });
  assert.equal((await c.get('/api/v1/me/notification-settings')).body.settings.categories.scouting, true);
  await anon.req('POST', '/api/v1/hooks/telegram', cb(777001, `m:${n.id}`, 4), { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } });
  assert.equal((await c.get('/api/v1/me/notification-settings')).body.settings.categories.scouting, false);
  await anon.req('POST', '/api/v1/hooks/telegram', cb(777001, `s1:${n.id}`, 5), { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } });
  const [snoozed] = await query('SELECT status, fire_at FROM notifications WHERE id = $1', [n.id]);
  assert.equal(snoozed.status, 'scheduled');
  assert.ok(tg.state.calls.some((x) => x.method === 'answerCallbackQuery' && x.body.text === 'Відкладено на 1 день'));

  // /stop — відключення
  await anon.req('POST', '/api/v1/hooks/telegram', { update_id: 6, message: { message_id: 9, text: '/stop', chat: { id: 777001, type: 'private' }, from: { id: 777001 } } }, { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } });
  assert.equal((await c.get('/api/v1/me/telegram')).body.linked, false);
  assert.equal((await c.get('/api/v1/me/notification-settings')).body.settings.channels.telegram, false);
});

test('Telegram: бот заблокований користувачем → канал відключається без повторів; 5xx → повтор', async () => {
  const uid = env.s.users.agronomist;
  const c = await login(env.base, 'agronomist@rodiva.local');
  const link = await c.post('/api/v1/me/telegram/link');
  const code = new URL(link.body.deep_link).searchParams.get('start');
  const anon = new Client(env.base);
  await anon.req('POST', '/api/v1/hooks/telegram', { update_id: 10, message: { message_id: 1, text: `/start ${code}`, chat: { id: 555, type: 'private' }, from: { id: 555 } } }, { csrf: false, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } });
  assert.equal((await c.get('/api/v1/me/telegram')).body.linked, true);

  tg.state.fail5xx = 1;
  const at = noon(1);
  const n1 = await notifyAndDispatch(uid, at);
  await processDeliveries(getPool(), at);
  assert.equal((await deliveryOf(n1.id, 'telegram')).status, 'queued');
  await processDeliveries(getPool(), new Date(at.getTime() + 61_000));
  assert.equal((await deliveryOf(n1.id, 'telegram')).status, 'sent');

  tg.state.blocked.add(555);
  const n2 = await notifyAndDispatch(uid, noon(2));
  await processDeliveries(getPool(), noon(2));
  const d = await deliveryOf(n2.id, 'telegram');
  assert.equal(d.status, 'failed');
  assert.match(d.last_error, /заблоковано/);
  assert.equal((await c.get('/api/v1/me/telegram')).body.linked, false);
});

test('тестове повідомлення в канал і обмеження частоти; статистика доставки — лише адміністратору', async () => {
  const c = await login(env.base, 'manager@rodiva.local');
  const ua = uaKeys();
  await c.post('/api/v1/me/devices', { platform: 'web', endpoint: `${push.base}/push/manager`, keys: { p256dh: ua.p256dh, auth: ua.auth } });
  push.state.requests.length = 0;
  const r = await c.post('/api/v1/me/channels/test', { channel: 'push' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.status, 'sent');
  const payload = JSON.parse(decryptPush(push.state.requests[0].body, ua));
  assert.equal(payload.title, 'Тестове сповіщення RODIVA');
  // тестове в email доходить навіть коли канал ще вимкнено (користувач перевіряє перед увімкненням)
  smtp.state.messages.length = 0;
  const e = await c.post('/api/v1/me/channels/test', { channel: 'email' });
  assert.equal(e.body.status, 'sent', e.text);
  assert.equal(smtp.state.messages.length, 1);
  for (let i = 0; i < 3; i++) await c.post('/api/v1/me/channels/test', { channel: 'push' });
  assert.equal((await c.post('/api/v1/me/channels/test', { channel: 'push' })).status, 429);

  // вилучення підписки за адресою (вихід з акаунта на цьому пристрої)
  const rm = await c.post('/api/v1/me/devices/remove', { endpoint: `${push.base}/push/manager` });
  assert.equal(rm.body.removed, true);
  assert.equal((await c.get('/api/v1/me/devices')).body.items.length, 0);

  assert.equal((await c.get('/api/v1/admin/deliveries')).status, 403);
  const admin = await login(env.base, 'admin@rodiva.local');
  const stats = await admin.get('/api/v1/admin/deliveries');
  assert.equal(stats.status, 200, stats.text);
  assert.equal(stats.body.configured.push, true);
  assert.ok(stats.body.last_7_days.some((x: any) => x.channel === 'push' && x.status === 'sent'));
  assert.ok(stats.body.recent_errors.some((x: any) => x.status === 'gave_up'));
});

test('пристрій, яким тепер користується інша людина, перестає отримувати чужі сповіщення', async () => {
  const ua = uaKeys();
  const a = await login(env.base, 'student@rodiva.local');
  const b = await login(env.base, 'student2@rodiva.local');
  const endpoint = `${push.base}/push/shared-pc`;
  await a.post('/api/v1/me/devices', { platform: 'web', endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } });
  await b.post('/api/v1/me/devices', { platform: 'web', endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } });
  const rows = await query('SELECT user_id, revoked_at FROM device_tokens WHERE token = $1 ORDER BY created_at', [endpoint]);
  assert.equal(rows.length, 2);
  assert.ok(rows.find((x) => x.user_id === env.s.users.student)!.revoked_at);
  assert.equal(rows.find((x) => x.user_id === env.s.users.student2)!.revoked_at, null);
});
