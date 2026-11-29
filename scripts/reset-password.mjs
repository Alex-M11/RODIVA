#!/usr/bin/env node
// Одноразове посилання для зміни пароля з командного рядка — коли єдиний адміністратор забув пароль.
// Запускайте в папці RODIVA, поки RODIVA працює (вікно лаунчера відкрите):
//   node scripts/reset-password.mjs admin@college.example.org
// База: DATABASE_URL із середовища/.env або вбудована база лаунчера (storage/local-launch.json).
// Посилання діє 60 хвилин і спрацьовує один раз; дія записується в журнал аудиту.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const email = (process.argv[2] ?? '').trim().toLowerCase();
if (!/^\S+@\S+\.\S+$/.test(email)) {
  console.error('Вкажіть email акаунта: node scripts/reset-password.mjs admin@college.example.org');
  process.exit(1);
}
let state = {};
try {
  state = JSON.parse(readFileSync(path.join(ROOT, 'storage', 'local-launch.json'), 'utf8'));
} catch {
  /* не лаунчер */
}
if (!process.env.DATABASE_URL) {
  if (state.dbPassword && state.dbPort) {
    process.env.DATABASE_URL = `postgres://rodiva:${encodeURIComponent(state.dbPassword)}@127.0.0.1:${state.dbPort}/rodiva`;
  } else if (existsSync(path.join(ROOT, '.env'))) {
    const m = readFileSync(path.join(ROOT, '.env'), 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.+)$/m);
    if (m) process.env.DATABASE_URL = m[1].trim().replace(/^['"]|['"]$/g, '');
  }
}
if (!process.env.DATABASE_URL) {
  console.error('Не знайдено базу RODIVA. Запустіть RODIVA (вікно лаунчера) і спробуйте ще раз.');
  process.exit(1);
}
const dist = (p) => pathToFileURL(path.join(ROOT, 'dist', 'server', 'src', ...p.split('/'))).href;
const { one, closePool } = await import(dist('db/pool.js'));
const { createResetToken } = await import(dist('modules/identity/auth.routes.js'));
const { audit } = await import(dist('modules/audit/audit.js'));
try {
  const u = await one('SELECT id, role, status FROM users WHERE lower(email) = $1', [email]);
  if (!u) {
    console.error(`Акаунт ${email} не знайдено.`);
    process.exitCode = 1;
  } else {
    const token = await createResetToken(undefined, u.id, null, 60);
    await audit(undefined, null, { action: 'auth.reset_link_cli', objectType: 'user', objectId: u.id, after: { via: 'scripts/reset-password.mjs' } }, null);
    const base = (process.env.PUBLIC_URL || `http://localhost:${state.appPort ?? 8080}`).replace(/\/$/, '');
    console.log(`\nПосилання для зміни пароля (${email}, діє 60 хвилин, одноразове):\n\n  ${base}/reset?token=${encodeURIComponent(token)}\n`);
    if (u.status && u.status !== 'active') console.log(`Увага: акаунт має статус «${u.status}» — після зміни пароля адміністратор має його активувати.`);
  }
} catch (e) {
  console.error('Не вдалося підключитися до бази RODIVA — переконайтеся, що вікно RODIVA відкрите.', e.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
