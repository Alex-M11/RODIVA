// Перше налаштування — одноразове для звичайного майстра й демо: одночасні запити не наповнюють базу двічі й не
// змінюють уже виданий тимчасовий пароль адміністратора.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, query, setup, type TestEnv } from './helpers.js';
import { setupToken } from '../src/modules/setup/setup.routes.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';

let env: TestEnv;
before(async () => {
  env = await setup({ empty: true });
});
after(async () => env.close());

test('одночасні «Відкрити з демо-даними» й звичайне налаштування: успішне лише одне, тимчасовий пароль чинний', async () => {
  resetAllLimiters();
  const clients = [0, 1, 2, 3].map(() => new Client(env.base));
  const rs = await Promise.all([
    ...clients.slice(0, 3).map((c) => c.post('/api/v1/setup/demo', { token: setupToken() })),
    clients[3].post('/api/v1/setup', { token: setupToken(), org_name: 'Коледж', farm_name: 'Господарство', consent: true })
  ]);
  const ok = rs.filter((r) => r.status === 200 || r.status === 201);
  assert.equal(ok.length, 1, rs.map((r) => `${r.status}`).join(','));
  for (const r of rs) if (!ok.includes(r)) assert.equal(r.status, 409, r.text);
  const admins = await query<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE role = 'admin'");
  assert.equal(admins[0].n, 1);
  const farms = await query<{ n: number }>('SELECT count(*)::int AS n FROM farms');
  assert.equal(farms[0].n, 1, 'демо-дані не задубльовано');
  const winner = ok[0];
  if (winner.body.admin_password) {
    // виданий тимчасовий пароль справді чинний (його не перезаписав інший запит)
    const li = await new Client(env.base).post('/api/v1/auth/login', { email: 'admin@rodiva.local', password: winner.body.admin_password });
    assert.equal(li.status, 200, li.text);
  }
});
