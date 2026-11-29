#!/usr/bin/env node
// Режим розробки: перезбірка при змінах у shared/, server/, web/ і перезапуск сервера.
import { spawn, spawnSync } from 'node:child_process';
import { watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server = null;
let timer = null;

function build() {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit' });
  return r.status === 0;
}

function restart() {
  if (server) server.kill();
  server = spawn(process.execPath, [path.join(root, 'dist', 'server', 'src', 'main.js')], { cwd: root, stdio: 'inherit' });
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (build()) restart();
  }, 300);
}

if (build()) restart();
for (const dir of ['shared', 'server', 'web']) {
  watch(path.join(root, dir), { recursive: true }, (_e, file) => {
    if (file && !String(file).includes('vendor')) schedule();
  });
}
console.log('Режим розробки: стежу за змінами в shared/, server/, web/ …');
