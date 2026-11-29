#!/usr/bin/env node
// Режим «Сервер коледжу» застосунку для телефона: вебчастина (www/index.html) у Chromium, нативний HTTP
// (RodivaNative.httpRequest) — справжні запити з Node до сервера RODIVA з власним сертифікатом, як на телефоні,
// де встановлено сертифікат RODIVA коледжу. Перевіряє підключення, вхід, спільні дані, фото, вихід і повернення.
//   RODIVA_TEST_SERVER=https://127.0.0.1:8443 RODIVA_TEST_CA=storage/tls/ca.crt node test/remote.mjs
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright').then((m) => m.default ?? m);
const SERVER = process.env.RODIVA_TEST_SERVER;
const CA = process.env.RODIVA_TEST_CA ? await fs.readFile(process.env.RODIVA_TEST_CA) : undefined;
if (!SERVER) {
  console.error('Задайте RODIVA_TEST_SERVER=https://адреса-сервера:порт (і RODIVA_TEST_CA для власного сертифіката)');
  process.exit(2);
}
const html = await fs.readFile(path.join(mobile, 'www/index.html'));
const shell = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
await new Promise((r) => shell.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${shell.address().port}/index.html`;

const sent = [];
/** Як RodivaNativePlugin.httpRequest: https, тіла в base64, cookie — лише ті, що передав застосунок. */
function nativeHttp(o) {
  return new Promise((resolve, reject) => {
    const u = new URL(o.url);
    if (u.protocol !== 'https:') return reject(new Error('Потрібна адреса https://'));
    sent.push({ method: o.method, path: u.pathname, cookie: o.headers.cookie ?? null, origin: o.headers.origin ?? null });
    const body = o.body ? Buffer.from(o.body, 'base64') : null;
    const req = https.request(u, { method: o.method, headers: { ...o.headers, ...(body ? { 'content-length': body.length } : {}) }, ca: CA, timeout: o.timeout ?? 30000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const headers = {};
        for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v : [String(v)];
        resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('base64') });
      });
    });
    req.on('error', (e) => reject(new Error(e.message)));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
}

function fakeCapacitor() {
  window.__calls = [];
  const plugins = {
    RodivaNative: {
      httpRequest: (o) => window.nodeHttp(o).catch((e) => Promise.reject(new Error(e.message))),
      saveFile: async () => ({ saved: true }),
      openFile: async () => undefined,
      openUrl: async () => undefined,
      print: async () => undefined
    },
    App: { addListener: async () => ({ remove: async () => undefined }), minimizeApp: async () => undefined },
    Geolocation: {}
  };
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    registerPlugin: (name) => new Proxy({}, { get: (_t, m) => (...a) => (window.__calls.push({ name, m }), plugins[name]?.[m] ? plugins[name][m](...a) : Promise.reject(new Error(`${name}.${String(m)}`))) })
  };
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'uk-UA' });
await ctx.exposeFunction('nodeHttp', nativeHttp);
await ctx.addInitScript(fakeCapacitor);
const page = await ctx.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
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

console.log(`Застосунок для телефона → ${SERVER}`);
await page.goto(base);

await step('без сервера — перше налаштування на телефоні й посилання «Підключитися до сервера коледжу»', async () => {
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  await page.getByRole('link', { name: 'Підключитися до сервера коледжу' }).first().click();
  await page.waitForSelector('h1:has-text("Сервер коледжу")');
});

await step('незахищена адреса — зрозуміла помилка', async () => {
  await page.getByLabel('Адреса сервера').fill('http://192.0.2.1:8080');
  await page.getByRole('button', { name: 'Підключитися' }).click();
  await page.waitForSelector('.alert.danger >> text=/https/');
});

await step('підключення до сервера коледжу: перевірка, перезапуск оболонки, сторінка входу сервера', async () => {
  await page.getByLabel('Адреса сервера').fill(SERVER.replace(/^https:\/\//, ''));
  await page.getByRole('button', { name: 'Підключитися' }).click();
  await page.waitForSelector('h1:has-text("Вхід")', { timeout: 30000 });
  await page.waitForSelector(`text=${new URL(SERVER).origin}`);
  assert.equal(await page.evaluate(() => localStorage.getItem('rodiva-server-url')), new URL(SERVER).origin);
});

await step('вхід і дані сервера: поля, сесія в cookie застосунку, без заголовка Origin', async () => {
  await page.getByLabel('Email').fill('student@rodiva.local');
  await page.getByLabel('Пароль').fill('Pole-2026-demo');
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
  const fields = await page.evaluate(async () => (await (await fetch('/api/v1/fields')).json()).items);
  assert.ok(fields.length >= 1, 'студентка бачить свої поля з сервера');
  const last = sent[sent.length - 1];
  assert.match(last.cookie ?? '', /rodiva_session=/);
  assert.equal(last.origin, null);
});

await step('запис іде на сервер: спостереження з фото видно на сервері', async () => {
  const id = await page.evaluate(async () => {
    const fields = (await (await fetch('/api/v1/fields')).json()).items;
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const r = await fetch('/api/v1/observations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' },
      body: JSON.stringify({ field_id: fields[0].id, category: 'weed', description: 'Запис із телефона через сервер коледжу', observed_at: new Date().toISOString() })
    });
    const obs = await r.json();
    // фото — сирі байти (як надсилає RODIVA), тобто бінарне тіло через нативний HTTP
    const up = await fetch(`/api/v1/photos?field_id=${fields[0].id}`, { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Requested-With': 'RODIVA' }, body: new Blob([png], { type: 'image/png' }) });
    const photo = await up.json();
    const back = await fetch(`/api/v1/photos/${photo.id}`);
    const bytes = new Uint8Array(await back.arrayBuffer());
    return { obs: r.status, photo: up.status, back: back.status, png: bytes[1] === 0x50 && bytes[2] === 0x4e, id: obs.id ?? obs.observation?.id };
  });
  assert.equal(id.obs, 201);
  assert.ok([200, 201].includes(id.photo), `фото: ${id.photo}`);
  assert.equal(id.back, 200);
  assert.ok(id.png, 'фото повернулося з сервера тими самими байтами (PNG)');
  // перевіряємо напряму на сервері іншою сесією
  const login = await nativeHttp({ url: `${SERVER}/api/v1/auth/login`, method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'RODIVA' }, body: Buffer.from(JSON.stringify({ email: 'agronomist@rodiva.local', password: 'Pole-2026-demo' })).toString('base64') });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const got = await nativeHttp({ url: `${SERVER}/api/v1/observations/${id.id}`, method: 'GET', headers: { cookie }, body: undefined });
  assert.equal(got.status, 200);
  assert.match(Buffer.from(got.body, 'base64').toString(), /Запис із телефона через сервер коледжу/);
});

await step('вихід і повернення до даних на телефоні', async () => {
  await page.evaluate(() => (location.hash = '/settings'));
  await page.waitForSelector('#server >> text=Змінити підключення');
  await page.locator('#server').getByRole('link', { name: 'Змінити підключення' }).click();
  await page.waitForSelector('h1:has-text("Сервер коледжу")');
  await page.getByRole('button', { name: /Працювати без сервера/ }).click();
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  assert.equal(await page.evaluate(() => localStorage.getItem('rodiva-server-url')), null);
});

await step('без помилок JavaScript на сторінці', async () => {
  assert.deepEqual(pageErrors, []);
});

await browser.close();
shell.close();
const failed = results.filter((x) => !x).length;
console.log(failed ? `\nНе пройдено: ${failed} з ${results.length}` : `\nУсі перевірки пройдено: ${results.length}`);
process.exit(failed ? 1 : 0);
