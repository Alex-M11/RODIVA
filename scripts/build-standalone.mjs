#!/usr/bin/env node
// Збірка автономної версії: один файл index.html, який відкривається подвійним кліком без сервера.
// У файлі — клієнт (Preact, Leaflet), сервер API (той самий код, що й server/src) і вбудована база MiniSQL;
// модулі Node.js замінено браузерними відповідниками (standalone/src/shims). Результат:
//   index.html                      — у корені проєкту (головний файл для користувача)
//   dist/standalone/index.html      — копія для публікації
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p) => path.relative(root, p).split(path.sep).join('/');
const abs = (p) => path.join(root, p);

const ENTRY = abs('standalone/src/runtime.ts');

const SHIMS = {
  'node:crypto': 'standalone/src/shims/crypto.ts',
  crypto: 'standalone/src/shims/crypto.ts',
  'node:fs': 'standalone/src/shims/fs.ts',
  fs: 'standalone/src/shims/fs.ts',
  'node:path': 'standalone/src/shims/path.ts',
  path: 'standalone/src/shims/path.ts',
  'node:url': 'standalone/src/shims/url.ts',
  url: 'standalone/src/shims/url.ts',
  'node:zlib': 'standalone/src/shims/zlib.ts',
  'node:buffer': 'standalone/src/shims/buffer.ts',
  'node:http': 'standalone/src/shims/empty.ts',
  'node:https': 'standalone/src/shims/empty.ts',
  'node:net': 'standalone/src/shims/empty.ts',
  'node:tls': 'standalone/src/shims/empty.ts',
  'node:os': 'standalone/src/shims/empty.ts',
  'node:child_process': 'standalone/src/shims/empty.ts',
  pg: 'standalone/src/shims/pg.ts',
  preact: 'web/vendor/preact/src/index.js',
  'preact/hooks': 'web/vendor/preact/hooks/src/index.js',
  'preact/jsx-runtime': 'web/vendor/preact/jsx-runtime/src/index.js',
  leaflet: 'web/vendor/leaflet/src/Leaflet.js'
};

// Модулі, які в браузері замінюються іншою реалізацією з тим самим інтерфейсом
const OVERRIDES = {
  'server/src/modules/identity/passwords.ts': 'standalone/src/passwords.ts',
  'server/src/modules/identity/secretbox.ts': 'standalone/src/secretbox.ts'
};

const COMPILER = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022,
  jsx: ts.JsxEmit.ReactJSX,
  jsxImportSource: 'preact',
  esModuleInterop: true,
  isolatedModules: true,
  removeComments: true,
  useDefineForClassFields: true,
  allowJs: true
};

async function exists(p) {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

async function resolve(from, spec) {
  if (SHIMS[spec]) return abs(SHIMS[spec]);
  if (spec.startsWith('node:')) throw new Error(`Немає браузерної заміни для ${spec} (імпорт з ${rel(from)})`);
  if (!spec.startsWith('.')) throw new Error(`Невідомий пакет ${spec} (імпорт з ${rel(from)})`);
  const base = path.resolve(path.dirname(from), spec);
  const cands = [];
  if (/\.js$/.test(base)) cands.push(base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), base);
  else cands.push(base, base + '.ts', base + '.tsx', base + '.js', path.join(base, 'index.ts'), path.join(base, 'index.js'));
  for (const c of cands) {
    if (await exists(c)) {
      const o = OVERRIDES[rel(c)];
      return o ? abs(o) : c;
    }
  }
  throw new Error(`Не знайдено ${spec} (імпорт з ${rel(from)})`);
}

const REQ_RE = /\brequire\((["'])([^"']+)\1\)/g;

async function bundle() {
  const ids = new Map();
  const mods = [];
  const queue = [ENTRY];
  ids.set(ENTRY, 0);
  const diagnostics = [];
  while (queue.length) {
    const file = queue.shift();
    let src = await fs.readFile(file, 'utf8');
    src = src.replace(/\bimport\.meta\.url\b/g, '__meta_url');
    const out = ts.transpileModule(src, { compilerOptions: COMPILER, fileName: file, reportDiagnostics: true });
    for (const d of out.diagnostics ?? []) diagnostics.push(`${rel(file)}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
    let code = out.outputText.replace(/\n\/\/# sourceMappingURL=.*$/, '');
    const deps = {};
    for (const m of code.matchAll(REQ_RE)) {
      const spec = m[2];
      if (spec in deps) continue;
      const target = await resolve(file, spec);
      if (!ids.has(target)) {
        ids.set(target, ids.size);
        queue.push(target);
      }
      deps[spec] = ids.get(target);
    }
    const metaUrl = 'file:///rodiva/dist/' + rel(file).replace(/\.tsx?$/, '.js');
    mods[ids.get(file)] = { file: rel(file), code, deps, metaUrl };
  }
  if (diagnostics.length) {
    console.error('Помилки перетворення TypeScript:\n' + diagnostics.join('\n'));
    process.exit(1);
  }
  return mods;
}

async function vfs() {
  const dir = abs('server/src/db/migrations');
  const files = {};
  for (const f of (await fs.readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
    files[`/rodiva/dist/server/src/db/migrations/${f}`] = await fs.readFile(path.join(dir, f), 'utf8');
  }
  return files;
}

async function dataUri(file, mime) {
  return `data:${mime};base64,${(await fs.readFile(abs(file))).toString('base64')}`;
}

async function css() {
  let leaflet = await fs.readFile(abs('web/vendor/leaflet/leaflet.css'), 'utf8');
  for (const img of ['layers.png', 'layers-2x.png', 'marker-icon.png']) {
    leaflet = leaflet.split(`url(images/${img})`).join(`url(${await dataUri(`web/vendor/leaflet/images/${img}`, 'image/png')})`);
  }
  const app = await fs.readFile(abs('web/public/css/app.css'), 'utf8');
  if (/url\((?!data:|#)/.test(app)) throw new Error('app.css посилається на зовнішні файли — вбудуйте їх у збірку автономної версії');
  return `${leaflet}\n${app}`;
}

/** Безпечне вбудовування у <script>: без «</script» і «<!--» у тексті. */
function inlineSafe(js) {
  return js.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
}

const started = Date.now();
// перевірка типів браузерного середовища (shims, міст fetch, збереження)
{
  const r = spawnSync(process.execPath, [abs('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.standalone.json'], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('Помилки TypeScript в автономній версії. Збірку зупинено.');
    process.exit(r.status ?? 1);
  }
}
const mods = await bundle();
const files = await vfs();
const pkg = JSON.parse(await fs.readFile(abs('package.json'), 'utf8'));

const body = mods
  .map((m, i) => `/* ${m.file} */\n${i}: [function (module, exports, require, __meta_url) {\n${m.code}\n}, ${JSON.stringify(m.deps)}, ${JSON.stringify(m.metaUrl)}]`)
  .join(',\n');
const hash = createHash('sha256').update(body).update(JSON.stringify(files)).digest('hex').slice(0, 12);
const build = `${pkg.version}-${hash}`;

const script = `(function () {
"use strict";
var __RODIVA_BUILD__ = ${JSON.stringify(build)};
globalThis.__RODIVA_VFS__ = ${JSON.stringify(files)};
var __mods = {
${body}
};
var __cache = {};
function __load(id) {
  var c = __cache[id];
  if (c) return c.exports;
  var m = { exports: {} };
  __cache[id] = m;
  var def = __mods[id];
  def[0].call(m.exports, m, m.exports, function (spec) {
    var t = def[1][spec];
    if (t === undefined) throw new Error("RODIVA: модуль не знайдено: " + spec);
    return __load(t);
  }, def[2]);
  return m.exports;
}
__load(0);
})();
`;

const icon = await dataUri('web/public/icons/icon.svg', 'image/svg+xml');
let html = await fs.readFile(abs('standalone/index.template.html'), 'utf8');
const fill = { BUILD: build, ICON: icon, CSS: await css(), SCRIPT: inlineSafe(script), VERSION: pkg.version };
html = html.replace(/\{\{(\w+)\}\}/g, (all, k) => (k in fill ? fill[k] : all));

await fs.mkdir(abs('dist/standalone'), { recursive: true });
await fs.writeFile(abs('dist/standalone/index.html'), html);
await fs.writeFile(abs('index.html'), html);

// Онлайн-перегляд: та сама сторінка для вбудовування в інший сайт (навчальна платформа, портфоліо), який сам
// додає <!doctype>, <html>, <head>, <body>. Прапорець __RODIVA_PREVIEW__ пояснює обмеження такого сайту
// (немає завантажень, друку, мікрофона, мережі) повідомленнями замість мовчазних збоїв.
const stripLast = (s, tag) => {
  const i = s.toLowerCase().lastIndexOf(tag);
  return i < 0 ? s : s.slice(0, i) + s.slice(i + tag.length);
};
let preview = html
  .replace(/^<!doctype html>\s*/i, '')
  .replace(/<html[^>]*>\s*/i, '')
  .replace(/<head>\s*/i, '')
  .replace(/\s*<meta charset="utf-8">/i, '')
  .replace(/\s*<meta name="viewport"[^>]*>/i, '')
  .replace(/<title>[^<]*<\/title>/, '<title>RODIVA</title>\n  <script>window.__RODIVA_PREVIEW__ = true; document.documentElement.lang = "uk";</script>');
preview = preview.replace(/<\/head>\s*<body[^>]*>/i, '');
preview = stripLast(stripLast(preview, '</html>'), '</body>');
await fs.writeFile(abs('dist/standalone/preview.html'), preview.trimStart());
const kb = (Buffer.byteLength(html) / 1024).toFixed(0);
console.log(`Автономна версія: index.html (${kb} КБ, модулів ${mods.length}, збірка ${build}) за ${((Date.now() - started) / 1000).toFixed(1)} с`);
