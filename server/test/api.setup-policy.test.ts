// Зведений аудит №4: майстер першого налаштування перевіряє пароль адміністратора чинною політикою коледжу
// (мінімальна довжина з налаштувань, поширені паролі), а не лише типовим мінімумом.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, query, setup, type TestEnv } from './helpers.js';
import { setupToken } from '../src/modules/setup/setup.routes.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { clearPolicyCache, passwordPolicy } from '../src/modules/settings/policy.js';

let env: TestEnv;
before(async () => {
  env = await setup({ empty: true });
});
after(async () => env.close());

const body = (password: string) => ({
  token: setupToken(),
  org_name: 'Тестовий фаховий коледж',
  farm_name: 'Навчальне господарство',
  consent: true,
  admin: { display_name: 'Директорка Коледжу', email: 'director@college.example', password }
});

test('майстер: пароль адміністратора коротший за мінімум політики чи поширений — відхиляється', async () => {
  resetAllLimiters();
  await query(`INSERT INTO app_settings (key, value) VALUES ('security.password_min', '12'), ('security.block_common', 'true')
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  clearPolicyCache();
  assert.equal((await passwordPolicy()).min, 12);

  const c = new Client(env.base);
  const short = await c.post('/api/v1/setup', body('Короткий-1'));
  assert.equal(short.status, 422, short.text);
  assert.match(short.body.error.message, /12/);
  const common = await c.post('/api/v1/setup', body('aaaaaaaaaaaaaa'));
  assert.equal(common.status, 422, 'поширений пароль (заборону ввімкнено в політиці)');
  const ok = await c.post('/api/v1/setup', body('Довгий-власний-пароль'));
  assert.equal(ok.status, 201, ok.text);
});
