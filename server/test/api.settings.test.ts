// Налаштування коледжу й мапи: назва, господарство з місцем на мапі, ключ Google Maps (лише адміністратор),
// видача ключа користувачам після входу, CSP з хостом плиток Google без чужих скриптів.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login, query, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

const KEY = 'AIzaSyTest-Key_0123456789abcdefghijklm';

test('ключ Google Maps: задає лише адміністратор, перевіряється формат, у журналі — без повного ключа; бачать користувачі після входу', async () => {
  assert.equal((await new Client(env.base).get('/api/v1/maps/config')).status, 401);
  const st = await login(env.base, 'student@rodiva.local');
  assert.deepEqual((await st.get('/api/v1/maps/config')).body, { provider: 'free', google_key: null, reason: 'no_key' });
  const t = await login(env.base, 'teacher@rodiva.local');
  assert.equal((await t.get('/api/v1/admin/settings')).status, 403);
  assert.equal((await t.patch('/api/v1/admin/settings', { google_maps_key: KEY })).status, 403);

  const a = await login(env.base, 'admin@rodiva.local');
  const s0 = await a.get('/api/v1/admin/settings');
  assert.equal(s0.status, 200, s0.text);
  assert.equal(s0.body.maps.google_key_set, false);
  assert.equal(s0.body.maps.available_here, true);
  assert.ok(s0.body.farms.length >= 1);
  assert.equal((await a.patch('/api/v1/admin/settings', { google_maps_key: 'не ключ <script>' })).status, 422);
  assert.equal((await a.patch('/api/v1/admin/settings', { google_maps_key: 'short' })).status, 422);

  const s1 = await a.patch('/api/v1/admin/settings', { google_maps_key: `  ${KEY}  ` });
  assert.equal(s1.status, 200, s1.text);
  assert.equal(s1.body.maps.google_key_set, true);
  assert.equal(s1.body.maps.source, 'settings');
  assert.equal(s1.body.maps.google_key_masked, 'AIza…ijklm'.replace('ijklm', KEY.slice(-4)));
  assert.ok(!JSON.stringify(s1.body).includes(KEY), 'адміністратору повний ключ не повертається');
  const log = await query("SELECT after_json FROM audit_logs WHERE action = 'settings.update' ORDER BY at DESC LIMIT 1");
  assert.ok(!JSON.stringify(log[0].after_json).includes(KEY), 'у журналі аудиту — лише маска');

  assert.deepEqual((await st.get('/api/v1/maps/config')).body, { provider: 'google', google_key: KEY, reason: null });

  const s2 = await a.patch('/api/v1/admin/settings', { google_maps_key: null });
  assert.equal(s2.body.maps.google_key_set, false);
  assert.equal((await st.get('/api/v1/maps/config')).body.provider, 'free');
});

test('назва коледжу й господарство: місце на мапі обома координатами, часовий пояс перевіряється, центр — у профілі', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const r = await a.patch('/api/v1/admin/settings', { org_name: 'ВСП «Тестовий фаховий коледж»' });
  assert.equal(r.status, 200);
  assert.equal((await new Client(env.base).get('/api/v1/setup/status')).body.org_name, 'ВСП «Тестовий фаховий коледж»');

  const farm = env.s.farmId;
  assert.equal((await a.patch(`/api/v1/admin/farms/${farm}`, { center_lat: 49.81 })).status, 422);
  assert.equal((await a.patch(`/api/v1/admin/farms/${farm}`, { timezone: 'Mars/Olympus' })).status, 422);
  assert.equal((await a.patch(`/api/v1/admin/farms/${farm}`, { center_lat: 95, center_lon: 30 })).status, 422);
  const ok = await a.patch(`/api/v1/admin/farms/${farm}`, { center_lat: 49.81, center_lon: 30.12, region: 'Київська обл.' });
  assert.equal(ok.status, 200, ok.text);
  const me = (await a.get('/api/v1/me')).body;
  const f = me.farms.find((x: any) => x.id === farm);
  assert.equal(f.center_lat, 49.81);
  assert.equal(f.center_lon, 30.12);
  const t = await login(env.base, 'teacher@rodiva.local');
  assert.equal((await t.patch(`/api/v1/admin/farms/${farm}`, { name: 'Чуже' })).status, 403);
  assert.equal((await a.patch('/api/v1/admin/farms/00000000-0000-4000-8000-000000000000', { name: 'Ніщо' })).status, 404);
});

test('CSP: плитки Google дозволені як зображення й запити, але не як скрипти', async () => {
  const r = await fetch(env.base + '/');
  const csp = r.headers.get('content-security-policy') ?? '';
  const dir = (name: string) => csp.split(';').map((x) => x.trim()).find((x) => x.startsWith(name + ' ')) ?? '';
  assert.ok(dir('img-src').includes('https://tile.googleapis.com'));
  assert.ok(dir('connect-src').includes('https://tile.googleapis.com'));
  assert.ok(!dir('script-src').includes('google'));
  assert.ok(!dir('script-src').includes("'unsafe-eval'"));
});
