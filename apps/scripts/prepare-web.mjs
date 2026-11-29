#!/usr/bin/env node
// Вебчастина застосунків RODIVA: автономна версія index.html (npm run build:standalone у корені проєкту)
// з невеликими доповненнями для кожної платформи.
//   apps/desktop/app/index.html — Windows, macOS, Linux (Electron): прапорець застосунку
//   apps/mobile/www/index.html  — Android, iOS (Capacitor): + apps/mobile/src/native.ts і native.css
// Версія застосунків береться з package.json у корені проєкту.
//
//   node apps/scripts/prepare-web.mjs [--desktop] [--mobile] [--skip-build]
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const apps = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(apps, '..');
const args = new Set(process.argv.slice(2));
const both = !args.has('--desktop') && !args.has('--mobile');
const want = { desktop: both || args.has('--desktop'), mobile: both || args.has('--mobile') };

if (!args.has('--skip-build')) {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts/build-standalone.mjs')], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const html = await fs.readFile(path.join(root, 'dist/standalone/index.html'), 'utf8');
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
if (!html.includes('</head>')) throw new Error('dist/standalone/index.html: немає </head> — шаблон автономної версії змінився?');

/** Вставити фрагмент наприкінці <head>: після стилів RODIVA, але до її скрипту (він у <body>, і в ньому теж трапляється «</head>»). */
function inject(fragment) {
  const i = html.indexOf('</head>');
  return `${html.slice(0, i)}${fragment}\n</head>${html.slice(i + '</head>'.length)}`;
}

/** Без «</script» і «<!--» у вбудованому тексті (як у scripts/build-standalone.mjs). */
function inlineSafe(js) {
  return js.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
}

async function syncVersion(file) {
  const p = JSON.parse(await fs.readFile(file, 'utf8'));
  if (p.version === pkg.version) return;
  p.version = pkg.version;
  await fs.writeFile(file, JSON.stringify(p, null, 2) + '\n');
  console.log(`${path.relative(root, file)}: версія ${pkg.version}`);
}

async function write(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  console.log(`${path.relative(root, file)} (${(Buffer.byteLength(text) / 1024).toFixed(0)} КБ)`);
}

if (want.desktop) {
  await syncVersion(path.join(apps, 'desktop/package.json'));
  await write(path.join(apps, 'desktop/app/index.html'), inject(`  <script>window.__RODIVA_APP__ = "desktop";</script>`));
}

if (want.mobile) {
  await syncVersion(path.join(apps, 'mobile/package.json'));
  const src = await fs.readFile(path.join(apps, 'mobile/src/native.ts'), 'utf8');
  const out = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true },
    fileName: 'native.ts',
    reportDiagnostics: true
  });
  if (out.diagnostics?.length) {
    for (const d of out.diagnostics) console.error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    process.exit(1);
  }
  const js = `(function () {\n"use strict";\n${out.outputText.replace(/\n\/\/# sourceMappingURL=.*$/, '')}\n})();`;
  const css = await fs.readFile(path.join(apps, 'mobile/src/native.css'), 'utf8');
  await write(path.join(apps, 'mobile/www/index.html'), inject(`  <style>${css}</style>\n  <script>${inlineSafe(js)}</script>`));
}
