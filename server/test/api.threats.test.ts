// Захист від загроз з огляду «Які кіберзагрози можуть зламати сайт»: SSRF, боти, перебір відновлення пароля,
// поширені паролі, вхід з нового пристрою.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, PASSWORD, login, query, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { config } from '../src/config.js';
import { isAllowedPushEndpoint, isPrivateIp, isPublicHttpsUrl } from '../src/http/safe-url.js';
import { normalizeBaseUrl } from '../src/modules/consultant/settings.js';
import { httpRangeSource } from '../src/modules/satellite/cog.js';
import { generateVapidKeys } from '../src/modules/channels/webpush.js';
import { uaKeys } from './fakes-channels.js';
import { isCommonPassword } from '../../shared/src/validation.js';

let env: TestEnv;
const saved = { ...config };
before(async () => {
  env = await setup();
  const k = generateVapidKeys();
  Object.assign(config, { vapidPublicKey: k.publicKey, vapidPrivateKey: k.privateKey });
});
after(async () => {
  Object.assign(config, saved);
  await env.close();
});

test('SSRF: адреси у внутрішню мережу, на сам сервер і до служби метаданих хмари відкидаються', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.20', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '142.250.1.1', '2a00:1450::1']) assert.equal(isPrivateIp(ip), false, ip);
  for (const u of ['https://169.254.169.254/latest/meta-data/', 'https://10.0.0.5/push', 'https://localhost/x', 'https://metadata.google.internal/', 'https://user:pw@fcm.googleapis.com/x', 'http://fcm.googleapis.com/x', 'https://[::1]/x', 'https://intranet/x']) {
    assert.equal(isPublicHttpsUrl(u), false, u);
  }
  assert.equal(isPublicHttpsUrl('https://sentinel-cogs.s3.us-west-2.amazonaws.com/a.tif'), true);
  // push — лише служби доставки браузерів
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://wns2-db5p.notify.windows.com/w/?token=abc'), true);
  assert.equal(isAllowedPushEndpoint('https://evil.example/push'), false);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com.evil.example/x'), false);
  // ШІ-консультант: модель у мережі коледжу можна, службу метаданих хмари — ні
  assert.ok(normalizeBaseUrl('http://192.168.1.50:11434/v1'));
  assert.equal(normalizeBaseUrl('http://169.254.169.254/latest'), null);
  assert.equal(normalizeBaseUrl('http://metadata.google.internal/computeMetadata'), null);
  // знімки з каталогу STAC — лише загальнодоступні https-адреси
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => httpRangeSource('http://127.0.0.1:9/x.tif'), /Недозволена адреса/);
    assert.throws(() => httpRangeSource('https://169.254.169.254/x.tif'), /Недозволена адреса/);
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test('SSRF через push-підписку: користувач не може змусити сервер стукати на довільну адресу', async () => {
  resetAllLimiters();
  const c = await login(env.base, 'student@rodiva.local');
  const ua = uaKeys();
  for (const endpoint of ['https://169.254.169.254/latest/meta-data', 'https://10.0.0.1/admin', 'https://evil.example/collect']) {
    const r = await c.post('/api/v1/me/devices', { platform: 'web', endpoint, keys: { p256dh: ua.p256dh, auth: ua.auth } });
    assert.equal(r.status, 400, endpoint);
  }
  const ok = await c.post('/api/v1/me/devices', { platform: 'web', endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', keys: { p256dh: ua.p256dh, auth: ua.auth } });
  assert.equal(ok.status, 201, ok.text);
});

test('боти: заповнене приховане поле — запит «прийнято», але не збережено; черга запитів має межу', async () => {
  resetAllLimiters();
  const anon = new Client(env.base);
  const bot = await anon.post('/api/v1/auth/register', { email: 'bot@spam.example', password: 'bot12345', display_name: 'Spam Bot', consent: true, website: 'https://spam.example' });
  assert.equal(bot.status, 201, 'бот не дізнається, що його відсіяли');
  assert.equal((await query("SELECT 1 FROM access_requests WHERE email = 'bot@spam.example'")).length, 0);
  assert.equal((await query("SELECT 1 FROM audit_logs WHERE action = 'access.bot_blocked'")).length, 1);
  // масова реєстрація: понад 300 запитів у черзі — відмова
  for (let i = 0; i < 300; i++) {
    await query("INSERT INTO access_requests (email, display_name, password_hash, consent_version) VALUES ($1, 'Бот', 'scrypt$x', '2026-10-01')", [`flood${i}@spam.example`]);
  }
  resetAllLimiters();
  const r = await anon.post('/api/v1/auth/register', { email: 'late@college.example', password: 'late1', display_name: 'Пізній Запит', consent: true });
  assert.equal(r.status, 429);
  await query("DELETE FROM access_requests WHERE email LIKE '%@spam.example'");
});

test('відновлення пароля: однакова відповідь і не більше 3 листів на годину одній адресі', async () => {
  resetAllLimiters();
  const anon = new Client(env.base);
  const { mailOutbox } = await import('../src/modules/channels/email.js');
  mailOutbox.length = 0;
  const known = await anon.post('/api/v1/auth/reset/request', { email: 'teacher@rodiva.local' });
  const unknown = await anon.post('/api/v1/auth/reset/request', { email: 'nobody@college.example' });
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, unknown.body, 'відповідь не видає, чи існує акаунт');
  for (let i = 0; i < 5; i++) await anon.post('/api/v1/auth/reset/request', { email: 'teacher@rodiva.local' });
  await new Promise((r) => setTimeout(r, 300));
  const toTeacher = mailOutbox.filter((m) => m.to === 'teacher@rodiva.local');
  assert.equal(toTeacher.length, 3, 'поштову скриньку не «бомбардують»');
});

test('поширені паролі: вимкнено за замовчуванням, адміністратор може заборонити', async () => {
  resetAllLimiters();
  for (const p of ['1234', '0000', 'qwerty', 'Password', 'aaaa', '4567', 'abcd', 'йцукен']) assert.equal(isCommonPassword(p), true, p);
  for (const p of ['zx9k', 'Кукурудза-ФАО', 'pole7531']) assert.equal(isCommonPassword(p), false, p);
  const a = await login(env.base, 'admin@rodiva.local');
  const st = await login(env.base, 'student2@rodiva.local');
  assert.equal((await st.post('/api/v1/me/password', { current_password: PASSWORD, new_password: '1234' })).status, 200, 'типово дозволено (правило коледжу — лише довжина)');
  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { blockCommon: true } })).status, 200);
  const bad = await st.post('/api/v1/me/password', { current_password: '1234', new_password: 'qwerty' });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error.message, /поширений/);
  assert.equal((await a.post('/api/v1/admin/users', { email: 'weak@college.example', display_name: 'Слабкий Пароль', role: 'student', password: '0000' })).status, 422);
  assert.equal((await st.post('/api/v1/me/password', { current_password: '1234', new_password: 'pole7531' })).status, 200);
  const sec = (await a.get('/api/v1/admin/security')).body.checks.find((x: { id: string }) => x.id === 'password_policy');
  assert.equal(sec.level, 'ok');
  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { blockCommon: false } })).status, 200);
});

test('вхід з нового пристрою: людина отримує сповіщення; повторний вхід з того самого — ні', async () => {
  resetAllLimiters();
  const loginAs = (ua: string) =>
    fetch(`${env.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA', 'User-Agent': ua }, body: JSON.stringify({ email: 'manager@rodiva.local', password: PASSWORD }) });
  const count = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = 'manager@rodiva.local' AND n.type = 'new_login'"))[0].n;
  const laptop = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36';
  const phone = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36';
  const before = await count();
  assert.equal((await loginAs(laptop)).status, 200);
  const afterFirst = await count();
  assert.equal((await loginAs(laptop)).status, 200);
  assert.equal(await count(), afterFirst, 'той самий браузер — без сповіщення');
  assert.equal((await loginAs(phone)).status, 200);
  assert.equal(await count(), afterFirst + 1, 'новий пристрій — сповіщення');
  const n = await query<{ title: string; body: string; is_critical: boolean }>("SELECT n.title, n.body, n.is_critical FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = 'manager@rodiva.local' AND n.type = 'new_login' ORDER BY n.created_at DESC LIMIT 1");
  assert.equal(n[0].title, 'Новий вхід у ваш акаунт');
  assert.match(n[0].body, /Chrome · Android/);
  assert.ok(n[0].is_critical, 'приходить і в тихі години');
  void before;
});
