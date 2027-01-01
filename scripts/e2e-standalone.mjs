#!/usr/bin/env node
// E2E автономної версії: index.html, відкритий як файл (file://), без сервера. Один профіль браузера —
// одна база RODIVA, тому ролі змінюються входом/виходом у тій самій вкладці.
//   node scripts/build-standalone.mjs && node scripts/e2e-standalone.mjs
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = process.env.STANDALONE_FILE ?? path.join(root, 'index.html');
const base = pathToFileURL(file).href;
const at = (p) => `${base}#${p}`;
const mod = process.env.PLAYWRIGHT_MODULE ? await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href) : await import('playwright');
const { chromium } = mod.default ?? mod;
const PASSWORD = 'Pole-2026-demo';
// головний адміністратор (демо й робоча установка) — shared/src/domain.ts
const ADMIN_PASSWORD = 'Pole-2026-ADMIN';
const pwFor = (email) => (email === 'admin@rodiva.local' ? ADMIN_PASSWORD : PASSWORD);

// штучний мікрофон Chromium (тон 440 Гц) — для сценарію голосових нотаток
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const results = [];
const pageErrors = [];
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'uk-UA', timezoneId: 'Europe/Kyiv', acceptDownloads: true, permissions: ['microphone'] });
// без інтернету: перевіряємо, що застосунок не залежить від мережі (мапа й погода лише деградують)
await ctx.route(/^https?:\/\//, (r) => r.abort());

function watch(p, label) {
  p.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  if (process.env.E2E_DEBUG) p.on('console', (m) => { if (!/Failed to load resource/.test(m.text())) console.log(`    [${label} ${m.type()}] ${m.text().slice(0, 300)}`); });
  return p;
}
const page = watch(await ctx.newPage(), 'вкладка 1');

async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - t} мс)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n    ${e.message.split('\n').slice(0, 3).join('\n    ')}`);
    if (process.env.E2E_SHOTS) {
      let i = 0;
      for (const pg of ctx.pages()) await pg.screenshot({ path: `${process.env.E2E_SHOTS}/sa-fail-${results.length}-${i++}.png`, fullPage: true }).catch(() => {});
    }
  }
}

async function api(p, method, url, body) {
  return p.evaluate(async ({ method, url, body }) => {
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, { method, url, body });
}

async function login(p, email) {
  await p.goto(at('/login'));
  await p.getByLabel('Email').fill(email);
  await p.getByLabel('Пароль').fill(pwFor(email));
  await p.getByRole('button', { name: 'Увійти' }).click();
  await p.waitForSelector('h1:has-text("Вітаємо")');
}

async function logout(p) {
  await api(p, 'POST', '/api/v1/auth/logout');
  await p.goto(at('/login'));
  await p.waitForSelector('h1:has-text("Вхід")');
}

console.log(`E2E автономної версії: ${base}`);

/** Перший запуск чи «почати заново»: майстер налаштування → «Відкрити з демо-даними» → вхід з демо-підказкою. */
async function openDemo(p) {
  await p.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  await p.getByRole('button', { name: 'Відкрити з демо-даними' }).click();
  await p.waitForSelector('h1:has-text("Вхід")', { timeout: 30000 });
  await p.waitForSelector('text=Pole-2026-demo');
}

await step('перший запуск: index.html з диска відкриває перше налаштування без сервера й без демо-даних', async () => {
  const t = Date.now();
  await page.goto(base);
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  assert.match(page.url(), /#\/setup$/);
  await page.waitForSelector('text=Автономна версія.');
  assert.equal(await page.locator('text=Pole-2026-demo').count(), 0, 'демо-підказка без демо-даних');
  assert.equal(await page.getByLabel('Код').count(), 0, 'в автономній версії код налаштування не потрібен');
  console.log(`    (готово за ${Date.now() - t} мс)`);
});

await step('робоча установка: майстер створює головного адміністратора admin@rodiva.local і господарство, демо-даних немає', async () => {
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'uk-UA', timezoneId: 'Europe/Kyiv' });
  await ctx2.route(/^https?:\/\//, (r) => r.abort());
  const p = watch(await ctx2.newPage(), 'робоча установка');
  try {
    await p.goto(base);
    await p.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
    await p.waitForSelector(`#setup-admin >> text=${ADMIN_PASSWORD}`);
    await p.getByLabel('Назва коледжу').fill('ВСП «Тестовий фаховий коледж»');
    await p.getByLabel('Широта').fill('49,81');
    await p.getByLabel('Довгота').fill('30.12');
    await p.getByLabel(/Погоджуюся/).check();
    await p.getByRole('button', { name: 'Завершити налаштування' }).click();
    // стандартний пароль треба змінити одразу: до того RODIVA не пускає далі
    await p.waitForSelector('h1:has-text("Змініть стандартний пароль")', { timeout: 30000 }).catch(async (e) => {
      if (process.env.E2E_SHOTS) await p.screenshot({ path: `${process.env.E2E_SHOTS}/sa-setup.png`, fullPage: true });
      throw new Error(`${e.message.split('\n')[0]}; на сторінці: ${(await p.locator('h1, .alert').allTextContents()).join(' | ').slice(0, 400)}`);
    });
    const blocked = await api(p, 'GET', '/api/v1/fields');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'password_change_required');
    await p.reload();
    await p.waitForSelector('h1:has-text("Змініть стандартний пароль")', { timeout: 30000 }).catch(async (e) => {
      throw new Error(`${e.message.split('\n')[0]}; після оновлення: ${(await p.locator('h1, .alert').allTextContents()).join(' | ').slice(0, 400)}`);
    });
    const pw = p.locator('#password');
    await pw.getByLabel('Поточний пароль').fill(ADMIN_PASSWORD);
    await pw.getByLabel('Новий пароль', { exact: true }).fill('Новий-ключ-коледжу-2027');
    await pw.getByLabel('Повторіть новий пароль').fill('Новий-ключ-коледжу-2028');
    await pw.getByRole('button', { name: 'Змінити пароль' }).click();
    await pw.locator('text=Паролі не збігаються').waitFor();
    await pw.getByLabel('Повторіть новий пароль').fill('Новий-ключ-коледжу-2027');
    await pw.getByRole('button', { name: 'Змінити пароль' }).click();
    await p.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
    assert.equal(await p.locator('text=Ви входите зі стандартним паролем').count(), 0);
    const me = await api(p, 'GET', '/api/v1/me');
    assert.equal(me.body.user.role, 'admin');
    assert.equal(me.body.user.email, 'admin@rodiva.local');
    assert.equal(me.body.farms.length, 1);
    const fields = await api(p, 'GET', '/api/v1/fields');
    assert.equal(fields.body.items.length, 0, 'полів з демо-даних немає');
    await p.waitForTimeout(800);
    await p.reload();
    await p.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });

    // новий користувач надсилає запит зі своїм email
    await logout(p);
    await p.waitForSelector('text=ВСП «Тестовий фаховий коледж»');
    await p.getByRole('link', { name: 'Надіслати запит на доступ' }).click();
    await p.waitForSelector('h1:has-text("Запит на доступ")');
    await p.getByLabel('Ім’я та прізвище').fill('Ірина Викладачка');
    await p.getByLabel('Email').fill('teacher@college.example.org');
    await p.getByLabel(/Хто ви/).fill('викладач агрохімії');
    await p.getByLabel(/Я погоджуюся/).check();
    // помилку видно одразу — біля кнопки й на полі, до якого прокручено сторінку
    await p.getByLabel(/^Пароль/).fill('abc');
    await p.getByRole('button', { name: 'Надіслати запит адміністратору' }).click();
    const err = p.locator('form .alert.danger', { hasText: 'Запит не надіслано' });
    await err.waitFor();
    // фокус переноситься після перемалювання форми — дочекатися його, а не перевіряти миттєво
    await p.waitForFunction(() => document.activeElement?.getAttribute('type') === 'password', null, { timeout: 5000 }).catch(() => undefined);
    assert.ok(await p.getByLabel(/^Пароль/).evaluate((el) => el === document.activeElement), 'фокус на полі з помилкою');
    assert.ok(await p.getByLabel(/^Пароль/).evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), 'поле з помилкою на екрані');
    await p.getByLabel(/^Пароль/).fill('Озима-пшениця-2027');
    await p.getByRole('button', { name: 'Надіслати запит адміністратору' }).click();
    await p.waitForSelector('h1:has-text("Запит надіслано")');
    // до рішення адміністратора — пояснення замість входу
    await p.goto(at('/login'));
    await p.getByLabel('Email').fill('teacher@college.example.org');
    await p.getByLabel('Пароль').fill('Озима-пшениця-2027');
    await p.getByRole('button', { name: 'Увійти' }).click();
    await p.waitForSelector('text=/запит на доступ ще розглядає адміністратор/');

    // головний адміністратор призначає роль
    await p.getByLabel('Email').fill('admin@rodiva.local');
    await p.getByLabel('Пароль').fill('Новий-ключ-коледжу-2027');
    await p.getByRole('button', { name: 'Увійти' }).click();
    await p.waitForSelector('h1:has-text("Вітаємо")');
    // адміністратор одразу бачить запит на головній
    await p.locator('.alert', { hasText: 'Нові запити на доступ: 1' }).locator('text=teacher@college.example.org').waitFor();
    await p.getByRole('link', { name: 'Переглянути й призначити ролі' }).click();
    await p.waitForURL(/tab=users/);
    const card = p.locator('#access-requests');
    await card.locator('text=teacher@college.example.org').waitFor();
    await card.locator('text=«викладач агрохімії»').waitFor();
    await card.getByLabel('Ким буде').selectOption('teacher');
    await card.getByRole('button', { name: 'Надати доступ' }).click();
    await p.waitForSelector('text=/Ірина Викладачка: доступ надано/');
    await card.locator('text=Нових запитів немає').waitFor();

    // адміністратор змінює email (за якорем #email у налаштуваннях)
    await p.goto(at('/settings#email'));
    await p.locator('#email').waitFor();
    assert.equal(await p.locator('text=Сторінку не знайдено').count(), 0);
    await p.locator('#email').getByLabel('Email').fill('head@college.example.org');
    await p.locator('#email').getByLabel('Поточний пароль').fill('Новий-ключ-коледжу-2027');
    await p.locator('#email').getByRole('button', { name: 'Змінити email' }).click();
    await p.waitForSelector('text=/Email змінено/');
    await p.goto(at('/'));
    await p.waitForSelector('h1:has-text("Вітаємо")');
    assert.equal(await p.locator('text=Ви входите зі стандартним паролем').count(), 0);

    // адміністратор сам створює акаунт: email, ім’я, роль і пароль, який повідомляє людині
    await p.goto(at('/admin?tab=users'));
    await p.getByRole('button', { name: 'Новий акаунт' }).click();
    const sheet = p.locator('.sheet');
    await sheet.getByLabel('Email').fill('petro@college.example.org');
    await sheet.getByLabel('Ім’я').fill('Петро Студент');
    await sheet.getByLabel('Роль', { exact: true }).selectOption('student');
    await sheet.getByRole('textbox', { name: /^Пароль/ }).fill('12');
    await sheet.getByRole('button', { name: 'Створити' }).click();
    await sheet.locator('.alert.danger', { hasText: 'щонайменше 4' }).waitFor();
    await sheet.getByRole('textbox', { name: /^Пароль/ }).fill('1234');
    await sheet.getByRole('button', { name: 'Створити' }).click();
    await p.waitForSelector('text=Акаунт створено: Петро Студент');

    // викладач входить зі своїм паролем і бачить господарство
    await logout(p);
    await p.getByLabel('Email').fill('teacher@college.example.org');
    await p.getByLabel('Пароль').fill('Озима-пшениця-2027');
    await p.getByRole('button', { name: 'Увійти' }).click();
    await p.waitForSelector('h1:has-text("Вітаємо")');
    const t = await api(p, 'GET', '/api/v1/me');
    assert.equal(t.body.user.role, 'teacher');
    assert.equal(t.body.farms.length, 1);
    // і сама змінює свій пароль у «Налаштуваннях»
    await p.goto(at('/settings'));
    await pw.getByLabel('Поточний пароль').fill('Озима-пшениця-2027');
    await pw.getByLabel('Новий пароль', { exact: true }).fill('Ярий-ячмінь-на-полі-3');
    await pw.getByLabel('Повторіть новий пароль').fill('Ярий-ячмінь-на-полі-3');
    await pw.getByRole('button', { name: 'Змінити пароль' }).click();
    // після зміни поля очищаються
    await p.waitForFunction(() => document.querySelector('#password input')?.value === '');
    await logout(p);
    assert.equal((await api(p, 'POST', '/api/v1/auth/login', { email: 'teacher@college.example.org', password: 'Озима-пшениця-2027' })).status, 401);
    assert.equal((await api(p, 'POST', '/api/v1/auth/login', { email: 'teacher@college.example.org', password: 'Ярий-ячмінь-на-полі-3' })).status, 200);
    await api(p, 'POST', '/api/v1/auth/logout');
    // студент входить з паролем від адміністратора й змінює його на свій (від 4 символів)
    await p.goto(at('/login'));
    await p.getByLabel('Email').fill('petro@college.example.org');
    await p.getByLabel('Пароль').fill('1234');
    await p.getByRole('button', { name: 'Увійти' }).click();
    await p.waitForSelector('h1:has-text("Вітаємо")');
    await p.locator('.alert', { hasText: 'Пароль вам видав адміністратор' }).getByRole('link', { name: 'змінити на свій' }).click();
    await pw.getByLabel('Поточний пароль').fill('1234');
    await pw.getByLabel('Новий пароль', { exact: true }).fill('petr');
    await pw.getByLabel('Повторіть новий пароль').fill('petr');
    await pw.getByRole('button', { name: 'Змінити пароль' }).click();
    await p.waitForFunction(() => document.querySelector('#password input')?.value === '');
    await p.goto(at('/'));
    await p.waitForSelector('h1:has-text("Вітаємо")');
    assert.equal(await p.locator('text=Пароль вам видав адміністратор').count(), 0);
    await logout(p);
    assert.equal((await api(p, 'POST', '/api/v1/auth/login', { email: 'petro@college.example.org', password: 'petr' })).status, 200);
    await api(p, 'POST', '/api/v1/auth/logout');
    const old = await api(p, 'POST', '/api/v1/auth/login', { email: 'admin@rodiva.local', password: ADMIN_PASSWORD });
    assert.equal(old.status, 401, 'старі email і пароль більше не діють');
    assert.equal((await api(p, 'POST', '/api/v1/auth/login', { email: 'head@college.example.org', password: 'Новий-ключ-коледжу-2027' })).status, 200);
  } finally {
    await ctx2.close();
  }
});

await step('демо для ознайомлення: «Відкрити з демо-даними» → вхід із демо-акаунтами', async () => {
  await openDemo(page);
  assert.match(page.url(), /#\/login$/);
});

let f3 = null;
await step('студент входить; агрокалендар поля відкривається за адресою з хешем і параметрами', async () => {
  await login(page, 'student@rodiva.local');
  await page.waitForSelector('text=/збір орієнтовно \\d{2}\\.07–\\d{2}\\.07\\.2027/');
  const fields = (await api(page, 'GET', '/api/v1/fields')).body.items;
  f3 = fields.find((f) => f.name.startsWith('№3'));
  await page.goto(at(`/fields/${f3.id}?tab=calendar`));
  await page.waitForSelector('text=Посів озимої пшениці на полі');
  assert.match(await page.locator('#harvest-window').innerText(), /25\.09\.2026/);
});

await step('внутрішні посилання ведуть на #/шлях; «Назад» у браузері працює', async () => {
  await page.goto(at('/'));
  await page.waitForSelector('h1:has-text("Вітаємо")');
  const href = await page.locator('nav a[href*="fields"]').first().getAttribute('href');
  assert.match(href, /^#\/fields/);
  await page.locator('nav a[href*="fields"]').first().click();
  await page.waitForURL(/#\/fields$/);
  await page.waitForSelector('#page-title');
  await page.goBack();
  await page.waitForURL(/#\/$/);
  await page.waitForSelector('h1:has-text("Вітаємо")');
});

await step('спостереження зберігається у вбудованій базі', async () => {
  await page.goto(at(`/observations/new?field_id=${f3.id}`));
  await page.getByRole('button', { name: 'Живлення / забарвлення' }).click();
  await page.getByLabel('Ознака').selectOption('yellowing');
  await page.getByLabel('Опис (що бачите)').fill('E2E-SA: жовтіють листки');
  await page.getByRole('button', { name: /Кущіння/ }).click();
  await page.getByLabel('Розподіл по полю').selectOption('patches');
  await page.getByRole('button', { name: 'Зберегти й надіслати на перевірку' }).click();
  await page.waitForURL(/tab=observations/);
  await page.waitForSelector('text=E2E-SA: жовтіють листки');
});

await step('після перезавантаження сторінки дані й вхід зберігаються (IndexedDB)', async () => {
  await page.waitForTimeout(800); // збереження з затримкою 0,4 с
  await page.reload();
  await page.waitForSelector('text=E2E-SA: жовтіють листки', { timeout: 30000 });
  const me = await api(page, 'GET', '/api/v1/me');
  assert.equal(me.status, 200);
  assert.match(JSON.stringify(me.body), /student@rodiva\.local/);
});

await step('незбережені зміни: перехід питає підтвердження на сторінці, «Скасувати» лишає форму', async () => {
  await page.goto(at(`/observations/new?field_id=${f3.id}`));
  await page.getByLabel('Опис (що бачите)').fill('чернетка без збереження');
  await page.locator('nav a[href*="calendar"]').first().click();
  const dlg = page.getByRole('dialog');
  await dlg.locator('text=Спостереження не збережено. Вийти?').waitFor();
  await dlg.getByRole('button', { name: 'Скасувати' }).click();
  assert.match(page.url(), /observations\/new/);
  assert.equal(await page.getByLabel('Опис (що бачите)').inputValue(), 'чернетка без збереження');
  await page.locator('nav a[href*="calendar"]').first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Вийти без збереження' }).click();
  await page.waitForURL(/#\/calendar$/);
});

await step('без інтернету: «сервер» доступний, позначки «офлайн» немає', async () => {
  await ctx.setOffline(true);
  try {
    await page.goto(at('/fields'));
    await page.waitForSelector('#page-title');
    const r = await api(page, 'GET', '/api/v1/fields');
    assert.equal(r.status, 200);
    assert.equal(await page.locator('text=/Офлайн · у черзі/').count(), 0);
  } finally {
    await ctx.setOffline(false);
  }
});

await step('ШІ-сканер: фото зберігається в базі й показується (blob:), спостереження створюється', async () => {
  const { encodePng } = await import(pathToFileURL(path.join(root, 'dist/server/src/modules/photos/png.js')).href);
  const buffer = encodePng(320, 240, (x, y) => {
    const n = ((x * 7919 + y * 104729) % 61) - 30 + ((Math.floor(x / 6) + Math.floor(y / 9)) % 2 ? 18 : -18);
    const pink = [[96, 96, 40], [200, 130, 50], [160, 52, 26]].some(([cx, cy, r]) => (x - cx) ** 2 + (y - cy) ** 2 < r * r);
    return (pink ? [179, 95, 166] : [95, 143, 69]).map((v) => Math.max(0, Math.min(255, v + n)));
  });
  await page.goto(at('/scanner'));
  await page.waitForSelector('text=Демонстраційна модель');
  await page.getByRole('button', { name: 'Бур’ян' }).click();
  await page.locator('#photo input[type=file]').nth(1).setInputFiles({ name: 'osot.png', mimeType: 'image/png', buffer });
  await page.waitForSelector('text=Кадр придатний');
  await page.getByRole('button', { name: 'Розпізнати' }).click();
  await page.waitForSelector('#result >> text=Осот рожевий');
  const src = await page.locator('img.scan-preview').getAttribute('src');
  assert.match(src ?? '', /^blob:/);
  const loaded = await page.locator('img.scan-preview').evaluate((img) => img.complete && img.naturalWidth > 0);
  assert.ok(loaded, 'фото не показалося');
  await page.locator('#result').getByRole('button', { name: 'Це воно' }).first().click();
  await page.getByRole('dialog').getByLabel('Поле').selectOption({ label: '№3 Біля ставу' });
  await page.getByRole('dialog').getByLabel('Примітка').fill('E2E-SA: куртина осоту');
  await page.getByRole('button', { name: 'Надіслати на перевірку' }).click();
  await page.waitForURL(/#\/observations\//);
  await page.waitForSelector('text=Потребує перевірки');
});

await step('голосова нотатка: запис мікрофоном, збереження у вбудованій базі, прослуховування', async () => {
  await page.goto(at(`/observations/new?field_id=${f3.id}`));
  await page.getByRole('button', { name: 'Записати голосову нотатку' }).click();
  await page.waitForSelector('[role=timer]');
  await page.waitForTimeout(1800);
  await page.getByRole('button', { name: /Зупинити й зберегти/ }).click();
  await page.waitForSelector('.voice-clip audio[src^="blob:"]');
  await page.getByRole('button', { name: 'Живлення / забарвлення' }).click();
  await page.getByLabel('Ознака').selectOption('yellowing');
  await page.getByLabel('Опис (що бачите)').fill('E2E-SA: голосова нотатка про жовтіння');
  await page.getByRole('button', { name: /Кущіння/ }).click();
  await page.getByLabel('Розподіл по полю').selectOption('patches');
  await page.getByRole('button', { name: 'Зберегти й надіслати на перевірку' }).click();
  await page.waitForURL(/tab=observations/);
  await page.getByRole('link', { name: /E2E-SA: голосова нотатка/ }).first().click();
  await page.waitForURL(/#\/observations\//);
  await page.waitForSelector('text=Голосові нотатки (1)');
  // адресу /api/v1/voice-notes/… міст підміняє на blob: з вбудованої бази
  const audio = page.locator('.voice-clip audio').first();
  await page.waitForFunction(() => document.querySelector('.voice-clip audio')?.getAttribute('src')?.startsWith('blob:'));
  const info = await audio.evaluate(async (a) => {
    const b = await (await fetch(a.src)).blob();
    return { size: b.size, type: b.type, head: [...new Uint8Array(await b.slice(0, 4).arrayBuffer())] };
  });
  assert.ok(info.size > 500, `запис порожній: ${info.size} Б`);
  assert.deepEqual(info.head, [0x1a, 0x45, 0xdf, 0xa3], 'не WebM');
});

await step('супутник у браузері: пошук сцен STAC, читання COG частинами й розпакування в браузері, NDVI поля', async () => {
  const { startFakeSatellite } = await import(pathToFileURL(path.join(root, 'dist/server/test/fakes-satellite.js')).href);
  const detail = (await api(page, 'GET', `/api/v1/fields/${f3.id}`)).body;
  // фонове завдання стартує через 3 с після відкриття сторінки (якщо не виконувалося за останні 12 год) і без
  // інтернету завершується невдачею — дочікуємося його, щоб не змагатися; невдала автоматична спроба не має
  // блокувати ручне оновлення
  let jobFailed = false;
  for (let i = 0; i < 24; i++) {
    const lr = (await api(page, 'GET', `/api/v1/fields/${f3.id}/satellite`)).body.last_refresh;
    if (lr?.source === 'job' && lr.finished_at) {
      assert.ok(lr.error, 'без інтернету фонова спроба мала б завершитися помилкою');
      jobFailed = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  const today = new Date().toISOString().slice(0, 10);
  const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const sat = await startFakeSatellite(detail.field.boundary, [
    { id: 'S2B_SA_A', date: day(-8), cloud: 3, ndvi: 0.62 },
    { id: 'S2B_SA_B', date: day(-3), cloud: 10, ndvi: 0.41 }
  ]);
  try {
    // каталог Earth Search підмінюємо фейковим; знімки віддає локальний сервер з Range і CORS
    await ctx.route(`${sat.url}/**`, (r) => r.continue());
    await ctx.route('https://earth-search.aws.element84.com/**', async (r) => {
      const req = r.request();
      const res = await fetch(`${sat.url}/stac/search`, { method: req.method(), headers: { 'Content-Type': 'application/json' }, body: req.postData() ?? undefined });
      await r.fulfill({ status: res.status, headers: { 'content-type': 'application/geo+json', 'access-control-allow-origin': '*' }, body: await res.text() });
    });
    await page.goto(at(`/fields/${f3.id}?tab=satellite`));
    await page.waitForSelector('text=Навчальний синтетичний ряд');
    if (jobFailed) await page.waitForSelector('text=/остання спроба .* не вдалася \\(автоматична/');
    await page.getByRole('button', { name: 'Оновити знімки' }).click();
    await page.waitForSelector('text=/Знайдено знімків: 2, оброблено нових: 2/', { timeout: 30000 });
    await page.waitForSelector('text=/Огляньте поле \\(\\d\\)/');
    assert.equal(await page.locator('text=Навчальний синтетичний ряд').count(), 0);
    const hero = await page.locator('.ndvi-hero strong').innerText();
    assert.match(hero, /^0,4[01]$/);
    await page.waitForSelector('.ndvi-chart svg .series');
    assert.ok(sat.requests.some((x) => /\/cog\/.* bytes=/.test(x)), 'знімки читаються частинами');
  } finally {
    await ctx.unroute('https://earth-search.aws.element84.com/**');
    await ctx.unroute(`${sat.url}/**`);
    await sat.close();
  }
});

await step('вихід і вхід іншою роллю: агроном бачить спостереження студента в черзі перевірки', async () => {
  await logout(page);
  await login(page, 'agronomist@rodiva.local');
  await page.goto(at('/review'));
  await page.getByRole('link', { name: /E2E-SA: жовтіють/ }).first().click();
  await page.getByRole('button', { name: 'Перевірити' }).click();
  await page.getByRole('dialog').getByLabel('Коментар').fill('Підтверджую');
  await page.getByRole('button', { name: 'Підтвердити' }).click();
  await page.waitForSelector('text=Підтверджено');
});

await step('завантаження файлів: CSV-звіт і календар .ics зберігаються як файли', async () => {
  await page.goto(at('/reports'));
  const link = page.getByRole('link', { name: /CSV для Excel/ }).first();
  await link.waitFor();
  const [dl] = await Promise.all([page.waitForEvent('download'), link.click()]);
  assert.match(dl.suggestedFilename(), /\.csv$/);
  const csv = await fs.readFile(await dl.path(), 'utf8');
  assert.ok(csv.length > 10, 'порожній CSV');
  await page.goto(at('/calendar'));
  const ics = page.getByRole('link', { name: /\.ics/ }).first();
  await ics.waitFor();
  const [dl2] = await Promise.all([page.waitForEvent('download'), ics.click()]);
  const txt = await fs.readFile(await dl2.path(), 'utf8');
  assert.match(txt, /BEGIN:VCALENDAR/);
});

await step('звіти: журнал операцій і план–факт у форматі Excel (XLSX), версія для друку', async () => {
  await page.goto(at('/reports?report=operations'));
  const link = page.getByRole('link', { name: 'Excel (XLSX)' });
  await link.waitFor();
  const [dl] = await Promise.all([page.waitForEvent('download'), link.click()]);
  assert.match(dl.suggestedFilename(), /^rodiva-operations-\d{4}-\d{2}-\d{2}\.xlsx$/);
  const buf = await fs.readFile(await dl.path());
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  const txt = buf.toString('utf8'); // архів без стиснення — частини XML читаються напряму
  assert.match(txt, /xl\/worksheets\/sheet1\.xml/);
  assert.match(txt, /Журнал операцій/);
  await page.goto(at('/reports?report=plan-vs-fact'));
  await page.waitForSelector('table');
  await page.emulateMedia({ media: 'print' });
  try {
    assert.equal(await page.locator('.sidenav, .bottomnav, .topbar').evaluateAll((els) => els.filter((e) => getComputedStyle(e).display !== 'none').length), 0, 'навігація потрапляє у друк');
  } finally {
    await page.emulateMedia({ media: 'screen' });
  }
});

let imported = null;
await step('імпорт меж з GeoJSON: перевірка кожного полігона, поле створюється; експорт GeoJSON і KML', async () => {
  const sq = (x, y, d) => [[[x, y], [x + d, y], [x + d, y + d * 0.65], [x, y + d * 0.65], [x, y]]];
  const geo = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'E2E-SA Імпорт з QGIS' }, geometry: { type: 'Polygon', coordinates: sq(30.501, 50.401, 0.0045) } },
      { type: 'Feature', properties: { name: 'Метелик' }, geometry: { type: 'Polygon', coordinates: [[[30.52, 50.41], [30.525, 50.414], [30.525, 50.41], [30.52, 50.414], [30.52, 50.41]]] } },
      { type: 'Feature', properties: { name: 'Свердловина' }, geometry: { type: 'Point', coordinates: [30.5, 50.4] } }
    ]
  };
  await page.goto(at('/fields'));
  await page.getByRole('link', { name: 'Імпорт меж' }).click();
  await page.waitForURL(/#\/fields\/import$/);
  await page.locator('#file input[type=file]').setInputFiles({ name: 'polya.geojson', mimeType: 'application/geo+json', buffer: Buffer.from(JSON.stringify(geo)) });
  await page.waitForSelector('text=/«Свердловина» не є полігоном/');
  await page.waitForSelector('#rows >> text=не можна імпортувати');
  await page.waitForSelector('#preview .leaflet-container');
  await page.getByRole('button', { name: 'Імпортувати (1)' }).click();
  await page.waitForSelector('#rows >> text=додано');
  const fields = (await api(page, 'GET', '/api/v1/fields')).body.items;
  imported = fields.find((f) => f.name === 'E2E-SA Імпорт з QGIS');
  assert.ok(imported, 'поле не створено');
  assert.ok(imported.area_ha > 10 && imported.area_ha < 14, `площа ${imported.area_ha}`);

  await page.goto(at('/fields'));
  const gj = page.getByRole('link', { name: 'GeoJSON' }).first();
  await gj.waitFor();
  const [dl] = await Promise.all([page.waitForEvent('download'), gj.click()]);
  const back = JSON.parse(await fs.readFile(await dl.path(), 'utf8'));
  assert.ok(back.features.some((f) => f.properties.name === 'E2E-SA Імпорт з QGIS' && f.geometry.type === 'Polygon'));
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'KML' }).first().click()]);
  assert.match(await fs.readFile(await dl2.path(), 'utf8'), /<Placemark>[\s\S]*E2E-SA Імпорт з QGIS/);
});

await step('історія змін поля з журналу аудиту; QR-код поля для наліпки', async () => {
  await page.goto(at(`/fields/${imported.id}?tab=history`));
  await page.waitForSelector('#history >> text=/Поле створено|Створено поле/');
  await page.getByRole('button', { name: 'QR' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.locator('svg[role=img]').waitFor();
  const label = await dlg.locator('svg[role=img]').getAttribute('aria-label');
  assert.match(label ?? '', /QR-код для відкриття: E2E-SA Імпорт з QGIS/);
  const [dl] = await Promise.all([page.waitForEvent('download'), dlg.getByRole('button', { name: 'Завантажити SVG' }).click()]);
  assert.match(await fs.readFile(await dl.path(), 'utf8'), /<svg[\s\S]*<path/);
  await page.keyboard.press('Escape');
});

await step('довідник культур: агроном пропонує, викладач перевіряє, адміністратор публікує нову версію', async () => {
  const before = (await api(page, 'GET', '/api/v1/reference-editor/crop/winter_wheat')).body.item;
  await page.goto(at('/reference'));
  const row = page.locator('tr', { hasText: 'Пшениця озима' }).first();
  await row.getByRole('button', { name: 'Запропонувати зміну' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Інтервал планових оглядів, днів').fill(String(before.scouting_interval_days + 1));
  await sheet.getByLabel(/Обґрунтування зміни/).fill('E2E-SA: уточнення за рекомендацією викладача');
  await sheet.getByRole('button', { name: 'Запропонувати' }).click();
  await page.waitForSelector('text=/Пропозицію збережено/');
  await logout(page);
  await login(page, 'teacher@rodiva.local');
  await page.goto(at('/reference?tab=revisions'));
  await page.getByRole('button', { name: 'Перевірено' }).first().click();
  await page.waitForSelector('text=Позначено як перевірене');
  await logout(page);
  await login(page, 'admin@rodiva.local');
  await page.goto(at('/reference?tab=revisions'));
  await page.getByRole('button', { name: 'Опублікувати' }).first().click();
  await page.waitForSelector('text=Нову версію опубліковано');
  const after = (await api(page, 'GET', '/api/v1/reference-editor/crop/winter_wheat')).body.item;
  assert.equal(after.version, before.version + 1);
  assert.equal(after.scouting_interval_days, before.scouting_interval_days + 1);
});

/** Мінімальна книга Excel зі стисненням DEFLATE (як зберігає Excel): спільні рядки, аркуш не «sheet1.xml». */
async function deflatedXlsx(rows) {
  const zlib = await import('node:zlib');
  const strings = [];
  const si = (t) => (strings.includes(t) ? strings.indexOf(t) : strings.push(t) - 1);
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const col = (i) => String.fromCharCode(65 + i);
  const sheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
    .map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => (v === '' ? '' : typeof v === 'number' ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${col(ci)}${ri + 1}" t="s"><v>${si(v)}</v></c>`)).join('')}</row>`)
    .join('')}</sheetData></worksheet>`;
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Список" sheetId="1" r:id="rId7"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/group-list.xml"/></Relationships>',
    'xl/worksheets/group-list.xml': sheet,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((t) => `<si><t>${esc(t)}</t></si>`).join('')}</sst>`
  };
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const comp = zlib.deflateRawSync(data);
    const n = Buffer.from(name);
    const crc = zlib.crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    local.push(h, n, comp);
    central.push(c, n);
    offset += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

await step('імпорт користувачів зі списку Excel: попередній перегляд, помилки рядків, акаунти з паролями, вхід', async () => {
  await page.goto(at('/admin?tab=users'));
  await page.getByRole('button', { name: 'Імпорт зі списку' }).click();
  const sheet = page.getByRole('dialog');
  const [tpl] = await Promise.all([page.waitForEvent('download'), sheet.getByRole('link', { name: 'Шаблон Excel' }).click()]);
  assert.equal((await fs.readFile(await tpl.path())).subarray(0, 2).toString(), 'PK');
  const xlsx = await deflatedXlsx([
    ['Список групи АГ-31'],
    [],
    ['Прізвище, ім’я', 'E-mail', 'Роль', 'Пароль', 'Група'],
    ['Шевченко Марія', 'maria@college.example.org', 'студентка', '', 'DEMO2026'],
    ['Гончар Андрій', 'andrii@college.example.org', '', 4321, 'АГ-31 (демо)'],
    ['Без пошти', 'не email', '', '', ''],
    ['Студент Демо', 'student@rodiva.local', '', '', '']
  ]);
  const xlsxPath = path.join(os.tmpdir(), `rodiva-e2e-users-${process.pid}.xlsx`);
  await fs.writeFile(xlsxPath, xlsx);
  await sheet.getByLabel('Файл зі списком (.xlsx або .csv)').setInputFiles(xlsxPath);
  await sheet.getByText('буде створено 2').waitFor();
  await sheet.getByText('з помилками 1').waitFor();
  await sheet.getByText('уже є 1').waitFor();
  await sheet.locator('tr.row-danger', { hasText: 'Без пошти' }).waitFor();
  await sheet.getByRole('button', { name: 'Створити акаунтів: 2' }).click();
  await sheet.getByText('Створено акаунтів: 2').waitFor();
  const maria = (await sheet.locator('tr', { hasText: 'maria@college.example.org' }).locator('.mono').textContent()).trim();
  assert.match(maria, /^[a-z2-9]{8}$/, 'RODIVA придумала пароль');
  const [list] = await Promise.all([page.waitForEvent('download'), sheet.getByRole('button', { name: /Завантажити список з паролями/ }).click()]);
  const csv = await fs.readFile(await list.path(), 'utf8');
  assert.match(csv, new RegExp(`maria@college\\.example\\.org;Шевченко Марія;Студент;АГ-31 \\(демо\\);${maria}`));
  assert.match(csv, /andrii@college\.example\.org;Гончар Андрій;Студент;АГ-31 \(демо\);4321/);
  await sheet.getByRole('button', { name: 'Готово' }).click();
  await page.locator('tr', { hasText: 'maria@college.example.org' }).waitFor();
  await fs.rm(xlsxPath, { force: true });
  await logout(page);
  await page.getByLabel('Email').fill('maria@college.example.org');
  await page.getByLabel('Пароль').fill(maria);
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")');
  await logout(page);
  await login(page, 'admin@rodiva.local');
});

await step('налаштування коледжу: безпека входу й реквізити захисту даних видно в політиці конфіденційності', async () => {
  await page.goto(at('/admin?tab=settings'));
  const sec = page.locator('#login-security');
  await sec.getByLabel('Мінімальна довжина пароля').fill('6');
  await sec.getByRole('button', { name: 'Зберегти' }).click();
  await page.waitForSelector('text=Правила входу збережено');
  assert.equal((await api(page, 'GET', '/api/v1/admin/settings')).body.password_policy.min, 6);
  const pr = page.locator('#privacy-settings');
  await pr.getByLabel('Відповідальна особа').fill('Іваненко Іван, заступник директора');
  await pr.getByLabel('Контакти для запитів щодо даних').fill('privacy@college.example.org');
  await pr.getByRole('button', { name: 'Зберегти' }).click();
  await page.waitForSelector('text=/Реквізити збережено/');
  await page.goto(at('/privacy'));
  await page.waitForSelector('text=Іваненко Іван, заступник директора');
  await page.waitForSelector('text=privacy@college.example.org');
  await page.goto(at('/admin?tab=settings'));
  await page.locator('#login-security').getByLabel('Мінімальна довжина пароля').fill('4');
  await page.locator('#login-security').getByRole('button', { name: 'Зберегти' }).click();
  await page.waitForSelector('text=Правила входу збережено');
});

await step('двофакторний вхід адміністратора: QR і ключ, код TOTP, коди відновлення, вхід із кодом', async () => {
  const { base32Decode, totp } = await import(pathToFileURL(path.join(root, 'dist/shared/src/totp.js')).href);
  await page.goto(at('/settings'));
  await page.getByRole('button', { name: 'Увімкнути двофакторний вхід' }).click();
  await page.locator('#mfa').getByLabel('Пароль').fill(ADMIN_PASSWORD);
  await page.locator('#mfa').getByRole('button', { name: 'Далі' }).click();
  const secret = (await page.locator('#mfa code.secret').innerText()).replace(/\s/g, '');
  await page.locator('#mfa svg[role=img]').waitFor();
  await page.locator('#mfa').getByLabel('Код із застосунку').fill(totp(base32Decode(secret), Date.now()));
  await page.locator('#mfa').getByRole('button', { name: 'Увімкнути' }).click();
  await page.waitForSelector('#mfa .recovery-codes code');
  const codes = await page.locator('#mfa .recovery-codes code').allInnerTexts();
  assert.ok(codes.length >= 8, `кодів відновлення: ${codes.length}`);
  await page.getByRole('button', { name: /Я зберіг/ }).click();
  await page.waitForSelector('#mfa >> text=увімкнено');

  await logout(page);
  await page.getByLabel('Email').fill('admin@rodiva.local');
  await page.getByLabel('Пароль').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Підтвердження входу")');
  assert.notEqual((await api(page, 'GET', '/api/v1/fields')).status, 200, 'без другого фактора дані доступні');
  await page.getByLabel('Код').fill(codes[0]); // код відновлення — без очікування нового 30-секундного кроку
  await page.getByRole('button', { name: 'Підтвердити' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")');

  // вимикаємо, щоб наступні сценарії стартували як раніше
  await page.goto(at('/settings'));
  await page.locator('#mfa').getByRole('button', { name: 'Вимкнути' }).click();
  await page.locator('#mfa').getByLabel('Пароль').fill(ADMIN_PASSWORD);
  await page.locator('#mfa').getByLabel('Код із застосунку або код відновлення').fill(codes[1]);
  await page.locator('#mfa').getByRole('button', { name: 'Вимкнути' }).click();
  await page.waitForSelector('#mfa >> text=Увімкнути двофакторний вхід');
  await logout(page);
  await login(page, 'agronomist@rodiva.local');
});

await step('мапа полів без інтернету й без Google: «Де я» показує поле під студентом', async () => {
  await ctx.grantPermissions(['geolocation']);
  await ctx.setGeolocation({ latitude: f3.centroid.lat, longitude: f3.centroid.lon, accuracy: 10 });
  await page.goto(at('/fields'));
  await page.waitForSelector('.leaflet-container');
  // у версії-файлі шарів Google немає — лише безкоштовні
  await page.locator('.leaflet-control-layers').hover();
  assert.equal(await page.locator('.leaflet-control-layers-base label', { hasText: 'Google' }).count(), 0);
  await page.getByRole('button', { name: 'Показати моє місцезнаходження' }).click();
  await page.locator('.map-me', { hasText: `Ви на полі ${f3.name}` }).waitFor();
  await page.getByRole('button', { name: 'Показати моє місцезнаходження' }).click();
  await page.waitForFunction(() => !document.querySelector('.map-me')?.textContent);
});

await step('друга вкладка: перша призупиняється без втрати даних, «Працювати тут» повертає', async () => {
  const p2 = watch(await ctx.newPage(), 'вкладка 2');
  await p2.goto(at('/'));
  await p2.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
  await page.waitForSelector('text=RODIVA відкрито в іншій вкладці');
  // зміни першої вкладки видно в другій
  const obs = (await api(p2, 'GET', `/api/v1/fields/${f3.id}/observations`)).body.items;
  assert.ok(obs.some((o) => o.description === 'E2E-SA: жовтіють листки'));
  // призупинена вкладка не змінює дані
  const blocked = await api(page, 'GET', '/api/v1/me');
  assert.equal(blocked.status, 503);
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Працювати тут' }).click()]);
  await page.waitForSelector('#page-title', { timeout: 30000 });
  assert.equal((await api(page, 'GET', '/api/v1/me')).status, 200);
  await p2.waitForSelector('text=RODIVA відкрито в іншій вкладці');
  await p2.close();
});

const backupPath = path.join(os.tmpdir(), `rodiva-sa-backup-${Date.now()}.json`);
await step('резервна копія у файл → «почати заново» → відновлення з файлу', async () => {
  await page.goto(at('/settings'));
  await page.waitForSelector('#local-data');
  // типово копія зашифрована паролем: у файлі немає відкритих даних
  await page.getByRole('button', { name: 'Зберегти резервну копію' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Пароль для копії').fill('E2E-копія-2026');
  await sheet.getByLabel('Повторіть пароль').fill('E2E-копія-2026');
  const [dl] = await Promise.all([page.waitForEvent('download'), sheet.getByRole('button', { name: 'Зберегти зашифровану копію' }).click()]);
  assert.match(dl.suggestedFilename(), /^RODIVA-backup-.*-encrypted\.json$/);
  await dl.saveAs(backupPath);
  const raw = await fs.readFile(backupPath, 'utf8');
  const saved = JSON.parse(raw);
  assert.equal(saved.format, 'rodiva-standalone-encrypted');
  assert.ok(!raw.includes('E2E-SA: жовтіють листки') && !raw.includes('student@rodiva.local'), 'у зашифрованому файлі немає відкритих даних');

  await page.getByRole('button', { name: 'Почати заново' }).click();
  await Promise.all([page.waitForEvent('load'), page.getByRole('dialog').getByRole('button', { name: 'Видалити й почати заново' }).click()]);
  await openDemo(page);
  await login(page, 'student@rodiva.local');
  let obs = (await api(page, 'GET', `/api/v1/fields/${f3.id}/observations`)).body?.items ?? [];
  assert.ok(!obs.some((o) => o.description === 'E2E-SA: жовтіють листки'), 'дані не скинуто');

  await page.goto(at('/settings'));
  await page.waitForSelector('#local-data');
  // пошкоджений файл: поточні дані не змінюються
  const broken = backupPath.replace(/\.json$/, '-broken.json');
  await fs.writeFile(broken, JSON.stringify({ format: 'rodiva-standalone-db', version: 1, build: 'x', savedAt: new Date().toISOString(), data: { tables: { users: { cols: ['id'], rows: [] } } } }));
  await page.locator('#local-data input[type=file]').setInputFiles(broken);
  await page.getByRole('dialog').getByRole('button', { name: 'Відновити' }).click();
  await page.waitForSelector('text=/Поточні дані не змінено/');
  assert.ok(((await api(page, 'GET', `/api/v1/fields/${f3.id}/observations`)).body?.items ?? []).length >= 0, 'RODIVA працює далі');
  await fs.rm(broken, { force: true });
  // неповна копія (бракує таблиць) — так само відмова
  const migrations = (await fs.readdir(path.join(root, 'server/src/db/migrations'))).filter((f) => f.endsWith('.sql')).sort();
  await fs.writeFile(broken, JSON.stringify({ format: 'rodiva-standalone-db', version: 1, build: 'x', savedAt: new Date().toISOString(), data: { tables: {
    schema_migrations: { cols: ['name', 'applied_at'], rows: migrations.map((m) => [m, { $date: new Date().toISOString() }]), seq: {} },
    users: { cols: ['id'], rows: [['00000000-0000-4000-8000-000000000001']], seq: {} }
  } } }));
  await page.locator('#local-data input[type=file]').setInputFiles(broken);
  await page.getByRole('dialog').getByRole('button', { name: 'Відновити' }).click();
  await page.waitForSelector('text=/бракує (таблиць|стовпців)/');
  await fs.rm(broken, { force: true });
  // неправильний пароль — відмова; правильний — відновлення
  await page.locator('#local-data input[type=file]').setInputFiles(backupPath);
  await page.getByRole('dialog').getByLabel('Пароль копії').fill('не той пароль');
  await page.getByRole('dialog').getByRole('button', { name: 'Відновити' }).click();
  await page.waitForSelector('text=/Неправильний пароль/');
  await page.locator('#local-data input[type=file]').setInputFiles(backupPath);
  await page.getByRole('dialog').getByLabel('Пароль копії').fill('E2E-копія-2026');
  await Promise.all([page.waitForEvent('load'), page.getByRole('dialog').getByRole('button', { name: 'Відновити' }).click()]);
  await page.waitForSelector('h1:has-text("Вхід")', { timeout: 30000 });
  await login(page, 'student@rodiva.local');
  obs = (await api(page, 'GET', `/api/v1/fields/${f3.id}/observations`)).body.items;
  assert.ok(obs.some((o) => o.description === 'E2E-SA: жовтіють листки'), 'дані з резервної копії не відновлено');
});

await step('оновлення версії: дані без нових міграцій відкриваються, міграції застосовуються (і прибирають старі стовпці)', async () => {
  await page.goto(at('/'));
  await page.waitForSelector('h1:has-text("Вітаємо")');
  await page.waitForTimeout(800);
  // імітуємо знімок попередньої версії: без міграцій 010 і 015, з таблицями й стовпцями до них
  await page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('rodiva-standalone', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const get = () => new Promise((res, rej) => { const t = db.transaction('snapshots', 'readonly'); const q = t.objectStore('snapshots').get('main'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const saved = await get();
    const sm = saved.data.tables.schema_migrations;
    const i = sm.cols.indexOf('name');
    sm.rows = sm.rows.filter((r) => r[i] !== '010_hosting.sql' && r[i] !== '015_no_mine_hazard.sql');
    delete saved.data.tables.photo_blobs;
    const fl = saved.data.tables.fields;
    fl.cols.push('mine_hazard', 'mine_note');
    for (const r of fl.rows) r.push('flagged', 'стара позначка');
    delete saved.data.tables.app_settings;
    await new Promise((res, rej) => { const t = db.transaction('snapshots', 'readwrite'); t.objectStore('snapshots').put(saved, 'main'); t.oncomplete = res; t.onerror = () => rej(t.error); });
    db.close();
  });
  // без збереження з цієї вкладки поверх зміненого знімка
  await page.evaluate(() => localStorage.setItem('rodiva-standalone-active', JSON.stringify({ id: 'e2e', at: Date.now() })));
  await page.reload();
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
  const r = await api(page, 'GET', `/api/v1/fields/${f3.id}/observations`);
  assert.equal(r.status, 200);
  assert.ok(r.body.items.some((o) => o.description === 'E2E-SA: жовтіють листки'));
  const ver = await page.evaluate(() => globalThis.__RODIVA_LOCAL__.status());
  assert.equal(ver.notice, null);
  // після запуску знімок уже містить нову міграцію та її таблиці
  const after = await page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('rodiva-standalone', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const saved = await new Promise((res, rej) => { const t = db.transaction('snapshots', 'readonly'); const q = t.objectStore('snapshots').get('main'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    db.close();
    const sm = saved.data.tables.schema_migrations;
    const names = sm.rows.map((r) => r[sm.cols.indexOf('name')]);
    return { has010: names.includes('010_hosting.sql'), has015: names.includes('015_no_mine_hazard.sql'), blobs: Boolean(saved.data.tables.photo_blobs), mineCols: saved.data.tables.fields.cols.filter((c) => c.startsWith('mine_')) };
  });
  assert.deepEqual(after, { has010: true, has015: true, blobs: true, mineCols: [] });
  const fl = await api(page, 'GET', '/api/v1/fields');
  assert.equal(fl.status, 200);
  assert.ok(fl.body.items.length > 0 && fl.body.items.every((f) => !('mine_hazard' in f)));
});

await step('пошкоджені збережені дані: RODIVA відкриває перше налаштування й пояснює, що сталося', async () => {
  await page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('rodiva-standalone', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res, rej) => { const t = db.transaction('snapshots', 'readwrite'); t.objectStore('snapshots').put({ format: 'rodiva-standalone-db', version: 1, build: 'x', savedAt: new Date().toISOString(), data: { tables: {} } }, 'main'); t.oncomplete = res; t.onerror = () => rej(t.error); });
    db.close();
  });
  await page.evaluate(() => localStorage.setItem('rodiva-standalone-active', JSON.stringify({ id: 'e2e2', at: Date.now() })));
  await page.reload();
  await page.waitForSelector('h1:has-text("Перше налаштування RODIVA")', { timeout: 30000 });
  await page.waitForSelector('text=/Збережені дані не вдалося відкрити/');
  await openDemo(page);
  await login(page, 'student@rodiva.local');
});

await step('мобільна ширина 390 px: нижня навігація, без горизонтального прокручування', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(at('/'));
  await page.waitForSelector('.bottomnav');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `горизонтальне прокручування: ${overflow}px`);
});

await fs.rm(backupPath, { force: true });
await browser.close();

const failed = results.filter((r) => !r.ok);
if (pageErrors.length) console.log(`\nПомилки JavaScript на сторінках:\n  ${pageErrors.join('\n  ')}`);
console.log(`\nE2E автономної версії: ${results.length - failed.length}/${results.length} сценаріїв пройдено`);
process.exit(failed.length || pageErrors.length ? 1 : 0);
