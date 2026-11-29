#!/usr/bin/env node
// Генерація PNG-іконок PWA з web/public/icons/icon.svg (потрібен Playwright з Chromium).
//   PLAYWRIGHT_MODULE=/шлях/до/playwright/index.js node tools/make-icons.mjs
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = process.env.PLAYWRIGHT_MODULE ? await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href) : await import('playwright');
const { chromium } = mod.default ?? mod;
const svg = await fs.readFile(path.join(root, 'web/public/icons/icon.svg'), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();
async function render(size, maskable, out) {
  const pad = maskable ? Math.round(size * 0.12) : 0;
  const inner = size - pad * 2;
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:${maskable ? '#1d5c36' : 'transparent'}">
    <div style="width:${size}px;height:${size}px;display:flex;align-items:center;justify-content:center">
      <div style="width:${inner}px;height:${inner}px">${svg.replace('<svg ', `<svg width="${inner}" height="${inner}" `)}</div></div></body></html>`);
  await page.screenshot({ path: path.join(root, 'web/public/icons', out), omitBackground: !maskable });
}
await render(192, false, 'icon-192.png');
await render(512, false, 'icon-512.png');
await render(512, true, 'icon-maskable-512.png');
await browser.close();
console.log('Іконки створено: icon-192.png, icon-512.png, icon-maskable-512.png');
