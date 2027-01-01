// Знахідки зовнішнього аудиту (листопад 2026): повторні події лише свого запису, відомі й незмінені паролі,
// демо-адміністратор на сервері, посторінкова синхронізація, копії поза комп’ютером лише зашифровані.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ADMIN_PASSWORD, Client, PASSWORD, login, query, setup, type TestEnv } from './helpers.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { SYNC_PAGE } from '../src/modules/sync/sync.routes.js';
import { isPublishedPassword } from '../../shared/src/validation.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

test('№1 повторна подія: чужий client_event_id не віддає чужого запису (спостереження, факти, розрахунки)', async () => {
  resetAllLimiters();
  const s1 = await login(env.base, 'student@rodiva.local');
  const ag = await login(env.base, 'agronomist@rodiva.local');
  const ev = randomUUID();
  const obs = { client_event_id: ev, field_id: env.s.fieldIds.f3, category: 'other', description: 'Секретна примітка агронома', observed_at: new Date().toISOString() };
  const own = await ag.post('/api/v1/observations', obs);
  assert.equal(own.status, 201, own.text);
  // той самий автор — дублікат, свій запис
  const again = await ag.post('/api/v1/observations', obs);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  // інший користувач з тим самим ідентифікатором — відмова без даних
  const steal = await s1.post('/api/v1/observations', { ...obs, description: 'Спроба перехопити' });
  assert.equal(steal.status, 409);
  assert.ok(!steal.text.includes('Секретна примітка'), 'чужий запис не повертається');
  // калькулятор: те саме
  const cev = randomUUID();
  const calcBody = { calculator: 'field_germination', inputs: { plantsM2: 400, seedsM2: 500 }, save: true, title: 'Моя схожість', client_event_id: cev };
  const c1 = await ag.post('/api/v1/calculations', calcBody);
  assert.ok([200, 201].includes(c1.status), c1.text);
  const c2 = await s1.post('/api/v1/calculations', calcBody);
  assert.equal(c2.status, 409, c2.text);
  assert.ok(!c2.text.includes('Моя схожість'));
});

test('№1 повторна подія: автор, якого зняли з поля, свого дубліката теж не отримує (404)', async () => {
  resetAllLimiters();
  const s1 = await login(env.base, 'student@rodiva.local');
  const ev = randomUUID();
  const body = { client_event_id: ev, field_id: env.s.fieldIds.f3, category: 'other', description: 'Запис до зняття з поля', observed_at: new Date().toISOString() };
  assert.equal((await s1.post('/api/v1/observations', body)).status, 201);
  await query('DELETE FROM field_assignments WHERE field_id = $1 AND user_id = $2', [env.s.fieldIds.f3, env.s.users.student]);
  try {
    const again = await s1.post('/api/v1/observations', body);
    assert.equal(again.status, 404, again.text);
    assert.ok(!again.text.includes('Запис до зняття'));
  } finally {
    await query('INSERT INTO field_assignments (field_id, user_id, assigned_by) VALUES ($1, $2, $3)', [env.s.fieldIds.f3, env.s.users.student, env.s.users.teacher]);
  }
});

test('№2 паролі: не можна «змінити» на той самий чи на опублікований; демо на сервері вимагає зміни', async () => {
  resetAllLimiters();
  assert.ok(isPublishedPassword('Pole-2026-ADMIN') && isPublishedPassword(' pole-2026-demo '));
  const t = await login(env.base, 'teacher@rodiva.local');
  // стандартний демо-пароль сам є опублікованим — спершу власний пароль, потім спроба «змінити» на нього ж
  assert.equal((await t.post('/api/v1/me/password', { current_password: PASSWORD, new_password: 'vykladach-7' })).status, 200);
  const same = await t.post('/api/v1/me/password', { current_password: 'vykladach-7', new_password: 'vykladach-7' });
  assert.equal(same.status, 422);
  assert.match(same.body.error.message, /відрізнятися/);
  const pub = await t.post('/api/v1/me/password', { current_password: 'vykladach-7', new_password: 'Pole-2026-ADMIN' });
  assert.equal(pub.status, 422);
  assert.match(pub.body.error.message, /опубліковано/);
  const a = await login(env.base, 'admin@rodiva.local', ADMIN_PASSWORD);
  assert.equal((await a.post('/api/v1/admin/users', { email: 'x1@college.example', display_name: 'Ікс Перший', role: 'student', password: 'Pole-2026-demo' })).status, 422);
});

test('№8 синхронізація: велика видача — сторінками з next, без пропусків і повторів', async () => {
  resetAllLimiters();
  const ag = await login(env.base, 'agronomist@rodiva.local');
  for (let i = 0; i < 7; i++) {
    const r = await ag.post('/api/v1/observations', { field_id: env.s.fieldIds.f2, category: 'other', description: `Сторінка ${i}`, observed_at: new Date().toISOString() });
    assert.equal(r.status, 201, r.text);
  }
  const prev = { ...SYNC_PAGE };
  Object.assign(SYNC_PAGE, { observations: 3, operations: 3, calendar_events: 3 });
  try {
    const seen = new Set<string>();
    let body = (await ag.post('/api/v1/sync/pull', {})).body;
    let pages = 1;
    for (const o of body.observations) seen.add(o.id);
    const first = body;
    while (body.has_more) {
      assert.ok(body.next, 'є продовження');
      assert.equal(body.cursor, first.next.since, 'курсор не зсувається, доки не видано все');
      body = (await ag.post('/api/v1/sync/pull', body.next)).body;
      for (const o of body.observations) {
        assert.ok(!seen.has(o.id), 'без повторів');
        seen.add(o.id);
      }
      pages++;
    }
    assert.ok(pages > 1, 'було кілька сторінок');
    const total = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM observations o WHERE o.status <> 'draft' OR o.created_by = (SELECT id FROM users WHERE email = 'agronomist@rodiva.local')"
    );
    assert.ok(seen.size >= 7 && seen.size <= total[0].n, `отримано ${seen.size}`);
    const next = (await ag.post('/api/v1/sync/pull', { since: body.cursor })).body;
    assert.equal(next.observations.length, 0, 'після повної видачі — нових змін немає');
  } finally {
    Object.assign(SYNC_PAGE, prev);
  }
});

test('№4 копія поза комп’ютером: без пароля (≥ 12 символів) не створюється', async () => {
  const { offsiteCopy } = await import(pathToFileURL(path.join(process.cwd(), 'scripts/backup-lib.mjs')).href);
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'rodiva-offsite-'));
  try {
    await assert.rejects(offsiteCopy({ snapshotFile: path.join(dir, 'x.rodiva-snapshot'), dir, password: null, entries: [], meta: {} }), /лише зашифрована/);
    await assert.rejects(offsiteCopy({ snapshotFile: path.join(dir, 'x.rodiva-snapshot'), dir, password: 'short', entries: [], meta: {} }), /лише зашифрована/);
    assert.deepEqual(await fs.readdir(dir), [], 'нічого не записано');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
