// Зведений аудит безпеки (листопад 2026): MFA для всіх ролей, одноразовість коду при паралельних запитах,
// приватні фото без HTTP-кешу, довіра до проксі, помилки синхронізації без технічних подробиць.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { Client, PASSWORD, login, query, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { base32Decode, hotp, totpStep } from '../../shared/src/totp.js';
import { uuid } from '../../shared/src/ids.js';
import { config } from '../src/config.js';
import { clientIp, forwardedHost, forwardedHttps, parseTrusted } from '../src/http/proxy.js';
import { syncError } from '../src/modules/sync/sync.routes.js';
import { HttpError } from '../src/http/core.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

async function enableMfa(email: string): Promise<{ secret: Uint8Array; step: number; recovery: string[] }> {
  const c = await login(env.base, email);
  const s = await c.post('/api/v1/me/mfa/setup', { password: PASSWORD });
  assert.equal(s.status, 200, s.text);
  const secret = base32Decode(s.body.secret);
  const step = totpStep(Date.now());
  const en = await c.post('/api/v1/me/mfa/enable', { code: hotp(secret, step) });
  assert.equal(en.status, 200, en.text);
  return { secret, step, recovery: en.body.recovery_codes };
}

test('№1 MFA: студент з увімкненим другим фактором до підтвердження коду не має доступу до приватних даних', async () => {
  resetAllLimiters();
  const { secret, step } = await enableMfa('student@rodiva.local');
  const c = await login(env.base, 'student@rodiva.local');
  const me = await c.get('/api/v1/me');
  assert.equal(me.status, 200, 'профіль — щоб показати екран коду');
  assert.equal(me.body.user.mfa_verified, false);
  for (const p of ['/api/v1/fields', '/api/v1/sync/pull']) {
    const r = p === '/api/v1/sync/pull' ? await c.post(p, {}) : await c.get(p);
    assert.equal(r.status, 403, `${p}: ${r.text}`);
    assert.equal(r.body.error.code, 'mfa_required');
  }
  const ok = await c.post('/api/v1/auth/mfa/verify', { code: hotp(secret, step + 1) });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await c.get('/api/v1/fields')).status, 200);
  await query("UPDATE users SET mfa_secret_enc = NULL, mfa_enabled_at = NULL, mfa_recovery = '[]', mfa_last_step = NULL WHERE email = 'student@rodiva.local'");
});

test('№2 MFA: один і той самий код у паралельних запитах підтверджує лише одну сесію', async () => {
  resetAllLimiters();
  const { secret, step, recovery } = await enableMfa('teacher@rodiva.local');
  const sessions = await Promise.all([0, 1, 2, 3, 4].map(() => login(env.base, 'teacher@rodiva.local')));
  const code = hotp(secret, step + 1);
  const results = await Promise.all(sessions.map((s) => s.post('/api/v1/auth/mfa/verify', { code })));
  assert.equal(results.filter((r) => r.status === 200).length, 1, results.map((r) => r.status).join(','));
  // код відновлення — так само один раз
  const more = await Promise.all([0, 1, 2, 3].map(() => login(env.base, 'teacher@rodiva.local')));
  const rr = await Promise.all(more.map((s) => s.post('/api/v1/auth/mfa/verify', { code: recovery[0] })));
  assert.equal(rr.filter((r) => r.status === 200).length, 1, rr.map((r) => r.status).join(','));
  const [row] = await query<{ id: string }>("SELECT id FROM users WHERE email = 'teacher@rodiva.local'");
  await query("UPDATE users SET mfa_secret_enc = NULL, mfa_enabled_at = NULL, mfa_recovery = '[]', mfa_last_step = NULL WHERE id = $1", [row.id]);
});

function tinyJpeg(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0x00, 0xff, 0xd9]);
}

test('№3 фото: відповідь не зберігається в HTTP-кеші браузера (no-store)', async () => {
  resetAllLimiters();
  const s = await login(env.base, 'student2@rodiva.local');
  const id = uuid();
  const up = await s.req('POST', `/api/v1/photos?id=${id}&field_id=${env.s.fieldIds.f3}`, undefined, { raw: tinyJpeg(), headers: { 'Content-Type': 'image/jpeg' } });
  if (up.status === 403 || up.status === 404) {
    // студент 2 не має доступу до f3 у демо — беремо поле, яке він бачить
    const fields = (await s.get('/api/v1/fields')).body.items;
    const up2 = await s.req('POST', `/api/v1/photos?id=${id}&field_id=${fields[0].id}`, undefined, { raw: tinyJpeg(), headers: { 'Content-Type': 'image/jpeg' } });
    assert.equal(up2.status, 201, up2.text);
  } else assert.equal(up.status, 201, up.text);
  const img = await fetch(`${env.base}/api/v1/photos/${id}`, { headers: { Cookie: s.cookie } });
  assert.equal(img.status, 200);
  const cc = img.headers.get('cache-control') ?? '';
  assert.match(cc, /no-store/);
  assert.doesNotMatch(cc, /max-age/);
});

test('№4 майстер налаштування: перший пароль адміністратора перевіряється тією самою політикою', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../../server/src/modules/setup/setup.routes.ts', import.meta.url), 'utf8');
  assert.match(src, /await newPasswordProblem\(b\.admin\.password\)/);
});

const fakeReq = (peer: string, headers: Record<string, string>): IncomingMessage => ({ socket: { remoteAddress: peer }, headers } as unknown as IncomingMessage);

test('№5 проксі: X-Forwarded-* приймаються лише від довіреного сусіда; адреса — крайня праворуч недовірена', () => {
  const prev = { trustProxy: config.trustProxy, trustedProxies: config.trustedProxies };
  try {
    config.trustProxy = false;
    assert.equal(clientIp(fakeReq('203.0.113.9', { 'x-forwarded-for': '1.2.3.4' })), '203.0.113.9', 'без TRUST_PROXY заголовок ігнорується');

    config.trustProxy = true;
    config.trustedProxies = 'private';
    // напряму з інтернету (не проксі) — підставлена адреса не діє
    assert.equal(clientIp(fakeReq('203.0.113.9', { 'x-forwarded-for': '1.2.3.4' })), '203.0.113.9');
    assert.equal(forwardedHttps(fakeReq('203.0.113.9', { 'x-forwarded-proto': 'https' })), false);
    assert.equal(forwardedHost(fakeReq('203.0.113.9', { 'x-forwarded-host': 'evil.example' })), undefined);
    // від проксі хостингу (приватна мережа): клієнт підставив «1.2.3.4», проксі дописав справжню адресу
    assert.equal(clientIp(fakeReq('10.0.0.5', { 'x-forwarded-for': '1.2.3.4, 198.51.100.20' })), '198.51.100.20');
    assert.equal(clientIp(fakeReq('::ffff:10.0.0.5', { 'x-forwarded-for': '198.51.100.20, 10.0.0.7' })), '198.51.100.20', 'ланцюжок довірених проксі пропускається');
    assert.equal(clientIp(fakeReq('10.0.0.5', { 'x-forwarded-for': 'not-an-ip' })), '10.0.0.5');
    assert.equal(forwardedHttps(fakeReq('10.0.0.5', { 'x-forwarded-proto': 'http, https' })), true);

    // явний перелік: лише 198.51.100.0/24
    config.trustedProxies = '198.51.100.0/24';
    assert.equal(clientIp(fakeReq('10.0.0.5', { 'x-forwarded-for': '1.2.3.4' })), '10.0.0.5');
    assert.equal(clientIp(fakeReq('198.51.100.1', { 'x-forwarded-for': '203.0.113.50' })), '203.0.113.50');
    assert.throws(() => parseTrusted('300.1.1.1'));
    assert.throws(() => parseTrusted('10.0.0.0/40'));
  } finally {
    Object.assign(config, prev);
  }
});

test('№5 проксі: обмеження частоти входу не обходиться підстановкою X-Forwarded-For', async () => {
  resetAllLimiters();
  const prev = config.trustProxy;
  config.trustProxy = true;
  try {
    // тестовий клієнт — з 127.0.0.1 (довірений), тож адреса — крайня праворуч; змінна ліва частина нічого не дає
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const r = await fetch(`${env.base}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA', 'X-Forwarded-For': `9.9.9.${i}, 198.51.100.77` },
        body: JSON.stringify({ email: `nobody${i}@rodiva.local`, password: 'не той' })
      });
      statuses.push(r.status);
    }
    assert.ok(statuses.includes(429), `ліміт за IP спрацював: ${statuses.join(',')}`);
  } finally {
    config.trustProxy = prev;
    resetAllLimiters();
  }
});

test('№6 синхронізація: неочікувана помилка — без технічних подробиць, з номером запиту', async () => {
  // помилка бази (не правило) і звичайний виняток коду — лише нейтральне повідомлення з номером запиту
  const pg = Object.assign(new Error('null value in column "field_id" of relation "observations" violates not-null constraint'), { code: '23502' });
  for (const e of [pg, new TypeError("Cannot read properties of undefined (reading 'id')"), new HttpError(500, 'внутрішнє')]) {
    const r = syncError(e, 'req-42');
    assert.equal(r.code, 'internal');
    assert.equal(r.message, 'Сервер не зміг прийняти запис. Номер для адміністратора: req-42');
  }
  // повідомлення для людини лишаються
  assert.deepEqual(syncError(new HttpError(422, 'Перевірте дані', 'validation'), 'x'), { code: 'validation', message: 'Перевірте дані' });
  assert.deepEqual(syncError(Object.assign(new Error('Факт операції не можна змінювати'), { code: 'P0001' }), 'x'), { code: 'rule', message: 'Факт операції не можна змінювати' });

  // через API: перевірка вводу відповідає людською мовою
  resetAllLimiters();
  const s = await login(env.base, 'agronomist@rodiva.local');
  const r = await s.post('/api/v1/sync/push', {
    device: 'test',
    events: [{ client_event_id: uuid(), entity: 'observation.create', payload: { field_id: env.s.fieldIds.f3, category: 'other', description: 'текст\u0000з NUL', observed_at: new Date().toISOString() } }]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.results[0].status, 'rejected');
  assert.doesNotMatch(r.body.results[0].error.message, /invalid byte|UTF8|relation|column/i);
});
