// Ліміти, коли за однією IP-адресою весь коледж: група реєструється й входить, а перебір паролів зупиняється.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, PASSWORD, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  await env.close();
});

const request = (email: string) => ({ email, password: 'Gr0up-pass-1', display_name: 'Студент Групи', consent: true });

test('група з 30 студентів з однієї адреси надсилає запити на доступ', async () => {
  resetAllLimiters();
  const anon = new Client(env.base);
  for (let i = 0; i < 30; i++) {
    const r = await anon.post('/api/v1/auth/register', request(`group${i}@college.example`));
    assert.equal(r.status, 201, `${i}: ${r.text}`);
  }
});

test('запити з тим самим email обмежені: 5 на годину', async () => {
  resetAllLimiters();
  const anon = new Client(env.base);
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) statuses.push((await anon.post('/api/v1/auth/register', request('again@college.example'))).status);
  assert.deepEqual(statuses, [201, 409, 409, 409, 409, 429]);
});

test('успішні входи з однієї адреси не вичерпують ліміт невдалих', async () => {
  resetAllLimiters();
  for (let i = 0; i < 40; i++) {
    const r = await new Client(env.base).post('/api/v1/auth/login', { email: 'student@rodiva.local', password: PASSWORD });
    assert.equal(r.status, 200, `${i}: ${r.text}`);
  }
});

test('30 невдалих входів по різних акаунтах зупиняють перебір з адреси', async () => {
  resetAllLimiters();
  const anon = new Client(env.base);
  for (let i = 0; i < 30; i++) {
    const r = await anon.post('/api/v1/auth/login', { email: `nobody${i}@college.example`, password: 'wrong-password' });
    assert.equal(r.status, 401, `${i}: ${r.text}`);
  }
  const r = await anon.post('/api/v1/auth/login', { email: 'nobody-last@college.example', password: 'wrong-password' });
  assert.equal(r.status, 429);
  assert.ok(r.headers.get('retry-after'));
  resetAllLimiters();
});
