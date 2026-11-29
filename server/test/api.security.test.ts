// «Стан безпеки» й ланцюжок печаток журналу аудиту (HMAC-SHA256 з ключем з APP_SECRET):
// підробку, видалення, розрив і запис «заднім числом» видно; контрольний код фіксує історію поза сервером.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login, query, setup, type TestEnv } from './helpers.js';
import { config } from '../src/config.js';
import { usingMiniSql } from '../src/db/pool.js';
import { sealPending } from '../src/modules/audit/chain.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

const pg = () => !usingMiniSql();

test('стан безпеки — лише адміністратору; справжні перевірки цієї установки', async () => {
  assert.equal((await new Client(env.base).get('/api/v1/admin/security')).status, 401);
  const t = await login(env.base, 'teacher@rodiva.local');
  assert.equal((await t.get('/api/v1/admin/security')).status, 403);
  assert.equal((await t.post('/api/v1/admin/security/verify-audit')).status, 403);
  const a = await login(env.base, 'admin@rodiva.local');
  const s = await a.get('/api/v1/admin/security');
  assert.equal(s.status, 200, s.text);
  const by = Object.fromEntries(s.body.checks.map((c: any) => [c.id, c]));
  for (const id of ['secret', 'audit_chain', 'audit_immutable', 'mfa', 'transport', 'backups', 'logins', 'privacy', 'external', 'runtime']) assert.ok(by[id], `перевірка ${id}`);
  assert.equal(by.audit_immutable.level, 'ok', 'база відхиляє зміну журналу (перевірено спробою з відкатом)');
  assert.equal(by.audit_chain.level, 'warn', 'перевірку журналу ще не запускали');
  assert.equal(by.mfa.level, 'warn', 'адміністратор без двофакторного входу');
  assert.equal(by.secret.level, config.appSecret.length >= 32 ? 'ok' : 'fail');
  assert.equal(s.body.last_verify, null);
  // перевірка з відкатом нічого не змінила в журналі
  const n = await query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'auth.login'");
  assert.ok(n[0].n >= 2);
});

test('ланцюжок: усі записи запечатуються, перевірка без порушень, контрольний код збігається', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const r = await a.post('/api/v1/admin/security/verify-audit');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.ok, true, JSON.stringify(r.body.problems));
  assert.equal(r.body.unsealed, 0);
  assert.equal(r.body.sealed, r.body.total_logs);
  assert.ok(r.body.sealed > 10);
  assert.match(r.body.head.code, /^\d+-[0-9a-f]{12}$/);
  assert.deepEqual(r.body.counts, { modified: 0, deleted: 0, gap: 0, broken_link: 0, truncated: 0, other_key: 0, late: 0 });
  assert.equal(r.body.head_file, 'ok', 'остання печатка продубльована поза базою');

  const ok = await a.post('/api/v1/admin/security/check-code', { code: ` ${r.body.head.code.toUpperCase()} ` });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.found, ok.body.match], [true, true]);
  const [seq, h] = r.body.head.code.split('-');
  const wrong = await a.post('/api/v1/admin/security/check-code', { code: `${seq}-${h.startsWith('0') ? '1' : '0'}${h.slice(1)}` });
  assert.deepEqual([wrong.body.found, wrong.body.match], [true, false]);
  assert.equal((await a.post('/api/v1/admin/security/check-code', { code: '99999999-aaaaaaaaaaaa' })).body.found, false);
  assert.equal((await a.post('/api/v1/admin/security/check-code', { code: 'не код' })).status, 422);

  // нові дії запечатуються одразу після запиту
  await a.patch('/api/v1/admin/settings', { org_name: 'Коледж для перевірки печаток' });
  await sealPending();
  const last = await query("SELECT l.id, c.seq FROM audit_logs l LEFT JOIN audit_chain c ON c.log_id = l.id WHERE l.action = 'settings.update' ORDER BY l.id DESC LIMIT 1");
  assert.ok(last[0].seq, 'запис налаштувань запечатано');

  const st = await a.get('/api/v1/admin/security');
  const chain = st.body.checks.find((c: any) => c.id === 'audit_chain');
  assert.equal(chain.level, 'ok');
  assert.equal(st.body.last_verify.ok, true);
  // печатки теж лише для додавання
  await assert.rejects(query('UPDATE audit_chain SET hash = hash WHERE seq = 1'), /лише для додавання/);
  await assert.rejects(query('DELETE FROM audit_chain WHERE seq = 1'), /лише для додавання/);
});

test('запис «заднім числом» позначається, але ланцюжок не ламає', async () => {
  await query(`INSERT INTO audit_logs (at, action, object_type) VALUES (now() - interval '3 days', 'field.update', 'field')`);
  const a = await login(env.base, 'admin@rodiva.local');
  const r = await a.post('/api/v1/admin/security/verify-audit');
  assert.equal(r.body.ok, true);
  assert.equal(r.body.counts.late, 1);
  assert.equal(r.body.problems[0].kind, 'late');
  assert.equal(r.body.problems[0].action, 'field.update');
});

test('підробка, видалення й інший ключ — видно (PostgreSQL з вимкненим тригером)', { skip: !pg() && 'MiniSQL не дозволяє вимкнути тригери' }, async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const before = await a.post('/api/v1/admin/security/verify-audit');
  const code = before.body.head.code;
  assert.equal(before.body.head_file, 'ok');
  await sealPending();
  const victim = (await query("SELECT id FROM audit_logs WHERE action = 'auth.login' ORDER BY id LIMIT 1"))[0].id;
  // видаляємо саме той запис, яким закінчувалась історія на момент контрольного коду
  const gone = (await query('SELECT log_id AS id, seq FROM audit_chain WHERE seq = $1', [before.body.head.seq]))[0];

  await query('ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update');
  await query('ALTER TABLE audit_chain DISABLE TRIGGER audit_chain_no_update');
  try {
    await query(`UPDATE audit_logs SET actor_role = 'student' WHERE id = $1`, [victim]);
    // «замести сліди»: видалити запис разом з його печаткою
    await query('DELETE FROM audit_chain WHERE log_id = $1', [gone.id]);
    await query('DELETE FROM audit_logs WHERE id = $1', [gone.id]);
  } finally {
    await query('ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_no_update');
    await query('ALTER TABLE audit_chain ENABLE TRIGGER audit_chain_no_update');
  }
  const r = await a.post('/api/v1/admin/security/verify-audit');
  assert.equal(r.body.ok, false);
  assert.equal(r.body.counts.modified, 1);
  assert.equal(r.body.counts.gap, 1);
  assert.equal(r.body.counts.broken_link, 1);
  assert.ok(r.body.problems.some((p: any) => p.kind === 'modified' && p.log_id === Number(victim)));
  // записаний раніше контрольний код показує, що історію до нього переписано
  const c = await a.post('/api/v1/admin/security/check-code', { code });
  assert.deepEqual([c.body.found, c.body.match], [false, false]);

  const st = await a.get('/api/v1/admin/security');
  assert.equal(st.body.checks.find((x: any) => x.id === 'audit_chain').level, 'fail');

  // «зрізати хвіст»: прибрати останні записи разом з печатками — у базі ланцюжок цілий, але файл поза базою це бачить
  await sealPending();
  const tail = (await query('SELECT seq, log_id FROM audit_chain ORDER BY seq DESC LIMIT 2')).map((x: any) => x);
  await query('ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update');
  await query('ALTER TABLE audit_chain DISABLE TRIGGER audit_chain_no_update');
  try {
    for (const t of tail) {
      await query('DELETE FROM audit_chain WHERE seq = $1', [t.seq]);
      await query('DELETE FROM audit_logs WHERE id = $1', [t.log_id]);
    }
  } finally {
    await query('ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_no_update');
    await query('ALTER TABLE audit_chain ENABLE TRIGGER audit_chain_no_update');
  }
  const cut = await a.post('/api/v1/admin/security/verify-audit');
  assert.equal(cut.body.counts.truncated, 1, JSON.stringify(cut.body.problems.slice(0, 3)));
  assert.equal(cut.body.head_file, 'mismatch');
  assert.equal(cut.body.problems[0].kind, 'truncated');

  // APP_SECRET змінено — старі печатки «іншим ключем», а не «підробка»
  const saved = config.appSecret;
  config.appSecret = 'інший-секрет-'.padEnd(40, 'x');
  try {
    const o = await a.post('/api/v1/admin/security/verify-audit');
    assert.ok(o.body.counts.other_key > 10);
    assert.equal(o.body.ok, false);
  } finally {
    config.appSecret = saved;
  }
});
