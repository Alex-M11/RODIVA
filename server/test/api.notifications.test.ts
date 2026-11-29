// Сповіщення: сервер не надсилає вимкненого (ТЗ §31.3, §22.2, Додаток Г).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, query, setup, getPool, type TestEnv } from './helpers.js';
import { dispatchDue, sendDigests } from '../src/modules/notifications/notify.js';
import { defaultSettings } from '../../shared/src/notifications.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

async function scheduleAt(userId: string, category: string, fireAt: Date, key: string, critical = false, fieldId: string | null = null) {
  await query(
    `INSERT INTO notifications (user_id, category, type, title, fire_at, is_critical, dedupe_key, field_id) VALUES ($1, $2, 'test', $3, $4, $5, $6, $7)`,
    [userId, category, `Тест ${key}`, fireAt, critical, key, fieldId]
  );
}

test('головний перемикач: нічого не доставляється, навіть критичне', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const cur = await s1.get('/api/v1/me/notification-settings');
  const r = await s1.put('/api/v1/me/notification-settings', { version: cur.body.version, settings: { ...cur.body.settings, allEnabled: false } });
  assert.equal(r.status, 200, r.text);
  const noon = new Date('2026-10-06T09:00:00Z');
  await scheduleAt(env.s.users.student, 'weather', noon, 'frost-1', true);
  await scheduleAt(env.s.users.student, 'scouting', noon, 'scout-1');
  await dispatchDue(getPool(), noon);
  const rows = await query("SELECT dedupe_key, status, suppressed_reason FROM notifications WHERE dedupe_key IN ('frost-1', 'scout-1')");
  assert.ok(rows.every((x) => x.status === 'suppressed' && x.suppressed_reason === 'all_disabled'));
  // події агрокалендаря при цьому лишаються
  const ev = await query("SELECT count(*)::int AS n FROM calendar_events WHERE field_id = $1", [env.s.fieldIds.f3]);
  assert.ok(ev[0].n > 10);
  const back = await s1.get('/api/v1/me/notification-settings');
  await s1.put('/api/v1/me/notification-settings', { version: back.body.version, settings: { ...back.body.settings, allEnabled: true } });
});

test('категорія й поле вимкнені; тихі години відкладають; ліміт → дайджест', async () => {
  const uid = env.s.users.student2;
  const s = { ...defaultSettings(), categories: { ...defaultSettings().categories, learning: false }, mutedFieldIds: [env.s.fieldIds.f1] };
  await query('INSERT INTO notification_settings (user_id, settings) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings', [uid, JSON.stringify(s)]);
  const noon = new Date('2026-10-07T09:00:00Z');
  const night = new Date('2026-10-07T20:00:00Z'); // 23:00 Київ
  await scheduleAt(uid, 'learning', noon, 'learn-1');
  await scheduleAt(uid, 'scouting', noon, 'field-muted', false, env.s.fieldIds.f1);
  await scheduleAt(uid, 'scouting', night, 'night-1');
  for (let i = 0; i < 5; i++) await scheduleAt(uid, 'sowing_harvest', noon, `lim-${i}`);
  await dispatchDue(getPool(), noon);
  await dispatchDue(getPool(), night);
  const st = Object.fromEntries((await query('SELECT dedupe_key, status, suppressed_reason, fire_at FROM notifications WHERE user_id = $1', [uid])).map((r) => [r.dedupe_key, r]));
  assert.equal(st['learn-1'].suppressed_reason, 'category_disabled');
  assert.equal(st['field-muted'].suppressed_reason, 'field_muted');
  assert.equal(st['night-1'].status, 'scheduled');
  assert.equal(new Date(st['night-1'].fire_at).toISOString(), '2026-10-08T04:00:00.000Z');
  const limited = [0, 1, 2, 3, 4].map((i) => st[`lim-${i}`].status);
  assert.equal(limited.filter((x) => x === 'sent').length, 3);
  assert.equal(limited.filter((x) => x === 'digested').length, 2);
  const n = await sendDigests(getPool(), new Date('2026-10-07T15:30:00Z')); // 18:30 Київ
  assert.ok(n >= 1);
  const digest = await query("SELECT body FROM notifications WHERE user_id = $1 AND type = 'digest'", [uid]);
  assert.equal(digest.length, 1);
  assert.match(digest[0].body, /Тест lim-/);
});

test('дії зі сповіщення: відкласти, виконано (закриває подію), вимкнути такі', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const ev = await query("SELECT id FROM calendar_events WHERE field_id = $1 AND type = 'scouting' ORDER BY planned_from LIMIT 1", [env.s.fieldIds.f3]);
  const [n] = await query(
    `INSERT INTO notifications (user_id, category, type, title, fire_at, status, delivered_at, dedupe_key, event_id, field_id)
     VALUES ($1, 'scouting', 'scouting', 'Плановий огляд', now(), 'sent', now(), 'act-1', $2, $3) RETURNING id`,
    [env.s.users.student, ev[0].id, env.s.fieldIds.f3]
  );
  const sn = await s1.post(`/api/v1/notifications/${n.id}/snooze`, { days: 7 });
  assert.equal(sn.status, 200);
  assert.equal((await s1.post(`/api/v1/notifications/${n.id}/snooze`, { days: 3 })).status, 422);
  assert.equal((await s1.post(`/api/v1/notifications/${n.id}/done`)).status, 200);
  const e2 = await query('SELECT status FROM calendar_events WHERE id = $1', [ev[0].id]);
  assert.equal(e2[0].status, 'done');
  const mute = await s1.post(`/api/v1/notifications/${n.id}/mute`, { scope: 'field' });
  assert.equal(mute.status, 200);
  assert.ok(mute.body.settings.mutedFieldIds.includes(env.s.fieldIds.f3));
  const muteCat = await s1.post(`/api/v1/notifications/${n.id}/mute`, { scope: 'category' });
  assert.equal(muteCat.body.settings.categories.scouting, false);
  // чужі сповіщення недоступні
  const s2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await s2.post(`/api/v1/notifications/${n.id}/read`)).status, 404);
});

test('налаштування: конфлікт версій між пристроями', async () => {
  const a = await login(env.base, 'agronomist@rodiva.local');
  const b = await login(env.base, 'agronomist@rodiva.local');
  const cur = (await a.get('/api/v1/me/notification-settings')).body;
  assert.equal((await a.put('/api/v1/me/notification-settings', { version: cur.version, settings: { ...cur.settings, dailyLimit: 5 } })).status, 200);
  const stale = await b.put('/api/v1/me/notification-settings', { version: cur.version, settings: { ...cur.settings, dailyLimit: 8 } });
  assert.equal(stale.status, 409);
});

test('викладач не може змінити налаштування сповіщень студента', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  // API налаштувань лише «моє»: окремого маршруту для чужих налаштувань немає
  const r = await t.put(`/api/v1/users/${env.s.users.student}/notification-settings`, { version: 0, settings: defaultSettings() });
  assert.equal(r.status, 404);
});
