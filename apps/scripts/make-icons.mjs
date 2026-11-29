#!/usr/bin/env node
// Значки й заставки застосунків з web/public/icons/icon.svg (той самий знак, що й у PWA):
//   apps/desktop/build/icon.png      — 1024×1024 для Windows (.ico), macOS (.icns), Linux; electron-builder сам робить формати
//   apps/mobile/assets/*.png         — джерела для `npx capacitor-assets generate` (Android, iOS)
// Потрібен sharp — він є серед залежностей apps/mobile (npm install там).
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const apps = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(apps, '..');
const sharp = createRequire(path.join(apps, 'mobile/package.json'))('sharp');

const svg = await fs.readFile(path.join(root, 'web/public/icons/icon.svg'), 'utf8');
const GREEN = '#1d5c36';
const PAPER = '#f6f5f0';
const NIGHT = '#111511';

// знак без зеленого квадрата — для адаптивного значка Android і заставок
const mark = svg.replace(/<rect[^>]*\/>/, '').replace(/ role="img" aria-label="RODIVA"/, '');
if (mark === svg) throw new Error('icon.svg змінився: не знайдено <rect> тла');

/** SVG (viewBox 0 0 64 64) у квадрат size×size; знак займає частку scale по центру, тло — bg або прозоре. */
function compose(source, size, scale, bg) {
  const inner = Math.round(size * scale);
  const off = Math.round((size - inner) / 2);
  const body = source.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
      (bg ? `<rect width="${size}" height="${size}" fill="${bg}"/>` : '') +
      `<svg x="${off}" y="${off}" width="${inner}" height="${inner}" viewBox="0 0 64 64">${body}</svg></svg>`
  );
}

async function png(file, buf) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await sharp(buf, { density: 300 }).png().toFile(file);
  console.log(path.relative(root, file));
}

// Комп'ютер: заокруглений квадрат з полями, як у значків macOS (824 з 1024)
await png(path.join(apps, 'desktop/build/icon.png'), compose(svg, 1024, 824 / 1024));

// Телефон
const assets = path.join(apps, 'mobile/assets');
await png(path.join(assets, 'icon-only.png'), compose(svg.replace(/ rx="14"/, ''), 1024, 1));
await png(path.join(assets, 'icon-foreground.png'), compose(mark, 1024, 0.5));
await png(path.join(assets, 'icon-background.png'), compose('<svg></svg>', 1024, 1, GREEN));
await png(path.join(assets, 'splash.png'), compose(svg, 2732, 0.16, PAPER));
await png(path.join(assets, 'splash-dark.png'), compose(svg, 2732, 0.16, NIGHT));
