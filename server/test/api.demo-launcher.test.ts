// Демо-дані в робочому режимі (лаунчер з RODIVA_DEMO=1, хостинг з AUTO_SEED): одне правило в seed() —
// демо-адміністратор отримує унікальний пароль (опублікований Pole-2026-ADMIN не діє) і задає власний при першому вході.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_PASSWORD, Client, PASSWORD, query, setup, type TestEnv } from './helpers.js';
import { seed } from '../src/db/seed.js';
import { config } from '../src/config.js';

let env: TestEnv;
before(async () => {
  env = await setup({ empty: true });
});
after(async () => env.close());

test('seed() у робочому режимі: унікальний пароль адміністратора, опублікований не пускає; навчальні демо-акаунти працюють', async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let r;
  try {
    r = await seed({ quiet: true });
  } finally {
    process.env.NODE_ENV = prev;
  }
  assert.notEqual(r.adminPassword, ADMIN_PASSWORD);
  assert.match(r.adminPassword, /^Demo-[A-Za-z0-9_-]{16}$/);
  const [a] = await query<{ password_must_change: boolean; password_is_default: boolean }>("SELECT password_must_change, password_is_default FROM users WHERE email = 'admin@rodiva.local'");
  assert.equal(Boolean(a.password_must_change), true);
  assert.equal(Boolean(a.password_is_default), false);

  const env0 = config.env;
  (config as { env: string }).env = 'production';
  try {
    const pub = await new Client(env.base).post('/api/v1/auth/login', { email: 'admin@rodiva.local', password: ADMIN_PASSWORD });
    assert.equal(pub.status, 401, 'опублікований пароль адміністратора більше не підходить');
    const c = new Client(env.base);
    const li = await c.post('/api/v1/auth/login', { email: 'admin@rodiva.local', password: r.adminPassword });
    assert.equal(li.status, 200, li.text);
    assert.equal((await c.get('/api/v1/admin/users')).body.error.code, 'password_change_required');
    // навчальні демо-акаунти (паролі відомі навмисно) — входять
    assert.equal((await new Client(env.base).post('/api/v1/auth/login', { email: 'student@rodiva.local', password: PASSWORD })).status, 200);
    // навіть якщо адміністраторові повернули опублікований пароль — у production вхід ним відхиляється
    const { hashPassword } = await import('../src/modules/identity/passwords.js');
    await query("UPDATE users SET password_hash = $1 WHERE email = 'admin@rodiva.local'", [await hashPassword(ADMIN_PASSWORD)]);
    const again = await new Client(env.base).post('/api/v1/auth/login', { email: 'admin@rodiva.local', password: ADMIN_PASSWORD });
    assert.equal(again.status, 403);
    assert.equal(again.body.error.code, 'published_password');
  } finally {
    (config as { env: string }).env = env0;
  }
});
