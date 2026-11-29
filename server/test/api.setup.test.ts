// Робоча установка без демо-даних: перше налаштування з кодом, далі звичайний шлях коледжу —
// адміністратор запрошує викладача, викладач створює групу й поле, студент надсилає запит на доступ з кодом групи,
// адміністратор призначає йому роль і групу.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, query, rect, setup, type TestEnv } from './helpers.js';
import { setupToken, currentSeasonYear } from '../src/modules/setup/setup.routes.js';

let env: TestEnv;
before(async () => {
  env = await setup({ empty: true });
});
after(async () => {
  await env.close();
});

const ADMIN_PW = 'Кукурудза-ФАО-350!';
const body = (over: Record<string, unknown> = {}) => ({
  token: setupToken(),
  org_name: 'ВСП «Тестовий фаховий коледж»',
  farm_name: 'Навчальне господарство коледжу',
  region: 'Київська обл.',
  timezone: 'Europe/Kyiv',
  center_lat: 49.81,
  center_lon: 30.12,
  admin: { display_name: 'Олександр Адміністратор', email: 'admin@college.example.org', password: ADMIN_PW },
  consent: true,
  ...over
});

test('порожня установка: потрібне налаштування, реєстрація й вхід недоступні, демо-підказки немає', async () => {
  const c = new Client(env.base);
  const st = await c.get('/api/v1/setup/status');
  assert.equal(st.status, 200);
  assert.equal(st.body.needed, true);
  assert.equal(st.body.token_required, true);
  assert.equal(st.body.demo_hint, false);
  assert.equal(st.body.org_name, null);
  const reg = await c.post('/api/v1/auth/register', { email: 's@x.org', password: 'Довгий-пароль-123', display_name: 'Студент', consent: true });
  assert.equal(reg.status, 409);
  assert.match(reg.body.error.message, /не налаштовано/);
});

test('перше налаштування: без коду чи з чужим кодом — ні; слабкий пароль — ні; з кодом — адміністратор, господарство, сезони, довідники', async () => {
  const c = new Client(env.base);
  assert.equal((await c.post('/api/v1/setup', body({ token: undefined }))).status, 403);
  assert.equal((await c.post('/api/v1/setup', body({ token: 'AAAA-BBBB' }))).status, 403);
  const weak = await c.post('/api/v1/setup', body({ admin: { display_name: 'Адмін', email: 'a@college.example.org', password: 'abc' } }));
  assert.equal(weak.status, 422);
  assert.equal((await c.post('/api/v1/setup', body({ center_lon: null }))).status, 422);
  // код нечутливий до регістру й дефіса
  const ok = await c.post('/api/v1/setup', body({ token: setupToken().toLowerCase().replace('-', '') }));
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.user.role, 'admin');
  assert.equal(ok.body.farms.length, 1);
  const farm = (await query('SELECT * FROM farms'))[0];
  assert.equal(farm.name, 'Навчальне господарство коледжу');
  assert.equal(farm.center_lat, 49.81);
  assert.equal(farm.type, 'educational');
  const seasons = await query('SELECT year FROM seasons WHERE farm_id = $1 ORDER BY year', [farm.id]);
  assert.deepEqual(seasons.map((s) => s.year), [currentSeasonYear(), currentSeasonYear() + 1]);
  // довідники — так, демо — ні
  assert.ok((await query('SELECT count(*)::int AS n FROM crops'))[0].n >= 8);
  assert.ok((await query('SELECT count(*)::int AS n FROM guide_entries'))[0].n >= 10);
  assert.equal((await query("SELECT count(*)::int AS n FROM varieties WHERE name LIKE '%Демо%'"))[0].n, 0);
  assert.equal((await query("SELECT count(*)::int AS n FROM users WHERE email LIKE '%@rodiva.local'"))[0].n, 0);
  assert.equal((await query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'setup.complete'"))[0].n, 1);
  const st = (await c.get('/api/v1/setup/status')).body;
  assert.equal(st.needed, false);
  assert.equal(st.org_name, 'ВСП «Тестовий фаховий коледж»');
  // повторно — ні налаштування, ні демо
  assert.equal((await new Client(env.base).post('/api/v1/setup', body({ admin: { display_name: 'Хтось', email: 'x@y.org', password: ADMIN_PW } }))).status, 409);
  assert.equal((await new Client(env.base).post('/api/v1/setup/demo', { token: setupToken() })).status, 409);
});

test('звичайний шлях коледжу: викладач за запрошенням → група з кодом → поле → запит студента → адмін призначає роль і групу', async () => {
  const admin = new Client(env.base);
  assert.equal((await admin.post('/api/v1/auth/login', { email: 'admin@college.example.org', password: ADMIN_PW })).status, 200);
  const inv = await admin.post('/api/v1/admin/users', { email: 'teacher@college.example.org', display_name: 'Ірина Викладачка', role: 'teacher' });
  assert.equal(inv.status, 201, inv.text);
  const token = new URL(inv.body.setup_link).searchParams.get('token')!;
  const teacher = new Client(env.base);
  assert.equal((await teacher.post('/api/v1/auth/reset/confirm', { token, password: 'Озима-пшениця-2027' })).status, 200);
  assert.equal((await teacher.post('/api/v1/auth/login', { email: 'teacher@college.example.org', password: 'Озима-пшениця-2027' })).status, 200);
  const me = (await teacher.get('/api/v1/me')).body;
  assert.equal(me.farms.length, 1, 'викладач одразу має доступ до господарства');
  const farmId = me.farms[0].id;
  const g = await teacher.post('/api/v1/groups', { name: 'АГ-31', farm_id: farmId });
  assert.equal(g.status, 201, g.text);
  const f = await teacher.post('/api/v1/fields', { name: 'Поле №1 біля ферми', farm_id: farmId, boundary: rect(30.12, 49.81, 400, 300), geometry_source: 'drawn' });
  assert.equal(f.status, 201, f.text);
  const student = new Client(env.base);
  const reg = await student.post('/api/v1/auth/register', { email: 'student@college.example.org', password: 'Соняшник-гібрид-7', display_name: 'Марія Студентка', consent: true, join_code: g.body.join_code });
  assert.equal(reg.status, 201, reg.text);
  assert.equal(reg.body.status, 'pending');
  const pending = await student.post('/api/v1/auth/login', { email: 'student@college.example.org', password: 'Соняшник-гібрид-7' });
  assert.equal(pending.status, 403);
  assert.equal(pending.body.error.code, 'access_pending');
  const reqs = (await admin.get('/api/v1/admin/access-requests')).body.items;
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].group_name, 'АГ-31', 'адміністратор бачить групу за кодом із запиту');
  const ok = await admin.post(`/api/v1/admin/access-requests/${reqs[0].id}/approve`, { role: 'student', group_id: reqs[0].group_id });
  assert.equal(ok.status, 200, ok.text);
  const li = await student.post('/api/v1/auth/login', { email: 'student@college.example.org', password: 'Соняшник-гібрид-7' });
  assert.equal(li.status, 200, li.text);
  assert.equal(li.body.user.role, 'student');
  assert.equal(li.body.groups.length, 1);
  assert.equal((await student.get(`/api/v1/fields/${f.body.field.id}`)).status, 404, 'непризначене поле недоступне');
  const sid = li.body.user.id;
  assert.equal((await teacher.post(`/api/v1/fields/${f.body.field.id}/assignments`, { user_id: sid })).status, 201);
  assert.equal((await student.get(`/api/v1/fields/${f.body.field.id}`)).status, 200);
  // «Перші кроки» студента рахують його власні записи
  assert.deepEqual((await student.get('/api/v1/me/learning')).body.records, { observations: 0, facts: 0 });
  const obs = await student.post('/api/v1/observations', { field_id: f.body.field.id, category: 'weed', description: 'Осот біля дороги', observed_at: new Date().toISOString() });
  assert.equal(obs.status, 201, obs.text);
  assert.equal((await student.get('/api/v1/me/learning')).body.records.observations, 1);
  // панель групи для викладача: один студент, спостереження чекає перевірки
  const d = await teacher.get(`/api/v1/groups/${g.body.id}/dashboard`);
  assert.equal(d.body.kpi.students, 1);
  assert.equal(d.body.kpi.observations_pending, 1);
});
