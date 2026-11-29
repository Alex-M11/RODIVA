// Імпорт користувачів зі списку: попередній перегляд, створення акаунтів, паролі, групи, помилки рядків.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login, query, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

const row = (line: number, email: string, display_name: string, role = '', password = '', group = '') => ({ line, email, display_name, role, password, group });

test('імпорт: лише адміністратор; попередній перегляд нічого не створює й не показує паролів', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  assert.equal((await t.post('/api/v1/admin/users/import', { rows: [row(2, 'x@college.example', 'Ікс Ігрек')], default_role: 'student', dry_run: true })).status, 403);
  const a = await login(env.base, 'admin@rodiva.local');
  const rows = [
    row(2, 'Olena@College.Example', 'Коваль Олена', '', '', 'АГ-31 (демо)'),
    row(3, 'petro@college.example', 'Мельник Петро', 'студент', '1234', 'demo2026'),
    row(4, 'iryna@college.example', 'Бондар Ірина', 'викладачка', '', 'АГ-31 (демо)'),
    row(5, 'student@rodiva.local', 'Вже Є'),
    row(6, 'petro@college.example', 'Двійник Петра'),
    row(7, 'не-email', 'Без Пошти'),
    row(8, 'dir@college.example', 'Директор', 'директор'),
    row(9, 'short@college.example', 'Короткий', '', '12'),
    row(10, 'nogroup@college.example', 'Без Групи', '', '', 'АГ-99'),
    row(11, 'n@college.example', 'Я')
  ];
  const p = await a.post('/api/v1/admin/users/import', { rows, default_role: 'student', dry_run: true });
  assert.equal(p.status, 200, p.text);
  assert.deepEqual(p.body.summary, { create: 3, exists: 1, error: 6 });
  const by = (line: number) => p.body.items.find((i: any) => i.line === line);
  assert.equal(by(2).group_name, 'АГ-31 (демо)');
  assert.equal(by(3).group_name, 'АГ-31 (демо)', 'група за кодом без огляду на регістр');
  assert.equal(by(4).role, 'teacher');
  assert.match(by(4).message, /лише для студентів/);
  assert.equal(by(5).status, 'exists');
  assert.match(by(6).message, /вище у файлі/);
  assert.match(by(7).message, /Email/);
  assert.match(by(8).message, /Невідома роль/);
  assert.match(by(9).message, /4/);
  assert.match(by(10).message, /не знайдено/);
  assert.match(by(11).message, /Ім’я/);
  assert.ok(!JSON.stringify(p.body).includes('1234'), 'паролі в попередньому перегляді не повертаються');
  assert.equal((await query("SELECT 1 FROM users WHERE email LIKE '%@college.example'")).length, 0);
});

test('імпорт: створює правильні рядки, придумує паролі, додає до групи; люди входять і можуть змінити пароль', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const rows = [
    row(2, 'olena@college.example', 'Коваль Олена', '', '', 'АГ-31 (демо)'),
    row(3, 'petro@college.example', 'Мельник Петро', 'студент', '1234'),
    row(4, 'iryna@college.example', 'Бондар Ірина', 'викладач'),
    row(5, 'bad', 'Помилковий Рядок')
  ];
  const r = await a.post('/api/v1/admin/users/import', { rows, default_role: 'student', must_change: true });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.summary, { create: 3, exists: 0, error: 1 });
  const olena = r.body.items.find((i: any) => i.email === 'olena@college.example');
  assert.equal(olena.generated, true);
  assert.match(olena.password, /^[a-z2-9]{8}$/);
  const petro = r.body.items.find((i: any) => i.email === 'petro@college.example');
  assert.deepEqual([petro.password, petro.generated], ['1234', false]);
  assert.equal(r.body.items.find((i: any) => i.line === 5).password, undefined);

  const users = await query<{ email: string; role: string; password_is_default: boolean; password_must_change: boolean }>("SELECT email, role, password_is_default, password_must_change FROM users WHERE email LIKE '%@college.example' ORDER BY email");
  assert.deepEqual(users.map((u) => [u.email, u.role, Boolean(u.password_is_default), Boolean(u.password_must_change)]), [
    ['iryna@college.example', 'teacher', true, true],
    ['olena@college.example', 'student', true, true],
    ['petro@college.example', 'student', true, true]
  ]);
  const inGroup = await query("SELECT 1 FROM group_members gm JOIN users u ON u.id = gm.user_id JOIN groups g ON g.id = gm.group_id WHERE u.email = 'olena@college.example' AND g.join_code = 'DEMO2026'");
  assert.equal(inGroup.length, 1);
  const logged = await query<{ after_json: any }>("SELECT after_json FROM audit_logs WHERE action = 'admin.users_import'");
  assert.equal(logged.length, 1);
  assert.ok(!JSON.stringify(logged[0].after_json).includes(olena.password), 'паролів у журналі аудиту немає');

  // вхід з виданим паролем → RODIVA просить змінити пароль → новий пароль працює
  const o = new Client(env.base);
  assert.equal((await o.post('/api/v1/auth/login', { email: 'olena@college.example', password: olena.password })).status, 200);
  assert.equal((await o.get('/api/v1/fields')).status, 403, 'до зміни пароля — лише сторінка зміни пароля');
  assert.equal((await o.post('/api/v1/me/password', { current_password: olena.password, new_password: 'olena-own' })).status, 200);

  // повторний імпорт того самого файлу — нічого нового
  const again = await a.post('/api/v1/admin/users/import', { rows, default_role: 'student' });
  assert.deepEqual(again.body.summary, { create: 0, exists: 3, error: 1 });
});

test('шаблон списку: Excel і CSV лише для адміністратора', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const x = await fetch(`${env.base}/api/v1/admin/users/import-template`, { headers: { Cookie: a.cookie } });
  assert.equal(x.status, 200);
  assert.match(x.headers.get('content-type')!, /spreadsheetml/);
  const buf = Buffer.from(await x.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  const c = await a.get('/api/v1/admin/users/import-template?format=csv');
  assert.match(c.text, /^\uFEFF?Email;Ім’я;Роль;Пароль;Група\r\n/);
  const s = await login(env.base, 'student@rodiva.local');
  assert.equal((await s.get('/api/v1/admin/users/import-template')).status, 403);
});
