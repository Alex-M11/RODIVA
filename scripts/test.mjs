#!/usr/bin/env node
// Запуск автотестів (node:test) по зібраних файлах dist/**/test/*.test.js.
//   --unit   лише модульні (shared + серверні без БД)
// Інтеграційні тести використовують TEST_DATABASE_URL (окрема база, очищується перед кожним файлом).
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const unitOnly = process.argv.includes('--unit');
const filter = process.argv.find((a) => a.startsWith('--only='))?.slice(7);

async function load(dir) {
  try {
    return (await fs.readdir(dir)).filter((f) => f.endsWith('.test.js')).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

// .env (лише для змінних, яких ще немає в середовищі)
try {
  const env = await fs.readFile(path.join(root, '.env'), 'utf8');
  for (const line of env.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
} catch {}

let files = [...(await load(path.join(root, 'dist', 'shared', 'test')))];
const serverTests = await load(path.join(root, 'dist', 'server', 'test'));
if (unitOnly) files.push(...serverTests.filter((f) => path.basename(f).startsWith('unit.')));
else files.push(...serverTests);
if (filter) files = files.filter((f) => f.includes(filter));

if (!unitOnly && !process.env.TEST_DATABASE_URL) {
  console.error('Не задано TEST_DATABASE_URL (див. .env.example). Для тестів без БД: npm run test:unit');
  process.exit(1);
}

const r = spawnSync(
  process.execPath,
  ['--test', '--test-concurrency=1', '--test-reporter=spec', ...files],
  { cwd: root, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'test', TZ: 'UTC' } }
);
process.exit(r.status ?? 1);
