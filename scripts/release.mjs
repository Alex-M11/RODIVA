#!/usr/bin/env node
// Архів для запуску «з коробки»: index.html (автономна версія — відкривається подвійним кліком, без сервера),
// вихідний код + зібраний dist/ + робочі залежності (pg) + лаунчери серверної версії (Node.js 22, якщо його немає,
// лаунчер завантажує сам у runtime/ — scripts/ensure-node.*):
// RODIVA-Windows.bat / RODIVA-macOS.command / RODIVA-Linux.sh.
//   npm run build && node scripts/release.mjs [шлях/до/архіву.zip]
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const out = path.resolve(process.argv[2] ?? path.join(root, '..', `rodiva-${pkg.version}.zip`));
if (!existsSync(path.join(root, 'dist', 'server', 'src', 'main.js')) || !existsSync(path.join(root, 'index.html'))) {
  console.error('Спершу зберіть застосунок: npm run build');
  process.exit(1);
}

const stage = path.join(os.tmpdir(), `rodiva-release-${process.pid}`);
const dst = path.join(stage, 'RODIVA');
rmSync(stage, { recursive: true, force: true });
mkdirSync(dst, { recursive: true });

const include = [
  'README.md', 'package.json', '.env.example', '.gitignore', '.node-version', '.dockerignore', 'docker-compose.yml', 'Dockerfile', 'render.yaml',
  'tsconfig.base.json', 'tsconfig.server.json', 'tsconfig.web.json', 'tsconfig.standalone.json',
  'index.html', 'SERVER-RODIVA.html', 'RODIVA-Windows.bat', 'RODIVA-macOS.command', 'RODIVA-Linux.sh',
  'RODIVA-Windows-LAN.bat', 'RODIVA-macOS-LAN.command', 'RODIVA-Linux-LAN.sh',
  'RODIVA-Windows-Backup.bat', 'RODIVA-macOS-Backup.command', 'RODIVA-Linux-Backup.sh',
  'config', 'docs', 'examples', 'scripts', 'server', 'shared', 'standalone', 'tools', 'web', 'dist'
];
for (const item of include) {
  const src = path.join(root, item);
  if (existsSync(src)) cpSync(src, path.join(dst, item), { recursive: true, filter: (p) => !p.endsWith('.map') });
}

// Робочі залежності (без devDependencies): pg і все, від чого він залежить
const seen = new Set();
function addDep(name) {
  if (seen.has(name)) return;
  const dir = path.join(root, 'node_modules', name);
  if (!existsSync(dir)) return;
  seen.add(name);
  cpSync(dir, path.join(dst, 'node_modules', name), { recursive: true });
  const p = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  for (const d of Object.keys(p.dependencies ?? {})) addDep(d);
}
for (const d of Object.keys(pkg.dependencies ?? {})) addDep(d);

for (const f of ['RODIVA-macOS.command', 'RODIVA-Linux.sh', 'RODIVA-macOS-LAN.command', 'RODIVA-Linux-LAN.sh', 'RODIVA-macOS-Backup.command', 'RODIVA-Linux-Backup.sh']) chmodSync(path.join(dst, f), 0o755);
rmSync(out, { force: true });
const r = spawnSync('zip', ['-qr', '-X', out, 'RODIVA'], { cwd: stage, stdio: 'inherit' });
if (r.status !== 0) {
  console.error('Не вдалося створити архів (потрібна утиліта zip). Готова папка:', dst);
  process.exit(1);
}
rmSync(stage, { recursive: true, force: true });
console.log(`Архів: ${out} · залежності: ${[...seen].join(', ')}`);
