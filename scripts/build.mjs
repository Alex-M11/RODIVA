#!/usr/bin/env node
// Збірка: TypeScript (сервер + спільна логіка) → dist/, клієнт → dist/public/js,
// статичні файли та вендоринг → dist/public, перелік файлів для service worker.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const pub = path.join(dist, 'public');
const tscBin = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');

function tsc(project) {
  const r = spawnSync(process.execPath, [tscBin, '-p', project], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`\nПомилки TypeScript у ${project}. Збірку зупинено.`);
    process.exit(r.status ?? 1);
  }
}

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else await fs.copyFile(s, d);
  }
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p, base)));
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

const started = Date.now();
await fs.rm(path.join(dist, 'server'), { recursive: true, force: true });
await fs.rm(path.join(dist, 'shared'), { recursive: true, force: true });
await fs.rm(pub, { recursive: true, force: true });

tsc('tsconfig.server.json');
tsc('tsconfig.web.json');

// Сервер: SQL-міграції поруч зі скомпільованим кодом.
await copyDir(path.join(root, 'server', 'src', 'db', 'migrations'), path.join(dist, 'server', 'src', 'db', 'migrations'));
// Сервер очікує ESM.
await fs.writeFile(path.join(dist, 'package.json'), JSON.stringify({ type: 'module' }, null, 2));

// Клієнт: статичні файли + вендоринг.
await copyDir(path.join(root, 'web', 'public'), pub);
await copyDir(path.join(root, 'web', 'vendor'), path.join(pub, 'vendor'));
// Декларації типів у вендорингу клієнту не потрібні.
for (const f of await listFiles(path.join(pub, 'vendor'))) {
  if (f.endsWith('.d.ts')) await fs.rm(path.join(pub, 'vendor', f));
}

// Service worker: список файлів оболонки й версія збірки.
const files = (await listFiles(pub))
  .filter((f) => !f.endsWith('.map') && f !== 'sw.js' && !f.startsWith('screenshots/'))
  .sort();
const hash = createHash('sha256');
for (const f of files) hash.update(f).update(await fs.readFile(path.join(pub, f)));
const version = hash.digest('hex').slice(0, 12);
const swPath = path.join(pub, 'sw.js');
let sw = await fs.readFile(swPath, 'utf8');
sw = sw
  .replace("'__BUILD_VERSION__'", JSON.stringify(version))
  .replace('/*__PRECACHE__*/[]', JSON.stringify(['/', ...files.filter((f) => f !== 'index.html').map((f) => '/' + f)]));
await fs.writeFile(swPath, sw);
await fs.writeFile(path.join(pub, 'build.json'), JSON.stringify({ version, builtAt: new Date().toISOString() }));

// SERVER-RODIVA.html у корені: як запустити серверну версію (та сама підказка, що в index.html збірки)
const indexSrc = await fs.readFile(path.join(root, 'web', 'public', 'index.html'), 'utf8');
const help = /<script id="rodiva-start-help"[^>]*>([\s\S]*?)<\/script>/.exec(indexSrc);
await fs.rm(path.join(root, 'START-RODIVA.html'), { force: true });
if (help) {
  await fs.writeFile(
    path.join(root, 'SERVER-RODIVA.html'),
    `<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>RODIVA — запуск на комп’ютері коледжу</title>
  <!-- Згенеровано scripts/build.mjs з web/public/index.html — не редагуйте вручну -->
</head>
<body>
  <div id="app"><p style="padding:16px">Запуск RODIVA: двічі клацніть RODIVA-Windows.bat (Windows), RODIVA-macOS.command (macOS) або RODIVA-Linux.sh (Linux); для телефонів у мережі — файли з -LAN. Спробувати без встановлення — index.html.</p></div>
  <script id="rodiva-start-help" data-icon="web/public/icons/icon.svg">${help[1]}</script>
</body>
</html>
`
  );
}

// Автономна версія: index.html у корені (працює без сервера)
if (!process.argv.includes('--no-standalone')) {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'build-standalone.mjs')], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

console.log(`Збірка готова за ${((Date.now() - started) / 1000).toFixed(1)} с · версія оболонки ${version} · файлів клієнта: ${files.length}`);
