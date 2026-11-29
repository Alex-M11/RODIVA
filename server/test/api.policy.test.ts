// Політика коледжу: мінімальна довжина пароля з налаштувань, тимчасове блокування акаунта після невдалих входів,
// реквізити захисту персональних даних у політиці конфіденційності.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_PASSWORD, Client, PASSWORD, login, query, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { mailOutbox } from '../src/modules/channels/email.js';

const waitMail = async (pred: (m: (typeof mailOutbox)[number]) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const m = mailOutbox.filter(pred);
    if (m.length) return m;
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
};

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

test('мінімальна довжина пароля: задає адміністратор (4–64), діє на зміну, створення й новий пароль від адміністратора', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const s0 = await a.get('/api/v1/admin/settings');
  assert.deepEqual(s0.body.password_policy, { min: 4, lockAttempts: 10, lockMinutes: 15, blockCommon: false });
  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { min: 3 } })).status, 422);
  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { min: 65 } })).status, 422);
  const t = await login(env.base, 'teacher@rodiva.local');
  assert.equal((await t.patch('/api/v1/admin/settings', { password_policy: { min: 4 } })).status, 403);

  const s1 = await a.patch('/api/v1/admin/settings', { password_policy: { min: 8 } });
  assert.equal(s1.status, 200, s1.text);
  assert.equal(s1.body.password_policy.min, 8);
  assert.equal((await new Client(env.base).get('/api/v1/setup/status')).body.password_min, 8, 'вікно входу/реєстрації знає вимогу');
  const log = await query<{ after_json: any }>("SELECT after_json FROM audit_logs WHERE action = 'settings.update' ORDER BY at DESC LIMIT 1");
  const logged = typeof log[0].after_json === 'string' ? JSON.parse(log[0].after_json) : log[0].after_json;
  assert.equal(logged.login_policy.min, 8, 'у журналі аудиту (ключ без «pass», щоб не приховувався)');

  const short = await t.post('/api/v1/me/password', { current_password: PASSWORD, new_password: '1234567' });
  assert.equal(short.status, 422);
  assert.match(short.body.error.message, /8/);
  assert.equal((await a.post('/api/v1/admin/users', { email: 'short@rodiva.local', display_name: 'Короткий Пароль', role: 'student', password: '1234' })).status, 422);
  const created = await a.post('/api/v1/admin/users', { email: 'long@rodiva.local', display_name: 'Довгий Пароль', role: 'student', password: '12345678' });
  assert.equal(created.status, 201, created.text);
  // чинні паролі коротші за нову вимогу не скидаються — людина входить як раніше
  assert.equal((await new Client(env.base).post('/api/v1/auth/login', { email: 'student@rodiva.local', password: PASSWORD })).status, 200);

  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { min: 4 } })).status, 200);
  assert.equal((await t.post('/api/v1/me/password', { current_password: PASSWORD, new_password: '4321' })).status, 200);
});

test('блокування після невдалих входів: правильний пароль теж не пускає; новий пароль від адміністратора знімає блокування', async () => {
  resetAllLimiters();
  const a = await login(env.base, 'admin@rodiva.local');
  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { lockAttempts: 3, lockMinutes: 5 } })).status, 200);
  const c = new Client(env.base);
  for (let i = 0; i < 3; i++) assert.equal((await c.post('/api/v1/auth/login', { email: 'agronomist@rodiva.local', password: 'не той' })).status, 401);
  const locked = await c.post('/api/v1/auth/login', { email: 'agronomist@rodiva.local', password: PASSWORD });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error.code, 'account_locked');
  assert.match(locked.body.error.message, /5 хв/);
  const audit = await query("SELECT 1 FROM audit_logs WHERE action = 'auth.account_locked'");
  assert.equal(audit.length, 1);
  // інші акаунти працюють
  assert.equal((await new Client(env.base).post('/api/v1/auth/login', { email: 'student@rodiva.local', password: PASSWORD })).status, 200);

  const [u] = await query<{ id: string }>("SELECT id FROM users WHERE email = 'agronomist@rodiva.local'");
  const set = await a.post(`/api/v1/admin/users/${u.id}/password`, { password: 'novyi-1' });
  assert.equal(set.status, 200, set.text);
  assert.equal((await c.post('/api/v1/auth/login', { email: 'agronomist@rodiva.local', password: 'novyi-1' })).status, 200);

  // 0 — не блокувати
  resetAllLimiters();
  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { lockAttempts: 0 } })).status, 200);
  const d = new Client(env.base);
  for (let i = 0; i < 4; i++) assert.equal((await d.post('/api/v1/auth/login', { email: 'student@rodiva.local', password: 'не той' })).status, 401);
  assert.equal((await d.post('/api/v1/auth/login', { email: 'student@rodiva.local', password: PASSWORD })).status, 200);
  assert.equal((await a.patch('/api/v1/admin/settings', { password_policy: { lockAttempts: 10, lockMinutes: 15 } })).status, 200);
});

test('реквізити захисту персональних даних: задає адміністратор, бачать усі (і без входу)', async () => {
  resetAllLimiters();
  const pub = new Client(env.base);
  const p0 = (await pub.get('/api/v1/setup/status')).body.privacy;
  assert.equal(p0.officer, null);

  const a = await login(env.base, 'admin@rodiva.local', ADMIN_PASSWORD);
  const r = await a.patch('/api/v1/admin/settings', { privacy: { controller: 'ВСП «Тестовий фаховий коледж»', officer: 'Іваненко І. І., заступник директора', contact: 'privacy@college.example, +380 44 000 00 00', retention: 'На час навчання та 1 рік після випуску' } });
  assert.equal(r.status, 200, r.text);
  const p1 = (await pub.get('/api/v1/setup/status')).body.privacy;
  assert.equal(p1.controller, 'ВСП «Тестовий фаховий коледж»');
  assert.equal(p1.officer, 'Іваненко І. І., заступник директора');
  assert.equal(p1.retention, 'На час навчання та 1 рік після випуску');
  assert.equal(p1.address, null);
  // порожнє значення прибирає поле
  assert.equal((await a.patch('/api/v1/admin/settings', { privacy: { officer: '  ' } })).status, 200);
  assert.equal((await pub.get('/api/v1/setup/status')).body.privacy.officer, null);
  assert.equal((await a.patch('/api/v1/admin/settings', { privacy: { contact: 'x'.repeat(301) } })).status, 422);
});

test('листи про доступ: адміністраторам — про новий запит, людині — про рішення; адміністратор може вимкнути', async () => {
  resetAllLimiters();
  mailOutbox.length = 0;
  const a = await login(env.base, 'admin@rodiva.local');
  const s0 = await a.get('/api/v1/admin/settings');
  assert.equal(s0.body.access_emails, true);
  assert.equal(s0.body.email_configured, false, 'у тестах SMTP не налаштовано — листи лише в черзі outbox');

  const pub = new Client(env.base);
  const req = await pub.post('/api/v1/auth/register', { email: 'olena@college.example', password: 'olena1', display_name: 'Олена Коваль', consent: true, note: 'Студентка 2 курсу' });
  assert.equal(req.status, 201, req.text);
  const toAdmins = await waitMail((m) => /запит на доступ — Олена Коваль/.test(m.subject));
  assert.ok(toAdmins.some((m) => m.to === 'admin@rodiva.local'), 'лист головному адміністраторові');
  assert.match(toAdmins[0].text, /olena@college\.example/);
  assert.match(toAdmins[0].text, /Студентка 2 курсу/);
  assert.match(toAdmins[0].text, /\/admin\?tab=users/);
  assert.ok(!toAdmins[0].text.includes('olena1'), 'пароль у листі не з’являється');

  const list = await a.get('/api/v1/admin/access-requests');
  const id = list.body.items.find((r: any) => r.email === 'olena@college.example').id;
  assert.equal((await a.post(`/api/v1/admin/access-requests/${id}/approve`, { role: 'student' })).status, 200);
  const ok = await waitMail((m) => m.to === 'olena@college.example' && /доступ підтверджено/.test(m.subject));
  assert.match(ok[0].text, /студент/i);

  await pub.post('/api/v1/auth/register', { email: 'spam@college.example', password: 'spam1', display_name: 'Невідомий', consent: true });
  const id2 = (await a.get('/api/v1/admin/access-requests')).body.items.find((r: any) => r.email === 'spam@college.example').id;
  assert.equal((await a.post(`/api/v1/admin/access-requests/${id2}/reject`, { note: 'Не навчається в коледжі' })).status, 200);
  const no = await waitMail((m) => m.to === 'spam@college.example' && /відхилено/.test(m.subject));
  assert.match(no[0].text, /Не навчається в коледжі/);

  // вимкнути листи адміністраторам
  const off = await a.patch('/api/v1/admin/settings', { access_emails: false });
  assert.equal(off.status, 200, off.text);
  assert.equal(off.body.access_emails, false);
  mailOutbox.length = 0;
  assert.equal((await pub.post('/api/v1/auth/register', { email: 'quiet@college.example', password: 'quiet1', display_name: 'Тихий Запит', consent: true })).status, 201);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(mailOutbox.filter((m) => /Тихий Запит/.test(m.subject)).length, 0);
  // сповіщення в RODIVA лишається (у «тихі години» воно чекає ранку, тому перевіряємо саму чергу)
  const n = await query("SELECT 1 FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = 'admin@rodiva.local' AND n.type = 'access_request' AND n.body LIKE '%Тихий Запит%'");
  assert.equal(n.length, 1);
});
