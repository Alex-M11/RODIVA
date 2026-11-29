// Зведений аудит оновленого пакета (0.5.1-a54d): порядок першого входу (пароль → MFA), атомарна активація MFA,
// чернетки в рецензуванні й доступі до вкладень, посилання скидання пароля, видалення медіа, довіра до проксі.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { ADMIN_PASSWORD, Client, PASSWORD, login, query, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { base32Decode, hotp, totp, totpStep } from '../../shared/src/totp.js';
import { config } from '../src/config.js';
import { clientIp, parseTrusted } from '../src/http/proxy.js';
import { photosDir, purgeDeletedMedia } from '../src/modules/photos/store.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

const jpeg = () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0x00, 0xff, 0xd9]);
const webm = () => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.alloc(2000, 7)]);

test('перший вхід з MFA_REQUIRED і обов’язковою зміною пароля: спершу пароль, потім MFA, решта заблокована', async () => {
  resetAllLimiters();
  config.mfaRequired = true;
  try {
    await query("UPDATE users SET password_must_change = true WHERE email = 'admin@rodiva.local'");
    const a = await login(env.base, 'admin@rodiva.local');
    // ні адміністрування, ні налаштування MFA до зміни пароля
    assert.equal((await a.get('/api/v1/admin/users')).body.error.code, 'password_change_required');
    assert.equal((await a.post('/api/v1/me/mfa/setup', { password: ADMIN_PASSWORD })).body.error.code, 'password_change_required');
    // зміна пароля — дозволена (раніше: 403 mfa_setup_required → глухий кут)
    const ch = await a.post('/api/v1/me/password', { current_password: ADMIN_PASSWORD, new_password: 'Власний-адмін-2026' });
    assert.equal(ch.status, 200, ch.text);
    // тепер — лише налаштування MFA
    assert.equal((await a.get('/api/v1/admin/users')).body.error.code, 'mfa_setup_required');
    const s = await a.post('/api/v1/me/mfa/setup', { password: 'Власний-адмін-2026' });
    assert.equal(s.status, 200, s.text);
    const en = await a.post('/api/v1/me/mfa/enable', { code: totp(base32Decode(s.body.secret), Date.now()) });
    assert.equal(en.status, 200, en.text);
    assert.equal((await a.get('/api/v1/admin/users')).status, 200);

    // людина з уже ввімкненим MFA і обов’язковою зміною пароля: спершу код, потім пароль
    await query("UPDATE users SET password_must_change = true WHERE email = 'admin@rodiva.local'");
    const b = await login(env.base, 'admin@rodiva.local', 'Власний-адмін-2026');
    assert.equal((await b.post('/api/v1/me/password', { current_password: 'Власний-адмін-2026', new_password: 'Ще-інший-пароль-1' })).body.error.code, 'mfa_required');
    const v = await b.post('/api/v1/auth/mfa/verify', { code: en.body.recovery_codes[0] });
    assert.equal(v.status, 200, v.text);
    assert.equal((await b.post('/api/v1/me/password', { current_password: 'Власний-адмін-2026', new_password: ADMIN_PASSWORD + '-x' })).status, 200);
  } finally {
    config.mfaRequired = false;
    const { hashPassword } = await import('../src/modules/identity/passwords.js');
    await query("UPDATE users SET password_hash = $1, password_must_change = false, mfa_secret_enc = NULL, mfa_pending_enc = NULL, mfa_enabled_at = NULL, mfa_recovery = '[]', mfa_last_step = NULL WHERE email = 'admin@rodiva.local'", [await hashPassword(ADMIN_PASSWORD)]);
  }
});

test('активація MFA: одночасні запити — успішний лише один; ключ іншого «почати налаштування» не активується', async () => {
  resetAllLimiters();
  const c = await login(env.base, 'manager@rodiva.local');
  const s1 = await c.post('/api/v1/me/mfa/setup', { password: PASSWORD });
  const k1 = base32Decode(s1.body.secret);
  // налаштування почали ще раз (інша вкладка) — код першого ключа вже не активує
  const s2 = await c.post('/api/v1/me/mfa/setup', { password: PASSWORD });
  const k2 = base32Decode(s2.body.secret);
  assert.equal((await c.post('/api/v1/me/mfa/enable', { code: totp(k1, Date.now()) })).status, 422);
  resetAllLimiters();
  const step = totpStep(Date.now());
  const rs = await Promise.all([0, 1, 2, 3].map(() => c.post('/api/v1/me/mfa/enable', { code: hotp(k2, step) })));
  assert.equal(rs.filter((r) => r.status === 200).length, 1, rs.map((r) => r.status).join(','));
  const [u] = await query<{ mfa_secret_enc: string | null; mfa_pending_enc: string | null }>("SELECT mfa_secret_enc, mfa_pending_enc FROM users WHERE email = 'manager@rodiva.local'");
  assert.ok(u.mfa_secret_enc, 'активний ключ збережено');
  assert.equal(u.mfa_pending_enc, null);
  // коди відновлення — від успішної активації
  const ok = rs.find((r) => r.status === 200)!;
  resetAllLimiters();
  const d = await login(env.base, 'manager@rodiva.local');
  assert.equal((await d.post('/api/v1/auth/mfa/verify', { code: ok.body.recovery_codes[1] })).status, 200);
  await query("UPDATE users SET mfa_secret_enc = NULL, mfa_enabled_at = NULL, mfa_recovery = '[]', mfa_last_step = NULL WHERE email = 'manager@rodiva.local'");
});

test('чернетка: до подання її не можна перевірити; фото й голосова нотатка чернетки не відкриваються за доступом до поля', async () => {
  resetAllLimiters();
  const s = await login(env.base, 'student@rodiva.local');
  const ag = await login(env.base, 'agronomist@rodiva.local');
  const f3 = env.s.fieldIds.f3;
  const photoId = randomUUID();
  assert.equal((await s.req('POST', `/api/v1/photos?id=${photoId}&field_id=${f3}`, undefined, { raw: jpeg(), headers: { 'Content-Type': 'image/jpeg' } })).status, 201);
  const voiceId = randomUUID();
  assert.equal((await s.req('POST', `/api/v1/voice-notes?id=${voiceId}&field_id=${f3}`, undefined, { raw: webm(), headers: { 'Content-Type': 'audio/webm' } })).status, 200);
  const o = await s.post('/api/v1/observations', { field_id: f3, category: 'pest', description: 'Чернетка з фото', status: 'draft', photo_ids: [photoId], voice_note_ids: [voiceId], observed_at: new Date().toISOString() });
  assert.equal(o.status, 201, o.text);
  const id = o.body.observation.id;
  assert.equal(o.body.observation.status, 'draft');

  const rv = await ag.post(`/api/v1/observations/${id}/review`, { status: 'confirmed' });
  assert.equal(rv.status, 404, 'чужу чернетку рецензент не бачить і не перевіряє');
  assert.equal((await ag.get(`/api/v1/photos/${photoId}`)).status, 404, 'фото чернетки');
  assert.equal((await ag.get(`/api/v1/voice-notes/${voiceId}`)).status, 404, 'голосова нотатка чернетки');
  // автор — бачить своє
  assert.equal((await s.get(`/api/v1/photos/${photoId}`)).status, 200);
  assert.equal((await s.get(`/api/v1/voice-notes/${voiceId}`)).status, 200);
  const [row] = await query<{ status: string }>('SELECT status FROM observations WHERE id = $1', [id]);
  assert.equal(row.status, 'draft', 'статус не змінено');

  // після подання — усе доступне рецензенту
  assert.equal((await s.post(`/api/v1/observations/${id}/submit`, {})).status, 200);
  assert.equal((await ag.get(`/api/v1/photos/${photoId}`)).status, 200);
  assert.equal((await ag.get(`/api/v1/voice-notes/${voiceId}`)).status, 200);
  assert.equal((await ag.post(`/api/v1/observations/${id}/review`, { status: 'confirmed' })).status, 200);
});

test('посилання скидання пароля: після скидання, зміни чи нового пароля від адміністратора інші посилання не діють', async () => {
  resetAllLimiters();
  const a = await login(env.base, 'admin@rodiva.local');
  const [u] = await query<{ id: string }>("SELECT id FROM users WHERE email = 'student2@rodiva.local'");
  const link = async () => new URL((await a.post(`/api/v1/admin/users/${u.id}/reset-link`, {})).body.link).searchParams.get('token')!;
  const pub = new Client(env.base);

  // два посилання: використали одне — друге відкликано
  const t1 = await link();
  const t2 = await link();
  const r1 = await pub.post('/api/v1/auth/reset/confirm', { token: t1, password: 'Новий-пароль-1' });
  assert.equal(r1.status, 200, r1.text);
  assert.equal((await pub.post('/api/v1/auth/reset/confirm', { token: t2, password: 'Чужий-пароль-2' })).status, 422);

  // одночасно кілька різних посилань — пароль змінює лише одне, решта — зрозуміла відмова 422, а не помилка бази
  // (раніше: взаємне блокування транзакцій → 500). Кілька раундів, щоб перекриття справді траплялися.
  let pw = 'Новий-пароль-1';
  for (let round = 0; round < 5; round++) {
    const tokens = [await link(), await link(), await link()];
    const rs = await Promise.all(tokens.map((t, i) => pub.post('/api/v1/auth/reset/confirm', { token: t, password: `Паралельний-${round}-${i}` })));
    const statuses = rs.map((r) => r.status);
    assert.equal(statuses.filter((x) => x === 200).length, 1, statuses.join(','));
    assert.deepEqual(statuses.filter((x) => x !== 200), [422, 422], `решта — 422: ${statuses.join(',')} ${rs.map((r) => r.text).join(' | ')}`);
    pw = `Паралельний-${round}-${statuses.indexOf(200)}`;
  }
  assert.equal((await new Client(env.base).post('/api/v1/auth/login', { email: 'student2@rodiva.local', password: pw })).status, 200, 'діє пароль того скидання, що пройшло');

  // звичайна зміна пароля відкликає видане раніше посилання
  const t5 = await link();
  const s = await login(env.base, 'student2@rodiva.local', pw);
  assert.equal((await s.post('/api/v1/me/password', { current_password: pw, new_password: 'Після-зміни-5' })).status, 200);
  assert.equal((await pub.post('/api/v1/auth/reset/confirm', { token: t5, password: 'Зловмисник-5' })).status, 422);

  // новий пароль від адміністратора — теж
  const t6 = await link();
  assert.equal((await a.post(`/api/v1/admin/users/${u.id}/password`, { password: 'Від-адміна-6' })).status, 200);
  assert.equal((await pub.post('/api/v1/auth/reset/confirm', { token: t6, password: 'Зловмисник-6' })).status, 422);
  assert.equal((await new Client(env.base).post('/api/v1/auth/login', { email: 'student2@rodiva.local', password: 'Від-адміна-6' })).status, 200);
  const { hashPassword } = await import('../src/modules/identity/passwords.js');
  await query('UPDATE users SET password_hash = $2, password_is_default = false WHERE id = $1', [u.id, await hashPassword(PASSWORD)]);
});

test('видалення фото: позначка в базі, потім вміст; незачищений вміст прибирається під час запуску', async () => {
  resetAllLimiters();
  const s = await login(env.base, 'student@rodiva.local');
  const id = randomUUID();
  assert.equal((await s.req('POST', `/api/v1/photos?id=${id}&field_id=${env.s.fieldIds.f3}`, undefined, { raw: jpeg(), headers: { 'Content-Type': 'image/jpeg' } })).status, 201);
  const [p] = await query<{ storage_key: string }>('SELECT storage_key FROM photos WHERE id = $1', [id]);
  const file = path.join(photosDir(), p.storage_key);
  const exists = async () => fs.access(file).then(() => true, () => false);
  const inDb = async () => (await query('SELECT 1 FROM photo_blobs WHERE storage_key = $1', [p.storage_key])).length > 0;
  assert.ok((await exists()) || (await inDb()));
  const del = await s.req('DELETE', `/api/v1/photos/${id}`);
  assert.equal(del.status, 200, del.text);
  assert.equal(await exists(), false);
  assert.equal(await inDb(), false);
  assert.equal((await s.get(`/api/v1/photos/${id}`)).status, 404);

  // імітація збою після позначки: вміст лишився — прибирає повторювана чистка
  await fs.mkdir(photosDir(), { recursive: true });
  await fs.writeFile(file, jpeg());
  assert.ok((await purgeDeletedMedia()) >= 1);
  assert.equal(await exists(), false);
  assert.ok((await purgeDeletedMedia()) >= 1, 'повторний виклик — без помилок');
});

const fakeReq = (peer: string, xff: string): IncomingMessage => ({ socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': xff } } as unknown as IncomingMessage);

test('проксі: loopback — лише цей комп’ютер (типово), private — приватні мережі без службових діапазонів', () => {
  const prev = { trustProxy: config.trustProxy, trustedProxies: config.trustedProxies };
  try {
    config.trustProxy = true;
    config.trustedProxies = '';
    assert.equal(clientIp(fakeReq('127.0.0.1', '198.51.100.20')), '198.51.100.20', 'nginx на цьому комп’ютері');
    assert.equal(clientIp(fakeReq('10.0.0.5', '1.2.3.4')), '10.0.0.5', 'типово приватна мережа не довірена');
    config.trustedProxies = 'loopback';
    assert.equal(clientIp(fakeReq('192.168.1.10', '1.2.3.4')), '192.168.1.10');
    config.trustedProxies = 'private';
    assert.equal(clientIp(fakeReq('10.0.0.5', '1.2.3.4')), '1.2.3.4');
    assert.equal(clientIp(fakeReq('100.64.0.1', '1.2.3.4')), '100.64.0.1', 'CGNAT — не private');
    assert.equal(clientIp(fakeReq('169.254.169.254', '1.2.3.4')), '169.254.169.254', 'службові — не private');
    assert.ok(parseTrusted('loopback, ::1, 203.0.113.0/24').length === 3);
  } finally {
    Object.assign(config, prev);
  }
});
