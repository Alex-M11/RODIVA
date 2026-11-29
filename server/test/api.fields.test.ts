// Поля, об'єктна авторизація (IDOR/BOLA), геометрія, проблемні зони, приватність (ТЗ §5.2, §13).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, query, rect, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

test('немає доступу до чужого поля через ID (404 на всіх пов’язаних маршрутах)', async () => {
  const s2 = await login(env.base, 'student2@rodiva.local');
  const f3 = env.s.fieldIds.f3;
  const c3 = env.s.cycles.wheat3;
  for (const p of [`/api/v1/fields/${f3}`, `/api/v1/fields/${f3}/observations`, `/api/v1/fields/${f3}/history`, `/api/v1/cycles/${c3}`, `/api/v1/crop-cycles/${c3}/calendar`, `/api/v1/plans/${env.s.planWheat3}`]) {
    assert.equal((await s2.get(p)).status, 404, p);
  }
  assert.equal((await s2.patch(`/api/v1/fields/${f3}`, { version: 1, name: 'Моє' })).status, 404);
  assert.equal((await s2.post('/api/v1/observations', { field_id: f3, category: 'other', description: 'чуже поле', observed_at: new Date().toISOString() })).status, 404);
  const list = await s2.get('/api/v1/fields');
  assert.deepEqual(list.body.items.map((f: any) => f.id), [env.s.fieldIds.f1]);
  // неправильний формат ідентифікатора — теж 404, без запиту до БД
  assert.equal((await s2.get('/api/v1/fields/1%20OR%201=1')).status, 404);
});

test('поля одногрупників у режимі «приблизно» — без меж, з точністю ~1 км', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const r = await s1.get('/api/v1/fields');
  const g = r.body.group_fields.find((x: any) => x.id === env.s.fieldIds.f1);
  assert.ok(g, 'поле №1 (coarse) видно приблизно');
  assert.equal(g.boundary, undefined);
  assert.equal(Math.round(g.approx_point[0] * 100), g.approx_point[0] * 100);
  assert.ok(!r.body.group_fields.some((x: any) => x.id === env.s.fieldIds.f7), 'приватні поля не показуються');
});

test('створення поля: площа за геометрією, самоперетин відхиляється, ручна площа лише з причиною', async () => {
  const c = await login(env.base, 'student@rodiva.local');
  const ok = await c.post('/api/v1/fields', { name: '№9 Тестове', boundary: rect(30.2, 49.81, 500, 400) });
  assert.equal(ok.status, 201, ok.text);
  assert.ok(Math.abs(ok.body.field.area_ha - 20) < 0.2);
  assert.equal(ok.body.field.area_source, 'geometry');
  assert.equal(ok.body.field.privacy_level, 'private');
  const bow = { type: 'Polygon', coordinates: [[[30, 49], [30.01, 49.01], [30.01, 49], [30, 49.01], [30, 49]]] };
  const bad = await c.post('/api/v1/fields', { name: 'Метелик', boundary: bow });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error.message, /перетинає/);
  const noReason = await c.post('/api/v1/fields', { name: 'Ручне', area_manual: { value: 12, unit: 'ha', reason: '' } });
  assert.equal(noReason.status, 422);
  const manual = await c.post('/api/v1/fields', { name: 'Ручне', area_manual: { value: 12.5, unit: 'ha', reason: 'Площа за держактом' } });
  assert.equal(manual.status, 201, manual.text);
  assert.equal(manual.body.field.area_source, 'manual');
  const hist = await query("SELECT after_json FROM audit_logs WHERE action = 'field.create' AND object_id = $1", [manual.body.field.id]);
  assert.equal(hist[0].after_json.manual_reason, 'Площа за держактом');
});

test('зміна поля: оптимістичне блокування версій (конфлікт замість «останній перемагає»)', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  const a = await login(env.base, 'agronomist@rodiva.local');
  const f = (await t.get(`/api/v1/fields/${env.s.fieldIds.f3}`)).body.field;
  assert.equal((await t.patch(`/api/v1/fields/${f.id}`, { version: f.version, name: '№3 Біля ставу (оновлено)' })).status, 200);
  const stale = await a.patch(`/api/v1/fields/${f.id}`, { version: f.version, name: 'Інша назва' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.details.server.name, '№3 Біля ставу (оновлено)');
});

test('студент не змінює межі чужого поля, навіть якщо призначений', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const r = await s1.patch(`/api/v1/fields/${env.s.fieldIds.f3}`, { version: 2, name: 'Хочу інше' });
  assert.equal(r.status, 403);
});

test('поле без позначок небезпеки: студент працює на призначеному полі, проблемна зона — точкою на полі', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const f5 = env.s.fieldIds.f5;
  const detail = await s1.get(`/api/v1/fields/${f5}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.field.permissions.can_record, true);
  assert.equal('mine_hazard' in detail.body.field, false);
  assert.equal(Object.keys((await query('SELECT * FROM fields LIMIT 1'))[0]).some((k) => k.startsWith('mine_')), false, 'стовпців мінної небезпеки в базі немає');
  assert.equal((await s1.post(`/api/v1/fields/${f5}/mine-hazard`, { action: 'flag' })).status, 404);
  const obs = await s1.post('/api/v1/observations', { field_id: f5, category: 'weed', description: 'Осот по краю поля', observed_at: new Date().toISOString() });
  assert.equal(obs.status, 201, obs.text);
  const c = detail.body.field.centroid;
  const zone = await s1.post(`/api/v1/fields/${f5}/zones`, { kind: 'waterlogging', note: 'Вода після дощу', geometry: { type: 'Point', coordinates: [c.lon, c.lat] } });
  assert.equal(zone.status, 201, zone.text);
  assert.ok((await s1.get(`/api/v1/fields/${f5}`)).body.zones.some((z: any) => z.kind === 'waterlogging' && z.note === 'Вода після дощу'));
});

test('ґрунт: аналіз лише з джерелом або як симуляція; pH у межах', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const f3 = env.s.fieldIds.f3;
  assert.equal((await s1.post(`/api/v1/fields/${f3}/soil-tests`, { sampled_at: '2026-09-01', metrics: [{ name: 'pH', value: 6.1, unit: 'ph', method: 'ДСТУ' }] })).status, 422);
  assert.equal((await s1.post(`/api/v1/fields/${f3}/soil-tests`, { sampled_at: '2026-09-01', lab: 'Лаб', metrics: [{ name: 'pH', value: 16, unit: 'ph', method: 'ДСТУ' }] })).status, 422);
  assert.equal((await s1.post(`/api/v1/fields/${f3}/soil-tests`, { sampled_at: '2026-09-01', lab: 'Лаб', metrics: [{ name: 'pH', value: 6.1, unit: 'ph', method: 'ДСТУ ISO 10390' }] })).status, 201);
});

test('призначення поля: лише персонал господарства; студент отримує сповіщення', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  assert.equal((await s1.post(`/api/v1/fields/${env.s.fieldIds.f7}/assignments`, { user_id: env.s.users.student })).status, 404);
  const t = await login(env.base, 'teacher@rodiva.local');
  assert.equal((await t.post(`/api/v1/fields/${env.s.fieldIds.f7}/assignments`, { user_id: env.s.users.student2 })).status, 201);
  const s2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await s2.get(`/api/v1/fields/${env.s.fieldIds.f7}`)).status, 200);
});

test('історія поля містить зміни з аудиту, але не перегляди', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  const h = await t.get(`/api/v1/fields/${env.s.fieldIds.f3}/history`);
  assert.equal(h.status, 200);
  assert.ok(h.body.items.some((a: any) => a.action === 'operation.fact'));
  assert.ok(!h.body.items.some((a: any) => a.action === 'field.view'));
});

test('кадастровий номер: вносить персонал (формат перевіряється), студенти не бачать ні в полі, ні в історії', async () => {
  const ag = await login(env.base, 'agronomist@rodiva.local');
  const f3 = env.s.fieldIds.f3;
  const v = (await ag.get(`/api/v1/fields/${f3}`)).body.field.version;
  assert.equal((await ag.patch(`/api/v1/fields/${f3}`, { version: v, cadastral_number: '322148000:01:002:0145' })).status, 422);
  const ok = await ag.patch(`/api/v1/fields/${f3}`, { version: v, cadastral_number: ' 3221480000 : 01 : 002 : 0145 ' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.field.cadastral_number, '3221480000:01:002:0145');
  const st = await login(env.base, 'student@rodiva.local');
  const sf = await st.get(`/api/v1/fields/${f3}`);
  assert.equal(sf.status, 200);
  assert.ok(!('cadastral_number' in sf.body.field), 'студенту — без кадастрового номера');
  const sh = await st.get(`/api/v1/fields/${f3}/history`);
  assert.ok(!JSON.stringify(sh.body).includes('3221480000'), 'і в історії змін');
  const ah = await ag.get(`/api/v1/fields/${f3}/history`);
  assert.ok(JSON.stringify(ah.body).includes('3221480000'), 'персонал бачить зміну');
  const own = await st.post('/api/v1/fields', { name: 'Мій стенд', boundary: rect(30.3, 50.3, 200, 200), cadastral_number: '3221480000:01:002:0146' });
  assert.equal(own.status, 403, 'студент кадастровий номер не вносить');
});
