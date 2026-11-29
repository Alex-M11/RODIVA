// Перевірка захисту від типових атак (звіт БЕЗПЕКА.md): заголовки, CORS, CSRF, cookie, доступ до адмінки,
// SQL-ін’єкції, XSS, IDOR, завантаження, обхід шляху, розмір запиту, хеші паролів, опубліковані паролі.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_PASSWORD, Client, PASSWORD, login, query, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { config } from '../src/config.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

test('заголовки безпеки на сторінках і API; без CORS для чужих сайтів', async () => {
  for (const path of ['/', '/api/v1/setup/status']) {
    const r = await fetch(env.base + path, { headers: { Origin: 'https://evil.example' } });
    const h = r.headers;
    assert.match(h.get('content-security-policy')!, /default-src 'self'/);
    assert.match(h.get('content-security-policy')!, /script-src 'self'/);
    assert.doesNotMatch(h.get('content-security-policy')!, /script-src[^;]*'unsafe-inline'/);
    assert.match(h.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.equal(h.get('x-content-type-options'), 'nosniff');
    assert.equal(h.get('x-frame-options'), 'DENY');
    assert.equal(h.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(h.get('cross-origin-opener-policy'), 'same-origin');
    assert.ok(h.get('permissions-policy'));
    assert.equal(h.get('access-control-allow-origin'), null, `${path}: CORS не відкрито для чужих сайтів`);
    assert.equal(h.get('x-powered-by'), null);
  }
  const pre = await fetch(`${env.base}/api/v1/auth/login`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-requested-with,content-type' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), null, 'preflight чужого сайту не схвалюється');
  const api = await fetch(`${env.base}/api/v1/setup/status`);
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('CSRF: змінні запити без захисного заголовка або з чужого сайту відхиляються', async () => {
  const noHeader = await new Client(env.base).req('POST', '/api/v1/auth/login', { email: 'student@rodiva.local', password: PASSWORD }, { csrf: false });
  assert.equal(noHeader.status, 403);
  const foreign = await new Client(env.base).req('POST', '/api/v1/auth/login', { email: 'student@rodiva.local', password: PASSWORD }, { headers: { Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  // форма з чужого сайту не може надіслати JSON з потрібним заголовком; простий form-urlencoded теж відхиляється
  const form = await fetch(`${env.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=a&password=b' });
  assert.equal(form.status, 403);
});

test('cookie сесії: HttpOnly, SameSite, без Secure на http; токен у базі лише як хеш', async () => {
  resetAllLimiters();
  const r = await fetch(`${env.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: JSON.stringify({ email: 'student@rodiva.local', password: PASSWORD }) });
  assert.equal(r.status, 200);
  const c = r.headers.getSetCookie().find((x) => x.startsWith('rodiva_session='))!;
  assert.match(c, /HttpOnly/);
  assert.match(c, /SameSite=Lax/);
  assert.doesNotMatch(c, /Secure/, 'http://localhost — без Secure, інакше браузер не поверне cookie');
  const token = decodeURIComponent(c.split(';')[0].split('=')[1]);
  assert.equal((await query('SELECT 1 FROM sessions WHERE id = $1', [token])).length, 0, 'відкритого токена в базі немає');
  assert.equal(r.headers.get('strict-transport-security'), null);
  // HSTS — коли запит прийшов через https (за проксі з TRUST_PROXY)
});

test('паролі лише як хеш scrypt; відповіді API не містять хешів', async () => {
  const rows = await query<{ password_hash: string }>('SELECT password_hash FROM users');
  assert.ok(rows.length >= 6);
  for (const u of rows) assert.match(u.password_hash, /^scrypt\$32768\$8\$1\$/);
  for (const r of await query<{ password_hash: string }>('SELECT password_hash FROM access_requests')) assert.match(r.password_hash, /^scrypt\$/);
  const a = await login(env.base, 'admin@rodiva.local');
  const users = await a.get('/api/v1/admin/users');
  assert.ok(!/password_hash|scrypt\$/.test(users.text));
  const meRes = await a.get('/api/v1/me');
  assert.ok(!/password_hash|scrypt\$/.test(meRes.text));
});

test('адмінка: без входу — 401, студент і викладач — 403 на кожному адмінському маршруті', async () => {
  resetAllLimiters();
  const st = await login(env.base, 'student@rodiva.local');
  const t = await login(env.base, 'teacher@rodiva.local');
  const anon = new Client(env.base);
  const paths = ['/api/v1/admin/stats', '/api/v1/admin/users', '/api/v1/admin/access-requests', '/api/v1/admin/audit', '/api/v1/admin/privacy-requests', '/api/v1/admin/settings', '/api/v1/admin/security', '/api/v1/admin/consultant', '/api/v1/admin/deliveries', '/api/v1/admin/users/import-template'];
  for (const p of paths) {
    assert.equal((await anon.get(p)).status, 401, `${p} без входу`);
    assert.equal((await st.get(p)).status, 403, `${p} студент`);
    assert.equal((await t.get(p)).status, 403, `${p} викладач`);
  }
  assert.equal((await st.post('/api/v1/admin/users', { email: 'x@x.ua', display_name: 'Хакер', role: 'admin', password: '1234' })).status, 403);
  assert.equal((await st.patch(`/api/v1/admin/users/${env.s.users.student}`, { role: 'admin' })).status, 403, 'студент не підвищує собі роль');
  // самореєстрація не дає ролі: зайві поля ігноруються, людина отримує лише запит на доступ
  const reg = await anon.post('/api/v1/auth/register', { email: 'evil@x.example', password: 'evil1', display_name: 'Хакер', consent: true, role: 'admin', status: 'active' });
  assert.equal(reg.status, 201);
  assert.equal((await query("SELECT 1 FROM users WHERE email = 'evil@x.example'")).length, 0);
});

test('SQL-ін’єкції: шкідливий текст у входах, пошуку й ідентифікаторах нічого не ламає й не відкриває', async () => {
  resetAllLimiters();
  const anon = new Client(env.base);
  for (const email of ["' OR '1'='1' --", "admin@rodiva.local' --", "x@x.ua'; DROP TABLE users; --"]) {
    const r = await anon.post('/api/v1/auth/login', { email, password: "' OR '1'='1" });
    assert.ok([401, 422].includes(r.status), `${email}: ${r.status}`);
  }
  const a = await login(env.base, 'admin@rodiva.local', ADMIN_PASSWORD);
  const s = await a.get(`/api/v1/admin/users?q=${encodeURIComponent("%' OR 1=1; DROP TABLE users; --")}`);
  assert.equal(s.status, 200);
  assert.equal(s.body.items.length, 0, 'пошук шукає текст, а не виконує його');
  assert.equal((await a.get(`/api/v1/fields/${encodeURIComponent("1' OR '1'='1")}`)).status, 404);
  assert.ok((await query('SELECT count(*)::int AS n FROM users'))[0].n >= 6, 'таблиця users на місці');
});

test('XSS: HTML у назвах зберігається як текст і віддається лише як JSON; зовнішні посилання в курсах заборонені', async () => {
  resetAllLimiters();
  const t = await login(env.base, 'teacher@rodiva.local');
  const payload = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const cur = await t.get(`/api/v1/fields/${env.s.fieldIds.f1}`);
  const version = cur.body.field?.version ?? cur.body.version;
  const p = await t.patch(`/api/v1/fields/${env.s.fieldIds.f1}`, { name: payload.slice(0, 80), version });
  assert.equal(p.status, 200, p.text);
  const r = await fetch(`${env.base}/api/v1/fields/${env.s.fieldIds.f1}`, { headers: { Cookie: t.cookie } });
  assert.match(r.headers.get('content-type')!, /^application\/json/);
  const saved = (await r.json()) as { name?: string; field?: { name: string } };
  assert.equal(saved.field?.name ?? saved.name, payload.slice(0, 80), 'збережено як є — інтерфейс показує це як текст');
  const course = await t.post('/api/v1/courses', { title: 'Курс перевірки посилань' });
  assert.equal(course.status, 201, course.text);
  const step = (link: string) => ({ title: 'Урок', steps: [{ id: 's1', kind: 'practice', title: 'Практика', body: 'Текст', link }] });
  for (const bad of ['//evil.example/phish', '/\\evil.example', 'javascript:alert(1)', 'https://evil.example']) {
    assert.equal((await t.post(`/api/v1/courses/${course.body.id ?? course.body.course?.id}/lessons`, step(bad))).status, 422, bad);
  }
  assert.equal((await t.post(`/api/v1/courses/${course.body.id ?? course.body.course?.id}/lessons`, step('/calculators'))).status, 201);
});

test('IDOR: студент не бачить чужих полів і фото (404, як неіснуючі)', async () => {
  resetAllLimiters();
  const st = await login(env.base, 'student@rodiva.local');
  const own = await st.get('/api/v1/fields');
  const ids = own.body.items.map((f: { id: string }) => f.id);
  assert.ok(!ids.includes(env.s.fieldIds.f2), 'чуже поле не в списку');
  assert.equal((await st.get(`/api/v1/fields/${env.s.fieldIds.f2}`)).status, 404);
  assert.equal((await st.get(`/api/v1/fields/${env.s.fieldIds.f2}/observations`)).status, 404);
  const ag = await login(env.base, 'agronomist@rodiva.local');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const up = await ag.req('POST', `/api/v1/photos?field_id=${env.s.fieldIds.f2}`, undefined, { raw: png, headers: { 'Content-Type': 'image/png' } });
  assert.equal(up.status, 201, up.text);
  assert.equal((await st.get(`/api/v1/photos/${up.body.id}`)).status, 404, 'студент не відкриває фото чужого поля за посиланням');
});

test('завантаження: лише справжні зображення дозволених типів і розміру; HTML під виглядом фото — відмова', async () => {
  resetAllLimiters();
  const st = await login(env.base, 'student@rodiva.local');
  const f = env.s.fieldIds.f3;
  const html = Buffer.from('<html><script>alert(1)</script></html>');
  assert.equal((await st.req('POST', `/api/v1/photos?field_id=${f}`, undefined, { raw: html, headers: { 'Content-Type': 'image/png' } })).status, 422, 'вміст не PNG');
  assert.equal((await st.req('POST', `/api/v1/photos?field_id=${f}`, undefined, { raw: html, headers: { 'Content-Type': 'text/html' } })).status, 422, 'тип не дозволений');
  assert.equal((await st.req('POST', `/api/v1/photos?field_id=${f}`, undefined, { raw: Buffer.from('<svg onload=alert(1)/>'), headers: { 'Content-Type': 'image/svg+xml' } })).status, 422, 'SVG не приймається');
  const big = Buffer.alloc(9 * 1024 * 1024, 0);
  big.set([0xff, 0xd8, 0xff, 0xe0]);
  assert.equal((await st.req('POST', `/api/v1/photos?field_id=${f}`, undefined, { raw: big, headers: { 'Content-Type': 'image/jpeg' } })).status, 413, 'понад 8 МБ');
  assert.equal((await st.req('POST', '/api/v1/voice-notes', undefined, { raw: html, headers: { 'Content-Type': 'audio/webm' } })).status, 422, 'не аудіо');
  const huge = JSON.stringify({ email: 'a@b.ua', password: 'x'.repeat(2 * 1024 * 1024) });
  const r = await fetch(`${env.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: huge });
  assert.equal(r.status, 413, 'JSON понад 1 МБ');
});

test('обхід шляху до файлів сервера й помилки без технічних подробиць', async () => {
  for (const p of ['/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/js/..%2f..%2f..%2fpackage.json', '/..%5c..%5cpackage.json']) {
    const r = await fetch(env.base + p);
    const text = await r.text();
    assert.ok(!/root:x:0|"dependencies"/.test(text), `${p}: ${r.status}`);
  }
  const bad = await fetch(`${env.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: '{"email":' });
  assert.equal(bad.status, 400);
  const t = await bad.text();
  assert.ok(!/at .*\.js:\d+|node_modules|SyntaxError|stack/i.test(t), t);
});

test('обмеження частоти: перебір паролів зупиняється', async () => {
  resetAllLimiters();
  const c = new Client(env.base);
  const codes: number[] = [];
  for (let i = 0; i < 8; i++) codes.push((await c.post('/api/v1/auth/login', { email: 'teacher@rodiva.local', password: `guess${i}` })).status);
  assert.ok(codes.includes(429), `коди: ${codes.join(',')}`);
  resetAllLimiters();
});

test('сторінка «Безпека» помічає акаунти з опублікованими паролями', async () => {
  resetAllLimiters();
  const a = await login(env.base, 'admin@rodiva.local', ADMIN_PASSWORD);
  const sec = await a.get('/api/v1/admin/security');
  assert.equal(sec.status, 200, sec.text);
  const c = sec.body.checks.find((x: { id: string }) => x.id === 'published_passwords');
  assert.equal(c.level, 'fail');
  assert.match(c.detail, /student@rodiva\.local/);
  for (const id of Object.values(env.s.users)) await a.post(`/api/v1/admin/users/${id}/password`, { password: `Новий-пароль-${id.slice(0, 6)}` });
  const after = await login(env.base, 'admin@rodiva.local', `Новий-пароль-${env.s.users.admin.slice(0, 6)}`);
  const c2 = (await after.get('/api/v1/admin/security')).body.checks.find((x: { id: string }) => x.id === 'published_passwords');
  assert.equal(c2.level, 'ok');
});

test('HSTS і Secure-cookie, коли з’єднання https (хостинг за проксі з TRUST_PROXY)', async () => {
  resetAllLimiters();
  config.trustProxy = true;
  try {
    const r = await fetch(`${env.base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA', 'X-Forwarded-Proto': 'https' }, body: JSON.stringify({ email: 'agronomist@rodiva.local', password: `Новий-пароль-${env.s.users.agronomist.slice(0, 6)}` }) });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('strict-transport-security') ?? '', /max-age=31536000/);
    const c = r.headers.getSetCookie().find((x) => x.startsWith('rodiva_session='));
    assert.match(c ?? '', /; Secure/);
  } finally {
    config.trustProxy = false;
  }
});
