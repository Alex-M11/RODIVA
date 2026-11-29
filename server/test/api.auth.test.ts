// Акаунт, сесії, CSRF, обмеження спроб, аудит (ТЗ §13–15, §21.3, Додаток Г).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_PASSWORD, Client, login, PASSWORD, query, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { hashPassword } from '../src/modules/identity/passwords.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

test('запит на доступ: згода обов’язкова, пароль перевіряється, акаунта й сесії до рішення адміністратора немає', async () => {
  const c = new Client(env.base);
  const noConsent = await c.post('/api/v1/auth/register', { email: 'new@rodiva.local', password: 'Довгий-степ-2026', display_name: 'Новий Студент' });
  assert.equal(noConsent.status, 422);
  const weak = await c.post('/api/v1/auth/register', { email: 'new@rodiva.local', password: 'abc', display_name: 'Новий Студент', consent: true });
  assert.equal(weak.status, 422);
  const badCode = await c.post('/api/v1/auth/register', { email: 'new@rodiva.local', password: 'Довгий-степ-2026', display_name: 'Новий Студент', consent: true, join_code: 'NOSUCH99' });
  assert.equal(badCode.status, 422);
  const r = await c.req('POST', '/api/v1/auth/register', { email: 'New@Rodiva.local', password: 'Довгий-степ-2026', display_name: 'Новий Студент', consent: true, join_code: 'demo2026', note: 'студент групи АГ-31' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.status, 'pending');
  assert.equal(r.headers.getSetCookie().length, 0, 'сесії немає');
  assert.equal((await query("SELECT count(*)::int AS n FROM users WHERE email = 'new@rodiva.local'"))[0].n, 0);
  const dup = await new Client(env.base).post('/api/v1/auth/register', { email: 'new@rodiva.local', password: 'Довгий-степ-2026', display_name: 'Ще раз', consent: true });
  assert.equal(dup.status, 409);
  const taken = await new Client(env.base).post('/api/v1/auth/register', { email: 'student@rodiva.local', password: 'Довгий-степ-2026', display_name: 'Чужий', consent: true });
  assert.equal(taken.status, 409);
  // пароль у БД — лише хеш scrypt
  const [q] = await query("SELECT password_hash, join_code FROM access_requests WHERE email = 'new@rodiva.local'");
  assert.match(q.password_hash, /^scrypt\$/);
  assert.equal(q.join_code, 'DEMO2026');
  // адміністратор отримав сповіщення
  const notes = await query("SELECT n.user_id, u.role FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.type = 'access_request'");
  assert.ok(notes.length >= 1 && notes.every((n) => n.role === 'admin'), 'сповіщення лише адміністраторам');
});

test('запит на доступ: вхід пояснює очікування, адміністратор призначає роль, людина входить зі своїм паролем', async () => {
  const c = new Client(env.base);
  const wait = await c.post('/api/v1/auth/login', { email: 'new@rodiva.local', password: 'Довгий-степ-2026' });
  assert.equal(wait.status, 403);
  assert.equal(wait.body.error.code, 'access_pending');
  // з чужим паролем — звичайна відповідь, без підказки про запит
  const wrong = await c.post('/api/v1/auth/login', { email: 'new@rodiva.local', password: 'інший-пароль-2026' });
  assert.equal(wrong.status, 401);
  const student = await login(env.base, 'student@rodiva.local');
  assert.equal((await student.get('/api/v1/admin/access-requests')).status, 403, 'лише адміністратор');
  const admin = await login(env.base, 'admin@rodiva.local');
  const items = (await admin.get('/api/v1/admin/access-requests')).body.items;
  const req = items.find((x: any) => x.email === 'new@rodiva.local');
  assert.equal(req.note, 'студент групи АГ-31');
  assert.ok(req.group_id, 'група за кодом із запиту');
  assert.equal((await admin.get('/api/v1/admin/stats')).body.pending_access_requests, 1);
  const bad = await admin.post(`/api/v1/admin/access-requests/${req.id}/approve`, { role: 'superuser' });
  assert.equal(bad.status, 422);
  const ok = await admin.post(`/api/v1/admin/access-requests/${req.id}/approve`, { role: 'teacher' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.user.role, 'teacher');
  assert.equal((await admin.post(`/api/v1/admin/access-requests/${req.id}/approve`, { role: 'admin' })).status, 404, 'повторно — ні');
  const li = await c.post('/api/v1/auth/login', { email: 'new@rodiva.local', password: 'Довгий-степ-2026' });
  assert.equal(li.status, 200, li.text);
  assert.equal(li.body.user.role, 'teacher');
  assert.equal(li.body.farms.length, 1, 'персонал одразу має доступ до господарства');
  assert.equal(li.body.groups.length, 0, 'викладача не додано до групи студентів');
  assert.equal((await query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'admin.access_approve'"))[0].n, 1);
});

test('запит на доступ: адміністратор може відхилити, а новий адміністратор — підтвердити ще одного адміністратора', async () => {
  const c = new Client(env.base);
  assert.equal((await c.post('/api/v1/auth/register', { email: 'nope@rodiva.local', password: 'Довгий-степ-2026', display_name: 'Невідомий', consent: true })).status, 201);
  assert.equal((await c.post('/api/v1/auth/register', { email: 'boss@rodiva.local', password: 'Кермо-трактора-9', display_name: 'Друга Адміністраторка', consent: true })).status, 201);
  const admin = await login(env.base, 'admin@rodiva.local');
  const items = (await admin.get('/api/v1/admin/access-requests')).body.items;
  const nope = items.find((x: any) => x.email === 'nope@rodiva.local');
  const boss = items.find((x: any) => x.email === 'boss@rodiva.local');
  assert.equal((await admin.post(`/api/v1/admin/access-requests/${nope.id}/reject`, { note: 'не навчається в коледжі' })).status, 200);
  const rej = await c.post('/api/v1/auth/login', { email: 'nope@rodiva.local', password: 'Довгий-степ-2026' });
  assert.equal(rej.status, 403);
  assert.equal(rej.body.error.code, 'access_rejected');
  assert.match(rej.body.error.message, /не навчається в коледжі/);
  assert.equal((await admin.post(`/api/v1/admin/access-requests/${boss.id}/approve`, { role: 'admin' })).status, 200);
  const b = await login(env.base, 'boss@rodiva.local', 'Кермо-трактора-9');
  assert.equal((await b.get('/api/v1/admin/stats')).status, 200, 'новий адміністратор має доступ до адміністрування');
  // відхилений може надіслати новий запит
  assert.equal((await c.post('/api/v1/auth/register', { email: 'nope@rodiva.local', password: 'Довгий-степ-2026', display_name: 'Невідомий', consent: true })).status, 201);
});

test('головний адміністратор: стандартний пароль позначено; email і пароль можна змінити', async () => {
  const admin = await login(env.base, 'admin@rodiva.local', ADMIN_PASSWORD);
  assert.equal((await admin.get('/api/v1/me')).body.user.password_default, true);
  // email: потрібен поточний пароль, зайнятий email — ні
  assert.equal((await admin.post('/api/v1/me/email', { email: 'head@college.example.org', current_password: 'wrong-password-1' })).status, 422);
  assert.equal((await admin.post('/api/v1/me/email', { email: 'teacher@rodiva.local', current_password: ADMIN_PASSWORD })).status, 409);
  const e = await admin.post('/api/v1/me/email', { email: 'Head@College.example.org', current_password: ADMIN_PASSWORD });
  assert.equal(e.status, 200, e.text);
  assert.equal(e.body.user.email, 'head@college.example.org');
  assert.equal((await new Client(env.base).post('/api/v1/auth/login', { email: 'admin@rodiva.local', password: ADMIN_PASSWORD })).status, 401);
  const p = await admin.post('/api/v1/me/password', { current_password: ADMIN_PASSWORD, new_password: 'Новий-ключ-коледжу-2027' });
  assert.equal(p.status, 200, p.text);
  const again = await login(env.base, 'head@college.example.org', 'Новий-ключ-коледжу-2027');
  assert.equal((await again.get('/api/v1/me')).body.user.password_default, false);
  // повертаємо, як було, для інших тестів цього файла (зміни email/пароля обмежені 5 на хвилину)
  resetAllLimiters();
  // повернутися до опублікованого пароля через API не можна (його знає будь-хто) — лише для тестів, напряму в базі
  assert.equal((await again.post('/api/v1/me/password', { current_password: 'Новий-ключ-коледжу-2027', new_password: ADMIN_PASSWORD })).status, 422);
  assert.equal((await again.post('/api/v1/me/email', { email: 'admin@rodiva.local', current_password: 'Новий-ключ-коледжу-2027' })).status, 200);
  await query("UPDATE users SET password_hash = $1 WHERE email = 'admin@rodiva.local'", [await hashPassword(ADMIN_PASSWORD)]);
});

test('вхід: однакова відповідь для невідомого email і неправильного пароля, вихід відкликає сесію', async () => {
  const c = new Client(env.base);
  const a = await c.post('/api/v1/auth/login', { email: 'nobody@rodiva.local', password: 'whatever-123' });
  const b = await c.post('/api/v1/auth/login', { email: 'student@rodiva.local', password: 'wrong-password-1' });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.equal(a.body.error.message, b.body.error.message);
  const ok = await login(env.base, 'student@rodiva.local');
  assert.equal((await ok.get('/api/v1/me')).status, 200);
  const cookie = ok.cookie;
  await ok.post('/api/v1/auth/logout');
  const reuse = new Client(env.base);
  reuse.cookie = cookie;
  assert.equal((await reuse.get('/api/v1/fields')).status, 401);
});

test('обмеження спроб входу: 5 на хвилину на акаунт', async () => {
  const c = new Client(env.base);
  const statuses: number[] = [];
  for (let i = 0; i < 7; i++) statuses.push((await c.post('/api/v1/auth/login', { email: 'brute-force@rodiva.local', password: `wrong-${i}-password` })).status);
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.equal(statuses[5], 429);
  const audit = await query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'auth.login_failed'");
  assert.ok(audit[0].n >= 5);
  // у журналі немає паролів
  const leaked = await query("SELECT count(*)::int AS n FROM audit_logs WHERE after_json::text LIKE '%wrong-1-password%'");
  assert.equal(leaked[0].n, 0);
});

test('CSRF: змінні запити без заголовка X-Requested-With і з чужого Origin відхиляються', async () => {
  const c = await login(env.base, 'student@rodiva.local');
  const noHeader = await c.req('POST', '/api/v1/auth/logout', {}, { csrf: false });
  assert.equal(noHeader.status, 403);
  const foreign = await c.req('POST', '/api/v1/notifications/read-all', {}, { headers: { Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal((await c.post('/api/v1/notifications/read-all')).status, 200);
});

test('заголовки безпеки й CSP без unsafe-inline для скриптів', async () => {
  const r = await fetch(env.base + '/');
  const csp = r.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self' 'sha256-/);
  assert.doesNotMatch(csp.split(';').find((d) => d.trim().startsWith('script-src')) ?? '', /unsafe-inline/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const api = await fetch(env.base + '/api/v1/meta');
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('сесії: список, віддалений вихід іншого пристрою, зміна пароля завершує інші сесії', async () => {
  const phone = await login(env.base, 'student2@rodiva.local');
  const laptop = await login(env.base, 'student2@rodiva.local');
  const list = await laptop.get('/api/v1/me/sessions');
  assert.ok(list.body.items.length >= 2);
  const other = list.body.items.find((s: any) => !s.current);
  assert.equal((await laptop.del(`/api/v1/me/sessions/${other.id}`)).status, 200);
  assert.equal((await phone.get('/api/v1/me')).status, 401);
  const phone2 = await login(env.base, 'student2@rodiva.local');
  const r = await laptop.post('/api/v1/me/password', { current_password: PASSWORD, new_password: 'Нове-поле-2027-ключ' });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.body.other_sessions_revoked >= 1);
  assert.equal((await phone2.get('/api/v1/me')).status, 401);
  assert.equal((await laptop.get('/api/v1/me')).status, 200);
});

test('адмін: зміна ролі завершує сесії користувача; власну роль понизити не можна; аудит лише для додавання', async () => {
  const admin = await login(env.base, 'admin@rodiva.local');
  const victim = await login(env.base, 'manager@rodiva.local');
  const r = await admin.patch(`/api/v1/admin/users/${env.s.users.manager}`, { role: 'agronomist' });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.body.sessions_revoked >= 1);
  assert.equal((await victim.get('/api/v1/me')).status, 401);
  const self = await admin.patch(`/api/v1/admin/users/${env.s.users.admin}`, { role: 'student' });
  assert.equal(self.status, 403);
  const st = await login(env.base, 'student@rodiva.local');
  assert.equal((await st.get('/api/v1/admin/users')).status, 403);
  const log = await admin.get('/api/v1/admin/audit?action=admin.role_change');
  assert.ok(log.body.items.some((a: any) => a.object_id === env.s.users.manager));
  await assert.rejects(query('UPDATE audit_logs SET action = $1', ['tamper']), /лише для додавання/);
  await assert.rejects(query('DELETE FROM audit_logs'), /лише для додавання/);
});

test('відновлення пароля: одноразове посилання від адміністратора', async () => {
  const admin = await login(env.base, 'admin@rodiva.local');
  const r = await admin.post(`/api/v1/admin/users/${env.s.users.teacher}/reset-link`);
  const token = new URL(r.body.link).searchParams.get('token')!;
  const c = new Client(env.base);
  assert.equal((await c.post('/api/v1/auth/reset/confirm', { token, password: 'Нова-гроза-2026-x' })).status, 200);
  assert.equal((await c.post('/api/v1/auth/reset/confirm', { token, password: 'Ще-один-пароль-2026' })).status, 422);
  await login(env.base, 'teacher@rodiva.local', 'Нова-гроза-2026-x');
  const req = await c.post('/api/v1/auth/reset/request', { email: 'nobody@rodiva.local' });
  assert.equal(req.status, 200);
});

test('права користувача: експорт власних даних і запит на видалення', async () => {
  const c = await login(env.base, 'student@rodiva.local');
  const ex = await c.get('/api/v1/me/export');
  assert.equal(ex.status, 200);
  assert.match(ex.headers.get('content-disposition') ?? '', /attachment/);
  assert.equal(ex.body.profile.email, 'student@rodiva.local');
  assert.ok(Array.isArray(ex.body.observations));
  assert.ok(!JSON.stringify(ex.body).includes('scrypt$'));
  assert.equal((await c.post('/api/v1/me/privacy-requests', { kind: 'deletion', note: 'Завершую навчання' })).status, 201);
  assert.equal((await c.post('/api/v1/me/privacy-requests', { kind: 'deletion' })).status, 409);
});

test('адміністратор створює користувача з паролем; людина входить, бачить позначку й змінює пароль на свій', async () => {
  const admin = await login(env.base, 'admin@rodiva.local');
  // пароль — будь-який від 4 символів
  assert.equal((await admin.post('/api/v1/admin/users', { email: 'oksana@college.example.org', display_name: 'Оксана Нова', role: 'teacher', password: 'abc' })).status, 422);
  const r = await admin.post('/api/v1/admin/users', { email: 'Oksana@College.example.org', display_name: 'Оксана Нова', role: 'teacher', password: '1234' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.setup_link, undefined, 'з паролем посилання не потрібне');
  assert.equal((await admin.post('/api/v1/admin/users', { email: 'oksana@college.example.org', display_name: 'Ще раз', role: 'student', password: '1234' })).status, 422, 'email зайнятий');
  const u = await login(env.base, 'oksana@college.example.org', '1234');
  const me = (await u.get('/api/v1/me')).body;
  assert.equal(me.user.role, 'teacher');
  assert.equal(me.user.password_default, true, 'пароль від адміністратора — RODIVA пропонує змінити');
  assert.equal(me.farms.length, 1);
  const ch = await u.post('/api/v1/me/password', { current_password: '1234', new_password: 'oksa' });
  assert.equal(ch.status, 200, ch.text);
  const again = await login(env.base, 'oksana@college.example.org', 'oksa');
  assert.equal((await again.get('/api/v1/me')).body.user.password_default, false);
  assert.equal((await new Client(env.base).post('/api/v1/auth/login', { email: 'oksana@college.example.org', password: '1234' })).status, 401);
  // адміністратор задає новий пароль: старий не діє, сесії завершено
  const sp = await admin.post(`/api/v1/admin/users/${r.body.user.id}/password`, { password: 'nova' });
  assert.equal(sp.status, 200, sp.text);
  assert.equal((await again.get('/api/v1/me')).status, 401, 'сесію завершено');
  assert.equal((await login(env.base, 'oksana@college.example.org', 'nova').then((c) => c.get('/api/v1/me'))).body.user.password_default, true);
  assert.equal((await admin.post(`/api/v1/admin/users/${r.body.user.id}/password`, { password: 'no' })).status, 422);
  const student = await login(env.base, 'student@rodiva.local');
  assert.equal((await student.post(`/api/v1/admin/users/${r.body.user.id}/password`, { password: 'hack' })).status, 403, 'лише адміністратор');
  // без пароля — як і раніше, одноразове посилання
  const link = await admin.post('/api/v1/admin/users', { email: 'linkonly@college.example.org', display_name: 'За посиланням', role: 'student' });
  assert.equal(link.status, 201, link.text);
  assert.match(link.body.setup_link, /reset\?token=/);
});
