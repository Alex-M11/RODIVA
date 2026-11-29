#!/usr/bin/env node
// Перевірка вебчастини застосунку для телефона (www/index.html + src/native.ts) у Chromium з імітацією
// Capacitor: файли, друк, зовнішні посилання, геолокація, «Прослухати» (як на Android — без speechSynthesis),
// кнопка «Назад» і збереження під час згортання. Нативний код тут не виконується — лише його виклики.
//   npm run web && node test/glue.mjs
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright').then((m) => m.default ?? m);
const html = await fs.readFile(path.join(mobile, 'www/index.html'));
const PASSWORD = 'Pole-2026-demo';

// сторінка з https://localhost у застосунку Android — тут http://127.0.0.1 (теж захищений контекст)
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/index.html`;

/** Імітація window.Capacitor: записує виклики плагінів у window.__calls. */
function fakeCapacitor(platform) {
  window.__calls = [];
  window.__listeners = {};
  if (platform === 'android') {
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;
    delete Window.prototype.speechSynthesis;
  }
  const record = (plugin, method, args) => window.__calls.push({ plugin, method, args });
  const impl = {
    RodivaNative: {
      print: async () => undefined,
      saveFile: async () => ({ saved: true }),
      openFile: async () => undefined,
      openUrl: async () => undefined,
      speak: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { interrupted: false };
      },
      stopSpeaking: async () => undefined,
      getSpeechLanguages: async () => ({ languages: ['en-US', 'uk-UA'] })
    },
    App: {
      addListener: async (ev, cb) => {
        window.__listeners[ev] = cb;
        return { remove: async () => undefined };
      },
      minimizeApp: async () => undefined
    },
    Geolocation: {
      getCurrentPosition: async () => ({ coords: { latitude: 50.45, longitude: 30.52, accuracy: 8, altitude: null, heading: null, speed: null }, timestamp: Date.now() }),
      watchPosition: async (_o, cb) => {
        setTimeout(() => cb({ coords: { latitude: 50.46, longitude: 30.53, accuracy: 5, altitude: null, heading: null, speed: null }, timestamp: Date.now() }), 20);
        return 'watch-1';
      },
      clearWatch: async () => undefined
    }
  };
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => platform,
    registerPlugin: (name) =>
      new Proxy(
        {},
        {
          get: (_t, method) => (...args) => {
            if (method !== 'addListener') record(name, method, args);
            const fn = impl[name]?.[method];
            return fn ? fn(...args) : Promise.reject(new Error(`${name}.${String(method)} не імітовано`));
          }
        }
      )
  };
}

const browser = await chromium.launch();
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

const calls = (p, method) => p.evaluate((m) => window.__calls.filter((c) => c.method === m), method);

async function open(platform) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'uk-UA', timezoneId: 'Europe/Kyiv' });
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await ctx.addInitScript(fakeCapacitor, platform);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${platform}: ${e.message}`));
  await page.goto(base);
  return { ctx, page };
}

console.log(`Перевірка вебчастини застосунку для телефона: ${base}`);
const { ctx, page } = await open('android');

await step('Android: перше налаштування в режимі застосунку', async () => {
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.native), 'android');
  assert.equal(await page.evaluate(() => window.__RODIVA_APP__), 'android');
  await page.waitForSelector('text=Застосунок RODIVA.');
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'mobile-setup.png') });
});

await step('демо-дані, вхід студентки', async () => {
  await page.getByRole('button', { name: 'Відкрити з демо-даними' }).click();
  await page.waitForSelector('h1:has-text("Вхід")', { timeout: 30000 });
  await page.getByLabel('Email').fill('student@rodiva.local');
  await page.getByLabel('Пароль').fill(PASSWORD);
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'mobile-today.png') });
});

await step('резервна копія → системне «Зберегти як» (RodivaNative.saveFile)', async () => {
  await page.evaluate(() => (location.hash = '/settings'));
  await page.waitForSelector('text=Дані на цьому пристрої', { timeout: 15000 });
  await page.getByRole('button', { name: 'Зберегти резервну копію' }).click();
  {
    // типово копія шифрується паролем
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Пароль для копії').fill('Копія-телефона-1');
    await sheet.getByLabel('Повторіть пароль').fill('Копія-телефона-1');
    await sheet.getByRole('button', { name: 'Зберегти зашифровану копію' }).click();
  }
  await page.waitForFunction(() => window.__calls.some((c) => c.method === 'saveFile'), null, { timeout: 10000 });
  const [c] = await calls(page, 'saveFile');
  const a = c.args[0];
  assert.match(a.name, /^RODIVA-backup-.*\.json$/);
  assert.match(a.mimeType, /^application\/json/);
  const json = Buffer.from(a.data, 'base64').toString('utf8');
  assert.equal(JSON.parse(json).format, 'rodiva-standalone-encrypted', 'копія зашифрована');
  assert.ok(!json.includes('student@rodiva.local'), 'відкритих даних у файлі немає');
});

await step('файл «у новому вікні» (фото, звіт) → програма телефона (RodivaNative.openFile)', async () => {
  await page.evaluate(() => {
    const w = window.open('', '_blank');
    w.location.href = URL.createObjectURL(new Blob(['a;b\n1;2\n'], { type: 'text/csv; charset=utf-8' }));
  });
  await page.waitForFunction(() => window.__calls.some((c) => c.method === 'openFile'), null, { timeout: 10000 });
  const [c] = await calls(page, 'openFile');
  assert.match(c.args[0].name, /\.csv$/);
  assert.equal(Buffer.from(c.args[0].data, 'base64').toString('utf8'), 'a;b\n1;2\n');
  assert.match(page.url(), /#\/settings/, 'застосунок лишається на місці');
});

await step('зовнішні посилання й «Маршрут до поля» → браузер / мапи (RodivaNative.openUrl)', async () => {
  await page.evaluate(() => {
    window.open('https://www.google.com/maps/dir/?api=1&destination=50.4,30.5', '_blank');
    const a = document.createElement('a');
    a.href = 'https://example.org/джерело';
    a.target = '_blank';
    a.textContent = 'джерело';
    document.body.appendChild(a);
  });
  // натискання користувача (посилання може бути під нижньою панеллю — тому без перевірки видимості)
  await page.locator('a[href^="https://example.org"]').dispatchEvent('click', { button: 0 });
  const urls = (await calls(page, 'openUrl')).map((c) => c.args[0].url);
  assert.ok(urls.some((u) => u.startsWith('https://www.google.com/maps/dir/')), urls.join());
  assert.ok(urls.some((u) => u.startsWith('https://example.org/')), urls.join());
  assert.match(page.url(), /^http:\/\/127\.0\.0\.1/);
  // схеми інших програм і файлів застосунку системі не передаються
  const before = (await calls(page, 'openUrl')).length;
  await page.evaluate(() => {
    window.open('intent://scan/#Intent;scheme=zxing;end', '_blank');
    window.open('file:///data/data/ua.rodiva.app/shared_prefs/x.xml', '_blank');
    window.open('javascript:alert(1)', '_blank');
  });
  assert.equal((await calls(page, 'openUrl')).length, before, 'intent:, file:, javascript: не відкриваються');
});

await step('«Друк / PDF» → системний друк (RodivaNative.print)', async () => {
  await page.evaluate(() => window.print());
  assert.equal((await calls(page, 'print')).length, 1);
});

await step('геолокація через нативний плагін («Де я»)', async () => {
  const pos = await page.evaluate(
    () => new Promise((ok, fail) => navigator.geolocation.getCurrentPosition((p) => ok([p.coords.latitude, p.coords.longitude, p.coords.accuracy]), (e) => fail(new Error(e.message)), { enableHighAccuracy: true }))
  );
  assert.deepEqual(pos, [50.45, 30.52, 8]);
  const watched = await page.evaluate(
    () =>
      new Promise((ok) => {
        const id = navigator.geolocation.watchPosition((p) => {
          navigator.geolocation.clearWatch(id);
          ok(p.coords.latitude);
        });
      })
  );
  assert.equal(watched, 50.46);
  await page.waitForFunction(() => window.__calls.some((c) => c.method === 'clearWatch'));
});

await step('«Прослухати» на Android: голос телефона замість speechSynthesis', async () => {
  const voices = await page.evaluate(() => speechSynthesis.getVoices().map((v) => v.lang));
  assert.ok(voices.includes('uk-UA'), voices.join());
  const ended = await page.evaluate(
    () =>
      new Promise((ok) => {
        const u = new SpeechSynthesisUtterance('Сівба озимої пшениці.');
        u.lang = 'uk-UA';
        u.onend = () => ok(true);
        speechSynthesis.speak(u);
      })
  );
  assert.equal(ended, true);
  const [c] = await calls(page, 'speak');
  assert.equal(c.args[0].text, 'Сівба озимої пшениці.');
  assert.equal(c.args[0].lang, 'uk-UA');
});

await step('кнопка «Назад» Android і збереження під час згортання', async () => {
  await page.evaluate(() => (location.hash = '/fields'));
  await page.waitForFunction(() => location.hash === '#/fields');
  await page.evaluate(() => window.__listeners.backButton({ canGoBack: true }));
  await page.waitForFunction(() => location.hash === '#/settings', null, { timeout: 5000 });
  await page.evaluate(() => window.__listeners.backButton({ canGoBack: false }));
  assert.equal((await calls(page, 'minimizeApp')).length, 1);
  const saved = await page.evaluate(async () => {
    const before = window.__RODIVA_LOCAL__.status().savedAt;
    await new Promise((r) => setTimeout(r, 20));
    window.__listeners.pause();
    await new Promise((r) => setTimeout(r, 500));
    return [before, window.__RODIVA_LOCAL__.status().savedAt];
  });
  assert.notEqual(saved[1], saved[0], 'дані збережено під час згортання');
});

await ctx.close();

const ios = await open('ios');
await step('iOS: власний speechSynthesis WebKit лишається, решта — через плагіни', async () => {
  await ios.page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  assert.equal(await ios.page.evaluate(() => document.documentElement.dataset.native), 'ios');
  assert.equal(await ios.page.evaluate(() => speechSynthesis.constructor.name), 'SpeechSynthesis');
  await ios.page.evaluate(() => window.print());
  assert.equal((await calls(ios.page, 'print')).length, 1);
});
await ios.ctx.close();

await step('без помилок JavaScript на сторінці', async () => {
  assert.deepEqual(pageErrors, []);
});

await browser.close();
server.close();
const failed = results.filter((x) => !x).length;
console.log(failed ? `\nНе пройдено: ${failed} з ${results.length}` : `\nУсі перевірки пройдено: ${results.length}`);
process.exit(failed ? 1 : 0);
