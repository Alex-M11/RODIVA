#!/usr/bin/env node
// Онлайн-перегляд (dist/standalone/preview.html): сторінка, вбудована в інший сайт — каркас <html>/<head>/<body> від хоста, ізольований iframe, CSP без мережі, тема від хоста.
// Перевіряє: старт без помилок у консолі, пояснення обмежень, вхід, мапа без тайлів, підтвердження на сторінці,
// повідомлення замість мовчазних завантажень і друку, ширина 390 px без горизонтального прокручування.
//   npm run build && npm run e2e:preview
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(process.env.PREVIEW_FILE ?? path.join(root, 'dist', 'standalone', 'preview.html'), 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rodiva-preview-'));
const head = (attr) =>
  `<!doctype html><html${attr}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` +
  '<style>:root{color-scheme:light;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style></head><body>';
for (const [name, attr] of [['page.html', ''], ['page-dark.html', ' data-theme="dark"']]) fs.writeFileSync(path.join(dir, name), head(attr) + src + '</body></html>');
for (const [name, page] of [['host.html', 'page.html'], ['host-dark.html', 'page-dark.html']]) {
  fs.writeFileSync(path.join(dir, name), `<!doctype html><meta charset="utf-8"><title>host</title><body style="margin:0"><iframe id="f" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" src="${page}" style="width:100vw;height:100vh;border:0"></iframe>`);
}
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob: data:";
const srv = http.createServer((req, res) => {
  const p = path.join(dir, path.basename(new URL(req.url, 'http://x').pathname));
  if (!fs.existsSync(p)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;
const mod = process.env.PLAYWRIGHT_MODULE ? await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href) : await import('playwright');
const { chromium } = mod.default ?? mod;
const browser = await chromium.launch();
let failed = 0;

for (const [host, label, viewport] of [['host.html', 'світла тема, 1280 px', { width: 1280, height: 860 }], ['host-dark.html', 'темна тема від хоста, 390 px', { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport, locale: 'uk-UA' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
  const f = page.frameLocator('#f');
  const frame = () => page.frames().find((x) => x !== page.mainFrame());
  try {
    await page.goto(`${base}/${host}`);
    // нова копія відкривається з першого налаштування; для перегляду беремо демо-дані
    await f.locator('h1:has-text("Перше налаштування")').waitFor({ timeout: 30000 });
    await f.locator('text=Онлайн-перегляд.').waitFor();
    await f.getByRole('button', { name: 'Відкрити з демо-даними' }).click();
    await f.locator('h1:has-text("Вхід")').waitFor({ timeout: 60000 });
    await f.locator('text=Онлайн-перегляд.').waitFor();
    const [theme, lang] = await frame().evaluate(() => [document.documentElement.getAttribute('data-theme'), document.documentElement.lang]);
    assert.equal(lang, 'uk');
    if (host === 'host-dark.html') assert.equal(theme, 'dark', 'тема хоста не збереглася');
    await f.getByLabel('Email').fill('agronomist@rodiva.local');
    await f.getByLabel('Пароль').fill('Pole-2026-demo');
    await f.getByRole('button', { name: 'Увійти' }).click();
    await f.locator('h1:has-text("Вітаємо")').waitFor();
    await frame().evaluate(() => { location.hash = '#/fields'; });
    await f.locator('.leaflet-container.no-tiles path.leaflet-interactive').first().waitFor();
    const fields = await frame().evaluate(async () => (await (await fetch('/api/v1/fields')).json()).items);
    const f3 = fields.find((x) => x.name.startsWith('№3'));
    await frame().evaluate((id) => { location.hash = `#/observations/new?field_id=${id}`; }, f3.id);
    await f.getByLabel('Опис (що бачите)').fill('чернетка');
    await f.locator('nav a:visible', { hasText: 'Головна' }).first().click();
    await f.getByRole('dialog').getByRole('button', { name: 'Вийти без збереження' }).click();
    await f.locator('h1:has-text("Вітаємо")').waitFor();
    await frame().evaluate(() => { location.hash = '#/reports?report=operations'; });
    await f.getByRole('link', { name: 'Excel (XLSX)' }).click();
    await f.locator('text=/В онлайн-перегляді файли не зберігаються/').first().waitFor();
    await f.getByRole('button', { name: 'Друк / PDF' }).click();
    await f.locator('text=/друк недоступний/').first().waitFor();
    const over = await frame().evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(over <= 1, `горизонтальне прокручування ${over}px`);
    assert.deepEqual(errors, [], 'помилки в консолі');
    console.log(`  ✓ ${label}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${label}\n    ${e.message.split('\n').slice(0, 3).join('\n    ')}${errors.length ? `\n    консоль: ${errors.slice(0, 3).join(' | ')}` : ''}`);
  }
  await ctx.close();
}
// вбудовування як srcdoc у фрейм лише з allow-scripts: без History API і без надсилання форм браузером
{
  fs.writeFileSync(path.join(dir, 'host-srcdoc.html'), '<!doctype html><meta charset="utf-8"><title>host</title><body style="margin:0"><iframe id="f" sandbox="allow-scripts" style="width:100vw;height:100vh;border:0"></iframe><script>fetch("page.html").then((r) => r.text()).then((t) => { document.getElementById("f").srcdoc = t; });</script>');
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'uk-UA' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const f = page.frameLocator('#f');
  try {
    await page.goto(`${base}/host-srcdoc.html`);
    // робоча установка: майстер першого налаштування надсилається клавішею Enter (форма без allow-forms)
    await f.locator('h1:has-text("Перше налаштування")').waitFor({ timeout: 30000 });
    await f.getByLabel('Назва коледжу').fill('Тестовий фаховий коледж');
    await f.getByLabel(/Погоджуюся/).check();
    await f.getByLabel('Назва коледжу').press('Enter');
    // головний адміністратор admin@rodiva.local одразу змінює стандартний пароль (теж клавішею Enter)
    await f.locator('h1:has-text("Змініть стандартний пароль")').waitFor({ timeout: 30000 });
    await f.getByLabel('Поточний пароль').fill('Pole-2026-ADMIN');
    await f.getByLabel('Новий пароль', { exact: true }).fill('Кукурудза-ФАО-350!');
    await f.getByLabel('Повторіть новий пароль').fill('Кукурудза-ФАО-350!');
    await f.getByLabel('Повторіть новий пароль').press('Enter');
    await f.locator('h1:has-text("Вітаємо")').waitFor({ timeout: 30000 });
    await f.locator('#start').getByText('Створіть навчальну групу').waitFor();
    await f.locator('nav a', { hasText: 'Звіти' }).first().click();
    await f.getByRole('tab', { name: /Журнал операцій/ }).click();
    await f.getByRole('link', { name: 'Excel (XLSX)' }).waitFor();
    assert.deepEqual(errors, [], 'помилки на сторінці');
    console.log('  ✓ srcdoc у фреймі без History API й без надсилання форм: перше налаштування й робота');
  } catch (e) {
    failed++;
    console.log(`  ✗ srcdoc у фреймі\n    ${e.message.split('\n')[0]}${errors.length ? `\n    ${errors.slice(0, 3).join(' | ')}` : ''}`);
  }
  await ctx.close();
}
await browser.close();
srv.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\nОнлайн-перегляд: ${3 - failed}/3 сценаріїв пройдено`);
process.exit(failed ? 1 : 0);
