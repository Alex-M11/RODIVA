// Двофакторний вхід TOTP (ТЗ §15.2): підключення з паролем, QR/ключ, коди відновлення, підтвердження входу,
// захист від повторного коду, вимкнення, скидання адміністратором, шифрування секрету в базі.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_PASSWORD, login, query, setup, PASSWORD, type TestEnv } from './helpers.js';
import { base32Decode, hotp, totp, totpStep, verifyTotp, base32Encode, otpauthUri } from '../../shared/src/totp.js';
import { config } from '../src/config.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  config.mfaRequired = false;
  await env.close();
});

test('TOTP: вектори RFC 6238 (SHA-1), base32, otpauth', () => {
  const secret = new TextEncoder().encode('12345678901234567890');
  // RFC 6238, додаток B: 8-значні коди; 6-значні — останні 6 цифр
  for (const [t, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037']] as const) {
    assert.equal(totp(secret, t * 1000), code, String(t));
  }
  assert.equal(hotp(secret, 0), '755224'); // RFC 4226
  assert.equal(base32Encode(Uint8Array.from([0x66, 0x6f, 0x6f, 0x62, 0x61, 0x72])), 'MZXW6YTBOI');
  assert.deepEqual(Array.from(base32Decode('MZXW 6YTB OI')), [0x66, 0x6f, 0x6f, 0x62, 0x61, 0x72]);
  const now = 1_700_000_000_000;
  const c = totp(secret, now);
  assert.equal(verifyTotp(secret, c, now + 30_000), totpStep(now)); // допуск ±1 крок
  assert.equal(verifyTotp(secret, c, now + 90_000), null);
  assert.equal(verifyTotp(secret, c, now, { lastStep: totpStep(now) }), null); // повтор заборонено
  assert.match(otpauthUri('ABC', 'a@b.c', 'RODIVA'), /^otpauth:\/\/totp\/RODIVA%3Aa%40b\.c\?secret=ABC&issuer=RODIVA/);
});

test('підключення, вхід з кодом, коди відновлення, захист від повтору, вимкнення', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  let st = await a.get('/api/v1/me/mfa');
  assert.equal(st.status, 200);
  assert.equal(st.body.enabled, false);
  assert.equal(st.body.recommended, true);

  assert.equal((await a.post('/api/v1/me/mfa/setup', { password: 'wrong-password' })).status, 403);
  const s = await a.post('/api/v1/me/mfa/setup', { password: ADMIN_PASSWORD });
  assert.equal(s.status, 200, s.text);
  assert.match(s.body.otpauth_uri, /^otpauth:\/\/totp\/RODIVA/);
  const secret = base32Decode(s.body.secret);
  assert.equal(secret.length, 20);

  assert.equal((await a.post('/api/v1/me/mfa/enable', { code: '000000' })).status, 422);
  const enStep = totpStep(Date.now());
  const en = await a.post('/api/v1/me/mfa/enable', { code: hotp(secret, enStep) });
  assert.equal(en.status, 200, en.text);
  assert.equal(en.body.recovery_codes.length, 10);
  assert.match(en.body.recovery_codes[0], /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  // секрет у базі зашифровано
  const row = (await query('SELECT mfa_secret_enc, mfa_recovery FROM users WHERE email = $1', ['admin@rodiva.local']))[0];
  assert.match(row.mfa_secret_enc, /^v1:/);
  assert.ok(!row.mfa_secret_enc.includes(s.body.secret.replace(/\s/g, '')));
  assert.ok(!JSON.stringify(row.mfa_recovery).includes(en.body.recovery_codes[0]));
  // поточна сесія вже підтверджена
  assert.equal((await a.get('/api/v1/admin/users')).status, 200);

  // новий вхід: без коду — лише профіль і вихід
  const b = await login(env.base, 'admin@rodiva.local');
  const me = await b.get('/api/v1/me');
  assert.equal(me.body.user.mfa_enabled, true);
  assert.equal(me.body.user.mfa_verified, false);
  const blocked = await b.get('/api/v1/admin/users');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'mfa_required');
  // той самий код повторно (той самий крок) — відхилено
  const same = await b.post('/api/v1/auth/mfa/verify', { code: hotp(secret, enStep) });
  assert.equal(same.status, 422);
  // код відновлення — одноразовий
  const rc = en.body.recovery_codes[3].toLowerCase().replace('-', ' ');
  const ok = await b.post('/api/v1/auth/mfa/verify', { code: rc });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.recovery_left, 9);
  assert.equal(ok.body.user.mfa_verified, true);
  assert.equal((await b.get('/api/v1/admin/users')).status, 200);
  const c = await login(env.base, 'admin@rodiva.local');
  assert.equal((await c.post('/api/v1/auth/mfa/verify', { code: en.body.recovery_codes[3] })).status, 422);
  // наступний крок TOTP (годинник телефона трохи попереду) — приймається
  assert.equal((await c.post('/api/v1/auth/mfa/verify', { code: hotp(secret, totpStep(Date.now()) + 1) })).status, 200);
  const log = await query(`SELECT action FROM audit_logs WHERE action LIKE 'mfa.%'`);
  assert.ok(log.some((x) => x.action === 'mfa.enabled') && log.some((x) => x.action === 'mfa.verify_failed'));

  // вимкнення: потрібні пароль і код
  assert.equal((await c.post('/api/v1/me/mfa/disable', { password: ADMIN_PASSWORD, code: '123456' })).status, 422);
  const off = await c.post('/api/v1/me/mfa/disable', { password: ADMIN_PASSWORD, code: en.body.recovery_codes[5] });
  assert.equal(off.status, 200, off.text);
  st = await c.get('/api/v1/me/mfa');
  assert.equal(st.body.enabled, false);
});

test('обов’язковий двофакторний вхід для адміністратора; скидання адміністратором', async () => {
  config.mfaRequired = true;
  const a = await login(env.base, 'admin@rodiva.local');
  const r = await a.get('/api/v1/admin/users');
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'mfa_setup_required');
  const me = await a.get('/api/v1/me');
  assert.equal(me.body.user.mfa_required, true);
  const s = await a.post('/api/v1/me/mfa/setup', { password: ADMIN_PASSWORD });
  const secret = base32Decode(s.body.secret);
  assert.equal((await a.post('/api/v1/me/mfa/enable', { code: totp(secret, Date.now()) })).status, 200);
  assert.equal((await a.get('/api/v1/admin/users')).status, 200);
  // вимкнути не можна, поки обов’язково
  assert.equal((await a.post('/api/v1/me/mfa/disable', { password: ADMIN_PASSWORD, code: totp(secret, Date.now() + 30_000) })).status, 403);
  config.mfaRequired = false;

  // агроном вмикає MFA; адміністратор скидає (наприклад, загублений телефон)
  const g = await login(env.base, 'agronomist@rodiva.local');
  const gs = await g.post('/api/v1/me/mfa/setup', { password: PASSWORD });
  assert.equal((await g.post('/api/v1/me/mfa/enable', { code: totp(base32Decode(gs.body.secret), Date.now()) })).status, 200);
  const users = (await a.get('/api/v1/admin/users')).body.items;
  const agro = users.find((u: any) => u.email === 'agronomist@rodiva.local');
  assert.equal(agro.mfa_enabled, true);
  assert.equal((await a.post(`/api/v1/admin/users/${agro.id}/mfa-reset`)).status, 200);
  const g2 = await login(env.base, 'agronomist@rodiva.local');
  assert.equal((await g2.get('/api/v1/me')).body.user.mfa_enabled, false);
});
