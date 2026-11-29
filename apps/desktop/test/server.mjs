#!/usr/bin/env node
// Перевірка режиму «Сервер коледжу» програми для комп’ютера: підключення до справжнього сервера RODIVA з власним
// сертифікатом (як у лаунчера -LAN) — довіра за відбитком, вхід, спільні дані, повернення до даних на комп’ютері.
//   RODIVA_TEST_SERVER=https://127.0.0.1:8443 [RODIVA_TEST_HTTP=http://localhost:8080] node test/server.mjs [виконуваний файл]
// Сервер — з демо-даними. На Linux без екрана: xvfb-run -a node test/server.mjs
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(desktop, '../../package.json'));
const { _electron: electron } = require('playwright');

const SERVER = process.env.RODIVA_TEST_SERVER;
const HTTP = process.env.RODIVA_TEST_HTTP;
if (!SERVER) {
  console.error('Задайте RODIVA_TEST_SERVER=https://адреса-сервера:порт');
  process.exit(2);
}
const defaults = {
  linux: 'release/linux-unpacked/rodiva',
  win32: 'release/win-unpacked/RODIVA.exe',
  darwin: 'release/mac-universal/RODIVA.app/Contents/MacOS/RODIVA'
};
const exe = path.resolve(desktop, process.argv[2] ?? defaults[process.platform]);
const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'rodiva-desktop-srv-'));
const results = [];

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
  const app = await electron.launch({ executablePath: exe, args: [`--user-data-dir=${userData}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])] });
  // вікно «Довіряти серверу?» — відповідаємо «Довіряти» й запам’ятовуємо, що його показали
  await app.evaluate(({ dialog }) => {
    globalThis.__asked = [];
    dialog.showMessageBox = async (_w, o) => {
      globalThis.__asked.push((o ?? _w).message);
      return { response: 0, checkboxChecked: false };
    };
  });
  const page = await app.firstWindow();
  return { app, page };
}

const until = async (fn, ms = 20000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('не дочекався');
    await new Promise((r) => setTimeout(r, 200));
  }
};

console.log(`Режим «Сервер коледжу»: ${exe} → ${SERVER}`);
let { app, page } = await launch();

await step('без сервера: дані на комп’ютері, сторінка «Сервер коледжу» пропонує підключитися', async () => {
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 60000 });
  await page.getByRole('link', { name: 'Підключитися до сервера коледжу' }).first().click();
  await page.waitForSelector('h1:has-text("Сервер коледжу")');
  await page.waitForSelector('text=Зараз дані лише на цьому пристрої');
  assert.equal(await page.evaluate(() => window.__RODIVA_NATIVE__.serverUrl), null);
});

await step('неправильна адреса й незахищене http (не localhost) — зрозуміла помилка', async () => {
  await page.getByLabel('Адреса сервера').fill('http://192.0.2.1:8080');
  await page.getByRole('button', { name: 'Підключитися' }).click();
  await page.waitForSelector('.alert.danger >> text=/https/');
});

await step('власний сертифікат коледжу: RODIVA питає про довіру, показує відбиток і підключається', async () => {
  await page.getByLabel('Адреса сервера').fill(SERVER.replace(/^https:\/\//, ''));
  await page.getByRole('button', { name: 'Підключитися' }).click();
  await until(async () => page.url().startsWith(SERVER));
  const asked = await app.evaluate(() => globalThis.__asked);
  assert.equal(asked.length, 1, `питань про довіру: ${asked.length}`);
  assert.match(asked[0], /Довіряти серверу/);
  await page.waitForSelector('h1:has-text("Вхід")', { timeout: 30000 });
  await page.waitForSelector(`text=${SERVER}`);
});

await step('вхід на сервері коледжу: ті самі акаунти й дані, що й у браузері', async () => {
  await page.getByLabel('Email').fill('teacher@rodiva.local');
  await page.getByLabel('Пароль').fill('Pole-2026-demo');
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
  const fields = await page.evaluate(async () => (await (await fetch('/api/v1/fields')).json()).items.length);
  assert.ok(fields >= 3, `полів із сервера: ${fields}`);
  const cookie = await app.evaluate(async ({ session }, url) => (await session.fromPartition('persist:rodiva').cookies.get({ url })).find((c) => c.name === 'rodiva_session'), SERVER);
  assert.ok(cookie?.secure, 'cookie сесії з позначкою Secure');
});

await step('після перезапуску програма одразу відкриває сервер коледжу, сертифікат не питає вдруге', async () => {
  await app.close();
  ({ app, page } = await launch());
  await until(async () => page.url().startsWith(SERVER));
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
  assert.equal((await app.evaluate(() => globalThis.__asked)).length, 0);
});

await step('«Працювати без сервера» повертає дані на комп’ютері', async () => {
  await page.evaluate(() => (location.href = '/connect'));
  await page.waitForSelector('h1:has-text("Сервер коледжу")');
  await page.getByRole('button', { name: /Працювати без сервера/ }).click();
  await until(async () => page.url().startsWith('rodiva://app/'));
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  const saved = JSON.parse(await fs.readFile(path.join(userData, 'connection.json'), 'utf8'));
  assert.equal(saved.serverUrl, null);
});

if (HTTP) {
  await step('сервер на цьому ж комп’ютері — http://localhost без сертифіката', async () => {
    await page.evaluate((u) => window.__RODIVA_NATIVE__.connect(u), HTTP);
    await until(async () => page.url().startsWith(new URL(HTTP).origin));
    await page.waitForSelector('h1:has-text("Вхід")', { timeout: 30000 });
  });
}

await step('перенаправлення за межі RODIVA: ні під час підключення, ні у вікні сторонній сайт не відкривається', async () => {
  const http = await import('node:http');
  let evilHits = 0;
  const evil = http.createServer((_q, r) => { evilHits++; r.end('<h1>Чужий сайт</h1>'); });
  await new Promise((r) => evil.listen(0, '127.0.0.1', r));
  const evilUrl = `http://127.0.0.1:${evil.address().port}/`;
  // «сервер», що на перевірці перенаправляє на чужий сайт — підключення відхиляється
  const bad = http.createServer((_q, r) => { r.writeHead(302, { Location: evilUrl + 'api/v1/setup/status' }); r.end(); });
  await new Promise((r) => bad.listen(0, '127.0.0.1', r));
  const err = await page.evaluate((u) => window.__RODIVA_NATIVE__.connect(u).then(() => null, (e) => String(e?.message ?? e)), `http://localhost:${bad.address().port}`);
  assert.match(err ?? '', /перенаправляє/);
  // «сервер», що відповідає як RODIVA, але одна сторінка перенаправляє на чужий сайт — вікно лишається на RODIVA
  const tricky = http.createServer((q, r) => {
    if (q.url.startsWith('/api/v1/setup/status')) { r.setHeader('Content-Type', 'application/json'); r.end('{"needed":false}'); return; }
    if (q.url.startsWith('/go')) { r.writeHead(302, { Location: evilUrl }); r.end(); return; }
    r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end('<!doctype html><title>RODIVA</title><h1>Тест</h1>');
  });
  await new Promise((r) => tricky.listen(0, '127.0.0.1', r));
  const trickyUrl = `http://localhost:${tricky.address().port}`;
  // підключення перезавантажує вікно — контекст сторінки зникає, це очікувано
  await page.evaluate((u) => window.__RODIVA_NATIVE__.connect(u), trickyUrl).catch((e) => {
    if (!/context was destroyed|navigation/i.test(String(e?.message))) throw e;
  });
  await until(async () => page.url().startsWith(trickyUrl));
  await page.waitForSelector('h1:has-text("Тест")', { timeout: 20000 });
  await page.evaluate(() => (location.href = '/go')).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(!page.url().startsWith(evilUrl), `вікно: ${page.url()}`);
  assert.equal(evilHits, 0, 'чужий сайт не отримав жодного запиту від вікна');
  for (const srv of [evil, bad, tricky]) srv.close();
});

await app.close();
await fs.rm(userData, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(failed ? `\nНе пройдено: ${failed} з ${results.length}` : `\nУсі перевірки пройдено: ${results.length}`);
process.exit(failed ? 1 : 0);
