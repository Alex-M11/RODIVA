// Демо-дані на сервері (кнопка «Відкрити з демо-даними»): у адміністратора унікальний тимчасовий пароль, який
// отримує лише той, хто ввів код налаштування (разом із сесією), і одразу задає власний.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_PASSWORD, Client, setup, type TestEnv } from './helpers.js';
import { setupToken } from '../src/modules/setup/setup.routes.js';

let env: TestEnv;
before(async () => {
  env = await setup({ empty: true });
});
after(async () => env.close());

test('демо на сервері: тимчасовий пароль і сесія — лише майстру; опублікований пароль не підходить', async () => {
  const c = new Client(env.base);
  const d = await c.post('/api/v1/setup/demo', { token: setupToken() });
  assert.equal(d.status, 200, d.text);
  assert.ok(d.body.admin_password && d.body.admin_password !== ADMIN_PASSWORD);
  assert.equal(d.body.profile.user.must_change_password, true);
  const temp = d.body.admin_password as string;

  // хтось інший у мережі з опублікованим паролем — не входить
  const other = await new Client(env.base).post('/api/v1/auth/login', { email: 'admin@rodiva.local', password: ADMIN_PASSWORD });
  assert.equal(other.status, 401);

  // майстер: до зміни пароля — лише сторінка зміни
  const blocked = await c.get('/api/v1/admin/users');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'password_change_required');
  assert.equal((await c.post('/api/v1/me/password', { current_password: temp, new_password: temp })).status, 422, 'той самий пароль не приймається');
  assert.equal((await c.post('/api/v1/me/password', { current_password: temp, new_password: ADMIN_PASSWORD })).status, 422, 'опублікований не приймається');
  assert.equal((await c.post('/api/v1/me/password', { current_password: temp, new_password: 'Власний-пароль-коледжу' })).status, 200);
  assert.equal((await c.get('/api/v1/admin/users')).status, 200);
});
