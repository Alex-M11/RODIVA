#!/usr/bin/env node
// Перевірка зібраної програми RODIVA для комп'ютера (Electron): запуск, перше налаштування з демо-даними,
// вхід, «Дані на цьому пристрої», збереження резервної копії файлом, зовнішні посилання, друк,
// перезапуск без втрати даних.
//   npm run dist:linux -- --dir   (або будь-яка збірка, де є виконуваний файл)
//   node test/smoke.mjs [шлях до виконуваного файла]
// На Linux без екрана: xvfb-run -a node test/smoke.mjs
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(desktop, '../../package.json'));
const { _electron: electron } = require('playwright');

const defaults = {
  linux: 'release/linux-unpacked/rodiva',
  win32: 'release/win-unpacked/RODIVA.exe',
  darwin: 'release/mac-universal/RODIVA.app/Contents/MacOS/RODIVA'
};
const exe = path.resolve(desktop, process.argv[2] ?? defaults[process.platform]);
const PASSWORD = 'Pole-2026-demo';
const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'rodiva-desktop-'));
const downloads = await fs.mkdtemp(path.join(os.tmpdir(), 'rodiva-downloads-'));
const results = [];
const pageErrors = [];

async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(true);
    console.log(`  ✓ ${name} (${Date.now() - t} мс)`);
  } catch (e) {
    results.push(false);
    console.log(`  ✗ ${name}\n    ${String(e.message).split('\n').slice(0, 4).join('\n    ')}`);
  }
}

async function launch() {
  const app = await electron.launch({
    executablePath: exe,
    args: [`--user-data-dir=${userData}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' }
  });
  // без справжніх вікон «Зберегти як», браузера й друку: записуємо, що програма намагалася зробити
  await app.evaluate(({ session, shell, BrowserWindow }, dir) => {
    const g = globalThis;
    g.__opened = [];
    g.__printed = 0;
    shell.openExternal = async (url) => void g.__opened.push(url);
    session.fromPartition('persist:rodiva').on('will-download', (_e, item) => item.setSavePath(`${dir}/${item.getFilename()}`));
    for (const w of BrowserWindow.getAllWindows()) w.webContents.print = () => void g.__printed++;
  }, downloads);
  const page = await app.firstWindow();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  return { app, page };
}

console.log(`Перевірка програми RODIVA: ${exe}`);
let { app, page } = await launch();

await step('вікно RODIVA відкривається з rodiva://app і показує перше налаштування', async () => {
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 60000 });
  assert.match(page.url(), /^rodiva:\/\/app\/index\.html#\/setup$/);
  assert.equal(await page.evaluate(() => window.__RODIVA_APP__), 'desktop');
  assert.equal(await page.evaluate(() => window.isSecureContext), true, 'захищений контекст для мікрофона й геолокації');
  await page.waitForSelector('text=Застосунок RODIVA.');
  assert.equal(await app.evaluate(({ app }) => app.getName()), 'RODIVA');
});

await step('демо-дані й вхід студентки', async () => {
  await page.getByRole('button', { name: 'Відкрити з демо-даними' }).click();
  await page.waitForSelector('h1:has-text("Вхід")', { timeout: 30000 });
  await page.getByLabel('Email').fill('student@rodiva.local');
  await page.getByLabel('Пароль').fill(PASSWORD);
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
});

await step('«Налаштування»: дані на цьому пристрої й резервна копія у файл', async () => {
  await page.evaluate(() => (location.hash = '/settings'));
  await page.waitForSelector('h2:has-text("Дані на цьому пристрої"), h3:has-text("Дані на цьому пристрої")', { timeout: 15000 });
  assert.equal(await page.getByRole('button', { name: 'Захистити від автоочищення' }).count(), 0);
  await page.getByRole('button', { name: 'Зберегти резервну копію' }).click();
  {
    // типово копія шифрується паролем
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Пароль для копії').fill('Копія-телефона-1');
    await sheet.getByLabel('Повторіть пароль').fill('Копія-телефона-1');
    await sheet.getByRole('button', { name: 'Зберегти зашифровану копію' }).click();
  }
  let files = [];
  for (let i = 0; i < 50 && !files.length; i++) {
    await page.waitForTimeout(200);
    files = (await fs.readdir(downloads)).filter((f) => f.endsWith('.json'));
  }
  assert.equal(files.length, 1, 'файл резервної копії збережено');
  const backup = JSON.parse(await fs.readFile(path.join(downloads, files[0]), 'utf8'));
  assert.equal(backup.format, 'rodiva-standalone-encrypted', 'копія зашифрована');
  assert.ok(!JSON.stringify(backup).includes('student@rodiva.local'), 'відкритих даних у файлі немає');
});

await step('зовнішні посилання відкриваються в браузері, а не у вікні RODIVA', async () => {
  const before = page.url();
  const r = await page.evaluate(() => window.open('https://www.google.com/maps/dir/?api=1&destination=50.4,30.5', '_blank'));
  assert.equal(r, null);
  await page.evaluate(() => {
    const a = document.createElement('a');
    a.href = 'https://example.org/джерело';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  await page.waitForTimeout(500);
  const opened = await app.evaluate(() => globalThis.__opened);
  assert.ok(opened.some((u) => u.startsWith('https://www.google.com/maps/dir/')), `Google Maps: ${opened}`);
  assert.ok(opened.some((u) => u.startsWith('https://example.org/')), `посилання: ${opened}`);
  assert.equal(page.url(), before);
  assert.equal((await app.windows()).length, 1);
});

await step('фото чи звіт «у новому вікні» відкриваються окремим вікном програми', async () => {
  await page.evaluate(() => {
    const w = window.open('', '_blank');
    w.location.href = URL.createObjectURL(new Blob(['<h1>Звіт RODIVA</h1>'], { type: 'text/html; charset=utf-8' }));
  });
  let text = null;
  for (let i = 0; i < 50 && !text; i++) {
    await page.waitForTimeout(200);
    text = await app.evaluate(async ({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith('blob:rodiva://app/'));
      if (!w || w.webContents.isLoading()) return null;
      const t = await w.webContents.executeJavaScript('document.body.innerText');
      w.close();
      return t;
    });
  }
  assert.equal(text, 'Звіт RODIVA');
});

await step('після перезапуску дані й вхід зберігаються', async () => {
  await page.evaluate(() => (location.hash = '/fields'));
  await page.waitForTimeout(600);
  await app.close();
  ({ app, page } = await launch());
  await page.waitForSelector('h1', { timeout: 60000 });
  await page.evaluate(() => (location.hash = '/'));
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
  const me = await page.evaluate(async () => (await (await fetch('/api/v1/me')).json()).user.email);
  assert.equal(me, 'student@rodiva.local');
});

await step('без помилок JavaScript на сторінці', async () => {
  assert.deepEqual(pageErrors, []);
});

await app.close();
await fs.rm(userData, { recursive: true, force: true });
await fs.rm(downloads, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(failed ? `\nНе пройдено: ${failed} з ${results.length}` : `\nУсі перевірки пройдено: ${results.length}`);
process.exit(failed ? 1 : 0);
