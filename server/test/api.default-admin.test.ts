// Нова установка без власного адміністратора: майстер налаштування створює головного адміністратора
// admin@rodiva.local з паролем Pole-2026-ADMIN; RODIVA позначає пароль як стандартний, доки його не змінять.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_PASSWORD, Client, query, setup, type TestEnv } from './helpers.js';
import { setupToken } from '../src/modules/setup/setup.routes.js';
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD } from '../../shared/src/domain.js';

let env: TestEnv;
before(async () => {
  env = await setup({ empty: true });
});
after(async () => {
  await env.close();
});

let setupSession: Client;

test('перше налаштування без даних адміністратора → головний адміністратор admin@rodiva.local / Pole-2026-ADMIN', async () => {
  assert.equal(DEFAULT_ADMIN_EMAIL, 'admin@rodiva.local');
  assert.equal(DEFAULT_ADMIN_PASSWORD, ADMIN_PASSWORD);
  const c = new Client(env.base);
  const r = await c.post('/api/v1/setup', { token: setupToken(), org_name: 'Тестовий фаховий коледж', farm_name: 'Навчальне господарство', consent: true });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.user.email, 'admin@rodiva.local');
  assert.equal(r.body.user.role, 'admin');
  assert.equal(r.body.user.password_default, true);
  setupSession = c;
  // зі стандартним паролем працює лише вікно, де пройшли налаштування; новий вхід з мережі — відмова
  const li = await new Client(env.base).post('/api/v1/auth/login', { email: 'admin@rodiva.local', password: 'Pole-2026-ADMIN' });
  assert.equal(li.status, 403, li.text);
  assert.equal(li.body.error.code, 'published_password');
  assert.match(li.body.error.message, /reset-password/);
  const [a] = await query("SELECT after_json FROM audit_logs WHERE action = 'setup.complete'");
  assert.equal(a.after_json.default_admin, true);
});

test('стандартний пароль треба змінити одразу: до того доступні лише профіль, зміна пароля й email', async () => {
  const c = setupSession;
  assert.equal((await c.get('/api/v1/me')).body.user.must_change_password, true);
  assert.equal((await c.get('/api/v1/me')).status, 200);
  for (const path of ['/api/v1/fields', '/api/v1/admin/users', '/api/v1/admin/stats']) {
    const r = await c.get(path);
    assert.equal(r.status, 403, path);
    assert.equal(r.body.error.code, 'password_change_required', path);
  }
  const ch = await c.post('/api/v1/me/password', { current_password: 'Pole-2026-ADMIN', new_password: 'Свій-пароль-1' });
  assert.equal(ch.status, 200, ch.text);
  const me = (await c.get('/api/v1/me')).body.user;
  assert.equal(me.must_change_password, false);
  assert.equal(me.password_default, false);
  assert.equal((await c.get('/api/v1/admin/users')).status, 200, 'після зміни — усе доступно');
});

test('після налаштування нові люди надсилають запит, а не створюють акаунт самі', async () => {
  const c = new Client(env.base);
  const r = await c.post('/api/v1/auth/register', { email: 'teacher@college.example.org', password: 'Озима-пшениця-2027', display_name: 'Ірина Викладачка', consent: true });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.status, 'pending');
  assert.equal((await query('SELECT count(*)::int AS n FROM users'))[0].n, 1, 'лише головний адміністратор');
});
