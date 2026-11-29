// Хостинг без постійного диска (docs/DEPLOY.md): фото в базі, ключі Web Push у базі, підказка /healthz для index.html з диска.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { login, query, setup, type TestEnv } from './helpers.js';
import { config } from '../src/config.js';
import { ensureVapidKeys } from '../src/boot.js';
import { photosDir } from '../src/modules/photos/store.js';
import { encodePng } from '../src/modules/photos/png.js';
import { registerJob, runJobOnce } from '../src/jobs/runner.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  config.photoStorage = 'files';
  await env.close();
});

test('PHOTO_STORAGE=database: фото зберігається й видається з бази, файлів на диску немає', async () => {
  config.photoStorage = 'database';
  const s1 = await login(env.base, 'student@rodiva.local');
  const png = encodePng(40, 30, (x, y) => [x * 6, 120, y * 8]);
  const up = await s1.req('POST', `/api/v1/photos?field_id=${env.s.fieldIds.f3}`, undefined, { raw: png, headers: { 'Content-Type': 'image/png' } });
  assert.equal(up.status, 201, up.text);
  const row = (await query('SELECT storage_key FROM photos WHERE id = $1', [up.body.id]))[0];
  assert.equal((await query('SELECT count(*)::int AS n FROM photo_blobs WHERE storage_key = $1', [row.storage_key]))[0].n, 1);
  assert.ok(!existsSync(path.join(photosDir(), row.storage_key)), 'файл на диск не пишеться');
  const img = await fetch(`${env.base}/api/v1/photos/${up.body.id}`, { headers: { Cookie: s1.cookie } });
  assert.equal(img.status, 200);
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(png));
  // видалення прибирає й вміст
  assert.equal((await s1.req('DELETE', `/api/v1/photos/${up.body.id}`)).status, 200);
  assert.equal((await query('SELECT count(*)::int AS n FROM photo_blobs WHERE storage_key = $1', [row.storage_key]))[0].n, 0);
  // фото, збережені раніше на диск, після перемикання сховища теж відкриваються
  config.photoStorage = 'files';
  const up2 = await s1.req('POST', `/api/v1/photos?field_id=${env.s.fieldIds.f3}`, undefined, { raw: png, headers: { 'Content-Type': 'image/png' } });
  config.photoStorage = 'database';
  assert.equal((await fetch(`${env.base}/api/v1/photos/${up2.body.id}`, { headers: { Cookie: s1.cookie } })).status, 200);
  config.photoStorage = 'files';
});

test('ключі Web Push: створюються один раз і зберігаються в базі', async () => {
  const before = { pub: config.vapidPublicKey, priv: config.vapidPrivateKey };
  config.vapidPublicKey = '';
  config.vapidPrivateKey = '';
  await ensureVapidKeys();
  const first = config.vapidPublicKey;
  assert.ok(first.length > 40);
  config.vapidPublicKey = '';
  config.vapidPrivateKey = '';
  await ensureVapidKeys();
  assert.equal(config.vapidPublicKey, first, 'після перезапуску — ті самі ключі');
  config.vapidPublicKey = before.pub;
  config.vapidPrivateKey = before.priv;
});

test('/healthz доступний для сторінки-підказки, відкритої з диска (CORP cross-origin)', async () => {
  const r = await fetch(`${env.base}/healthz`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cross-origin-resource-policy'), 'cross-origin');
  const page = await fetch(`${env.base}/`);
  assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin');
  // вбудована підказка запуску дозволена CSP за хешем, без 'unsafe-inline'
  const csp = page.headers.get('content-security-policy') ?? '';
  assert.ok(!/script-src[^;]*unsafe-inline/.test(csp));
  assert.ok((csp.match(/'sha256-/g) ?? []).length >= 2);
});

test('production без надійного APP_SECRET не стартує (ключі двофакторного входу були б передбачуваними)', () => {
  const main = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.js');
  for (const secret of ['', 'short-secret', 'change-me-to-a-long-random-string']) {
    const envVars = { ...process.env, NODE_ENV: 'production', PORT: '0', DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', APP_SECRET: secret };
    const r = spawnSync(process.execPath, [main], { env: envVars, encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /APP_SECRET/);
  }
});

test('фонові завдання: розклад спільний через job_runs — повтор раніше за інтервал пропускається', async () => {
  let runs = 0;
  registerJob({ name: 'test.shared-schedule', every: 3600, run: async () => ({ n: ++runs }) });
  assert.deepEqual(await runJobOnce('test.shared-schedule', new Date(), { ifDue: true }), { n: 1 });
  // інший сервер (або перезапуск) не запускає його знову, доки не мине година
  assert.deepEqual(await runJobOnce('test.shared-schedule', new Date(), { ifDue: true }), { skipped: 'recent' });
  assert.deepEqual(await runJobOnce('test.shared-schedule', new Date(Date.now() + 3600_000), { ifDue: true }), { n: 2 });
  // ручний запуск (без ifDue) працює завжди
  assert.deepEqual(await runJobOnce('test.shared-schedule'), { n: 3 });
  const rows = await query("SELECT status FROM job_runs WHERE name = 'test.shared-schedule'");
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.status === 'ok'));
});
