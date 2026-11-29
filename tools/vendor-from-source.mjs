#!/usr/bin/env node
// Вендоринг Preact і Leaflet з вихідних кодів (git-теги) у web/vendor як нативні ES-модулі.
// Навіщо: у середовищі без доступу до npm-реєстру проєкт однаково збирається, а клієнт
// працює без CDN і без збирача (importmap у index.html).
//
// Використання:
//   node tools/vendor-from-source.mjs --preact ../src/preact --leaflet ../src/leaflet
// Очікувані версії: Preact 10.26.4 (тег 10.26.4), Leaflet 1.9.4 (тег v1.9.4).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
    return acc;
  }, [])
);

const preactSrc = path.resolve(args.preact ?? process.env.PREACT_SRC ?? '../src/preact');
const leafletSrc = path.resolve(args.leaflet ?? process.env.LEAFLET_SRC ?? '../src/leaflet');
const outRoot = path.join(root, 'web', 'vendor');

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

/** Додає розширення .js до відносних імпортів без розширення (браузер вимагає повний шлях). */
async function rewriteSpecifiers(code, fileDir) {
  const re = /(\bfrom\s*|\bimport\s*|\bexport\s*\*\s*from\s*)(['"])(\.{1,2}\/[^'"]+)\2/g;
  const replacements = [];
  for (const m of code.matchAll(re)) {
    const spec = m[3];
    if (/\.(js|mjs|json|css)$/.test(spec)) continue;
    let resolved = spec + '.js';
    if (!(await exists(path.join(fileDir, resolved)))) {
      if (await exists(path.join(fileDir, spec, 'index.js'))) resolved = spec + '/index.js';
    }
    replacements.push([m.index, m[0].length, m[1] + m[2] + resolved + m[2]]);
  }
  let out = code;
  for (const [idx, len, rep] of replacements.reverse()) {
    out = out.slice(0, idx) + rep + out.slice(idx + len);
  }
  return out;
}

async function copyTree(srcDir, dstDir, { filter = () => true, transform } = {}) {
  await fs.mkdir(dstDir, { recursive: true });
  for (const entry of await fs.readdir(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyTree(s, d, { filter, transform });
    } else if (filter(s)) {
      if (transform && s.endsWith('.js')) {
        const code = await fs.readFile(s, 'utf8');
        await fs.writeFile(d, await transform(code, path.dirname(s), s));
      } else {
        await fs.copyFile(s, d);
      }
    }
  }
}

async function vendorPreact() {
  const pkg = JSON.parse(await fs.readFile(path.join(preactSrc, 'package.json'), 'utf8'));
  const out = path.join(outRoot, 'preact');
  await fs.rm(out, { recursive: true, force: true });
  const jsOrDts = (p) => p.endsWith('.js') || p.endsWith('.d.ts');
  for (const sub of ['src', 'hooks/src', 'jsx-runtime/src']) {
    await copyTree(path.join(preactSrc, sub), path.join(out, sub), {
      filter: (p) => jsOrDts(p) && !p.endsWith('cjs.js'),
      transform: (code, dir) => rewriteSpecifiers(code, dir)
    });
  }
  await fs.copyFile(path.join(preactSrc, 'LICENSE'), path.join(out, 'LICENSE'));
  await fs.writeFile(path.join(out, 'VERSION'), `preact ${pkg.version} (з вихідних кодів, без мініфікації)\n`);
  return pkg.version;
}

async function vendorLeaflet() {
  const pkg = JSON.parse(await fs.readFile(path.join(leafletSrc, 'package.json'), 'utf8'));
  const out = path.join(outRoot, 'leaflet');
  await fs.rm(out, { recursive: true, force: true });
  await copyTree(path.join(leafletSrc, 'src'), path.join(out, 'src'), {
    filter: (p) => p.endsWith('.js'),
    transform: async (code, dir) => {
      const fixed = code.replace(
        /import\s*\{\s*version\s*\}\s*from\s*['"]\.\.\/package\.json['"];?/,
        `const version = ${JSON.stringify(pkg.version)};`
      );
      return rewriteSpecifiers(fixed, dir);
    }
  });
  await fs.copyFile(path.join(leafletSrc, 'dist', 'leaflet.css'), path.join(out, 'leaflet.css'));
  await copyTree(path.join(leafletSrc, 'dist', 'images'), path.join(out, 'images'));
  await fs.copyFile(path.join(leafletSrc, 'LICENSE'), path.join(out, 'LICENSE'));
  await fs.writeFile(path.join(out, 'VERSION'), `leaflet ${pkg.version} (з вихідних кодів, ES-модулі)\n`);
  return pkg.version;
}

const pv = await vendorPreact();
const lv = await vendorLeaflet();
console.log(`Вендоринг готовий: preact ${pv}, leaflet ${lv} → web/vendor`);
