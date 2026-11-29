#!/usr/bin/env node
// E2E-сценарії в браузері (ТЗ §22.1): студент / викладач / агроном, офлайн-черга, доступ до чужого поля.
// Потрібно: запущений сервер з демо-даними (npm run db:reset && npm start) і Playwright з Chromium.
//   E2E_BASE_URL=http://localhost:8080 node scripts/e2e.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const base = process.env.E2E_BASE_URL ?? 'http://localhost:8080';
const mod = process.env.PLAYWRIGHT_MODULE ? await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href) : await import('playwright');
const { chromium } = mod.default ?? mod;
const PASSWORD = 'Pole-2026-demo';
// головний адміністратор (демо й робоча установка) — shared/src/domain.ts
const ADMIN_PASSWORD = 'Pole-2026-ADMIN';
const pwFor = (email) => (email === 'admin@rodiva.local' ? ADMIN_PASSWORD : PASSWORD);

// штучний мікрофон Chromium — для сценарію голосових нотаток
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const results = [];
const pageErrors = [];

async function session(email, opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 }, locale: 'uk-UA', timezoneId: 'Europe/Kyiv', permissions: ['microphone'], acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${email}: ${e.message}`));
  page.on('console', (m) => { if (/Content Security Policy/.test(m.text())) pageErrors.push(`${email}: CSP — ${m.text().slice(0, 160)}`); });
  await page.goto(base + '/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Пароль').fill(pwFor(email));
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")');
  return { ctx, page };
}

async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`  ✓ ${name} (${Date.now() - t} мс)`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log(`  ✗ ${name}\n    ${e.message.split('\n')[0]}`);
    // E2E_SHOTS=<тека> — знімки всіх відкритих сторінок у момент збою (для розбору)
    if (process.env.E2E_SHOTS) {
      let i = 0;
      for (const c of browser.contexts()) for (const pg of c.pages()) await pg.screenshot({ path: `${process.env.E2E_SHOTS}/fail-${results.length}-${i++}.png`, fullPage: true }).catch(() => {});
    }
  }
}

async function login(page, email) {
  await page.goto(base + '/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Пароль').fill(pwFor(email));
  await page.getByRole('button', { name: 'Увійти' }).click();
}

async function api(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const r = await fetch(path, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, { method, path, body });
}

console.log(`E2E проти ${base}`);

const student = await session('student@rodiva.local');
const fields = (await api(student.page, 'GET', '/api/v1/fields')).body.items;
const f3 = fields.find((f) => f.name.startsWith('№3'));

await step('студент бачить вікно збору з прикладу ТЗ на головній', async () => {
  await student.page.goto(base + '/');
  // Межі вікна уточнюються за фактичною погодою (сума ефективних температур), тому день може зсуватися
  await student.page.waitForSelector('text=/збір орієнтовно \\d{2}\\.07–\\d{2}\\.07\\.2027/');
});

await step('агрокалендар поля: «Посів озимої пшениці … 25.09.2026 … орієнтовний період збору (прогноз)»', async () => {
  await student.page.goto(`${base}/fields/${f3.id}?tab=calendar`);
  await student.page.waitForSelector('text=Посів озимої пшениці на полі');
  const txt = await student.page.locator('#harvest-window').innerText();
  assert.match(txt, /25\.09\.2026/);
  // за днями (демо-сорт, приклад ТЗ) — 10.07–25.07.2027; з погодою вікно уточнюється за сумою ефективних температур
  assert.match(txt, /\d{2}\.\d{2}–\d{2}\.\d{2}\.2027/);
  assert.match(txt, /прогноз/);
});

await step('спостереження онлайн: створення з контекстом і можливими причинами', async () => {
  const p = student.page;
  await p.goto(`${base}/observations/new?field_id=${f3.id}`);
  await p.getByRole('button', { name: 'Живлення / забарвлення' }).click();
  await p.getByLabel('Ознака').selectOption('yellowing');
  await p.getByLabel('Опис (що бачите)').fill('E2E: жовтіють листки в пониженні');
  await p.getByRole('button', { name: /Кущіння/ }).click();
  await p.getByLabel('Розподіл по полю').selectOption('patches');
  await p.getByLabel('Сильні опади за тиждень').check();
  await p.waitForSelector('text=Можливі причини');
  await p.getByRole('button', { name: 'Зберегти й надіслати на перевірку' }).click();
  await p.waitForURL(/tab=observations/);
  await p.waitForSelector('text=E2E: жовтіють листки');
});

await step('офлайн: запис потрапляє в чергу, після мережі надсилається без дубліката', async () => {
  const p = student.page;
  await p.goto(`${base}/observations/new?field_id=${f3.id}`);
  await p.waitForSelector('text=1. Що і де');
  await student.ctx.setOffline(true);
  await p.getByRole('button', { name: 'Бур’яни' }).click();
  await p.getByLabel('Опис (що бачите)').fill('E2E офлайн: осот по краю');
  await p.getByRole('button', { name: 'Зберегти й надіслати на перевірку' }).click();
  await p.waitForSelector('text=/Офлайн · у черзі 1|У черзі: 1/');
  await student.ctx.setOffline(false);
  await p.evaluate(() => window.dispatchEvent(new Event('online')));
  await p.waitForSelector('text=Синхронізовано', { timeout: 15000 });
  const obs = (await api(p, 'GET', `/api/v1/fields/${f3.id}/observations`)).body.items.filter((o) => o.description === 'E2E офлайн: осот по краю');
  assert.equal(obs.length, 1);
});

await step('проблемна зона: студент позначає перезволоження на карті поля №3', async () => {
  const p = student.page;
  await p.goto(`${base}/fields/${f3.id}`);
  await p.getByRole('button', { name: 'Позначити проблемну зону' }).click();
  const dlg = p.getByRole('dialog');
  await dlg.getByLabel('Тип').selectOption('waterlogging');
  const map = dlg.locator('.leaflet-container');
  await map.waitFor();
  const box = await map.boundingBox();
  await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await dlg.getByLabel('Примітка').fill('E2E: вода стоїть після дощу');
  await dlg.getByRole('button', { name: 'Зберегти' }).click();
  // зона йде через чергу синхронізації (працює й офлайн) — чекаємо, доки сервер її прийме
  let zones = [];
  for (let i = 0; i < 30 && !zones.length; i++) {
    zones = (await api(p, 'GET', `/api/v1/fields/${f3.id}`)).body.zones.filter((z) => z.note === 'E2E: вода стоїть після дощу');
    if (!zones.length) await p.waitForTimeout(500);
  }
  assert.equal(zones.length, 1);
  assert.equal(zones[0].kind, 'waterlogging');
  await p.reload();
  await p.locator('.map-legend', { hasText: 'Проблемна зона' }).first().waitFor();
});

await step('«Сьогодні» студента: завдання й свої поля; «Я на полі» обирає поле за GPS', async () => {
  const s = await session('student@rodiva.local');
  const today = s.page.locator('#today');
  await today.getByRole('heading', { name: 'Мої завдання' }).waitFor();
  await today.getByRole('link', { name: `Нове спостереження на полі ${f3.name}` }).click();
  await s.page.waitForURL(new RegExp(`/observations/new\\?field_id=${f3.id}`));
  assert.equal(await s.page.getByLabel(/^Поле/).inputValue(), f3.id);
  // без вибраного поля: GPS на полі №5 — обирається №5 і додається геоточка
  const f5 = fields.find((f) => f.name.startsWith('№5'));
  await s.ctx.grantPermissions(['geolocation'], { origin: base });
  await s.ctx.setGeolocation({ latitude: f5.centroid.lat, longitude: f5.centroid.lon, accuracy: 7 });
  await s.page.goto(`${base}/observations/new`);
  await s.page.getByRole('button', { name: 'Я на полі — визначити за GPS' }).click();
  await s.page.waitForSelector(`text=Ви на полі «${f5.name}»`);
  assert.equal(await s.page.getByLabel(/^Поле/).inputValue(), f5.id);
  await s.page.waitForSelector('text=Точку додано (±7 м)');
  await s.ctx.close();
});

await step('студент 2 не бачить чужого поля за прямим посиланням', async () => {
  const s2 = await session('student2@rodiva.local');
  await s2.page.goto(`${base}/fields/${f3.id}`);
  await s2.page.waitForSelector('text=/не знайдено|немає доступу/i');
  await s2.ctx.close();
});

const teacher = await session('teacher@rodiva.local');
let newFieldId = null;
await step('викладач малює нове поле на карті: площа наживо і збереження', async () => {
  const p = teacher.page;
  await p.goto(base + '/fields/new');
  await p.getByLabel('Назва поля').fill('E2E Нове поле');
  const map = p.locator('.map.tall');
  // мапа наближається до сусідніх полів, коли їхній список завантажено
  await p.waitForFunction(() => document.querySelectorAll('.map.tall svg path').length > 0);
  await map.scrollIntoViewIfNeeded();
  await p.evaluate(() => window.scrollBy(0, 200));
  const box = await map.boundingBox();
  for (const [x, y] of [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]]) await p.mouse.click(box.x + box.width * x, box.y + box.height * y);
  await p.waitForSelector('text=Точок: 4');
  const area = await p.locator('#area .value').innerText();
  assert.match(area, /га/);
  await p.getByRole('button', { name: 'Створити поле' }).click();
  await p.waitForURL(/\/fields\/[0-9a-f-]{36}$/);
  newFieldId = p.url().split('/').pop();
});

await step('культура → план → факт посіву → повідомлення про вікно збору', async () => {
  const p = teacher.page;
  await p.goto(`${base}/fields/${newFieldId}?tab=cycle`);
  await p.getByRole('button', { name: 'Вказати культуру на сезон' }).click();
  const dlg = p.getByRole('dialog');
  await dlg.getByRole('combobox', { name: /^Культура/ }).first().selectOption('winter_wheat');
  await dlg.getByRole('combobox', { name: /^Попередник/ }).selectOption('unknown');
  await p.getByRole('dialog').getByRole('button', { name: 'Зберегти' }).click();
  await p.waitForSelector('text=План посіву');
  await p.getByRole('link', { name: 'Створити план' }).click();
  await p.getByLabel('Планова дата посіву').fill('2026-09-28');
  await p.getByLabel('Норма висіву').fill('220');
  await p.getByLabel('Цільова густота').fill('450');
  await p.getByLabel('Глибина загортання').fill('4');
  await p.getByRole('button', { name: 'Зберегти план' }).click();
  await p.waitForSelector('text=Перевірка готовності');
  await p.getByRole('link', { name: 'Зафіксувати фактичний посів' }).click();
  await p.getByLabel('Початок').fill('2026-09-29T09:00');
  await p.getByLabel('Фактична норма висіву').fill('224');
  await p.getByLabel('Глибина (Т1)').fill('4');
  await p.getByLabel('Температура, °C').fill('12');
  await p.getByRole('button', { name: 'Зберегти факт' }).click();
  await p.waitForSelector('text=/Посів озимої пшениці на полі E2E Нове поле відбувся 29\\.09\\.2026\\. Орієнтовний період збору — 19\\.07–02\\.08\\.2027/');
});

await step('налаштування сповіщень: головний перемикач вимикає все', async () => {
  const p = teacher.page;
  await p.goto(base + '/notifications?tab=settings');
  await p.getByLabel(/Головний перемикач/).uncheck();
  await p.getByRole('button', { name: 'Зберегти налаштування' }).click();
  await p.waitForSelector('text=Налаштування збережено');
  const s = (await api(p, 'GET', '/api/v1/me/notification-settings')).body.settings;
  assert.equal(s.allEnabled, false);
});

await step('агроном підтверджує спостереження з черги перевірки', async () => {
  const a = await session('agronomist@rodiva.local');
  await a.page.goto(base + '/review');
  await a.page.getByRole('link', { name: /E2E: жовтіють/ }).first().click();
  await a.page.getByRole('button', { name: 'Перевірити' }).click();
  await a.page.getByRole('dialog').getByLabel('Коментар').fill('Підтверджую перезволоження');
  await a.page.getByRole('button', { name: 'Підтвердити' }).click();
  await a.page.waitForSelector('text=Підтверджено');
  await a.ctx.close();
});

await step('склад: добриво зі складу у факті → розподіл FIFO, залишок партії, простежуваність поля', async () => {
  const a = await session('agronomist@rodiva.local');
  const p = a.page;
  const all = (await api(p, 'GET', '/api/v1/fields')).body.items;
  const f7 = all.find((f) => f.name.startsWith('№7'));
  const detail = (await api(p, 'GET', `/api/v1/fields/${f7.id}`)).body;
  const cycle = detail.cycles.find((c) => c.status === 'sown');
  await p.goto(`${base}/cycles/${cycle.id}/fact/fertilizing`);
  await p.waitForSelector('#materials');
  await p.getByRole('button', { name: 'Додати матеріал' }).click();
  const sel = p.getByLabel('Матеріал 1');
  const opts = await sel.locator('option').allTextContents();
  await sel.selectOption({ label: opts.find((t) => t.includes('селітра')) });
  await p.locator('#materials').getByLabel('Кількість').fill('1');
  await p.locator('#materials select').nth(1).selectOption('t');
  await p.waitForSelector('#materials >> text=/Спишеться: ДБ-2026-002 — 1 т/');
  assert.equal(await p.getByLabel('Добриво').inputValue(), 'Аміачна селітра N 34,4 % (демо)', 'назва підставилась зі складу');
  await p.getByLabel('Фактична норма').fill('32');
  await p.getByLabel('Температура, °C').fill('11');
  await p.getByRole('button', { name: 'Зберегти факт' }).click();
  await p.waitForSelector('text=Внесення добрив зафіксовано');
  await p.goto(`${base}/fields/${f7.id}?tab=trace`);
  await p.waitForSelector('text=Яке насіння використано?');
  await p.waitForSelector('text=/ДБ-2026-002\\s*— 1 т/');
  await a.ctx.close();
});

await step('захист рослин: обробка лише з довідника реєстру; звірка регламенту в журналі поля', async () => {
  const p = student.page;
  const detail = (await api(p, 'GET', `/api/v1/fields/${f3.id}`)).body;
  const cycle = detail.cycles.find((c) => c.status === 'sown');
  await p.goto(`${base}/cycles/${cycle.id}/fact/protection`);
  await p.waitForSelector('#protection');
  await p.getByLabel('Препарат (назва або № реєстрації)').fill('Ф-демо');
  await p.locator('#protection').getByRole('button', { name: 'Вибрати' }).first().click();
  await p.getByLabel(/Регламент: об’єкт/).selectOption({ index: 1 });
  assert.match(await p.getByLabel(/Об’єкт \(шкідник/).inputValue(), /Септоріоз/);
  await p.locator('#protection').getByLabel('Фактична норма').fill('0,6');
  await p.waitForSelector('#protection >> text=відповідає реєстру');
  await p.getByLabel('Температура, °C').fill('13');
  await p.getByLabel('Вітер, м/с').fill('2');
  await p.getByRole('button', { name: 'Зберегти факт' }).click();
  await p.waitForSelector('text=Захист рослин (обробка) зафіксовано');
  await p.goto(`${base}/fields/${f3.id}?tab=protection`);
  await p.waitForSelector('#treatments >> text=Фунгіцид навчальний «Ф-демо»');
  await p.waitForSelector('#treatments >> text=НАВЧ-0002');
});

await step('техніка: студент повідомляє про несправність — стан «Несправна», готовність плану блокується', async () => {
  const p = student.page;
  const me = (await api(p, 'GET', '/api/v1/me')).body;
  const farmId = (me.farms ?? me.profile?.farms)[0].id;
  const list = (await api(p, 'GET', `/api/v1/farms/${farmId}/machinery`)).body.items;
  const seeder = list.find((m) => m.asset_code === 'СВ-02');
  await p.goto(`${base}/machinery/${seeder.id}`);
  await p.getByRole('button', { name: 'Повідомити про несправність' }).click();
  await p.getByLabel('Чи можна працювати далі?').selectOption('blocking');
  await p.getByLabel('Що сталося').fill('E2E: не обертається вал висівних апаратів');
  await p.getByRole('button', { name: 'Записати' }).click();
  await p.waitForSelector('#state >> text=Несправна');
  await p.waitForSelector('#faults >> text=E2E: не обертається вал');
});

await step('навчання: задача на даних партії ПШ-2026-014, тест і рефлексія — урок зараховано', async () => {
  const p = student.page;
  await p.goto(base + '/learning');
  await p.locator('#my-courses').getByRole('link', { name: /Посівна кампанія озимої пшениці/ }).click();
  await p.getByRole('link', { name: /Підготовка до посіву озимої пшениці/ }).click();
  await p.waitForSelector('#step-task >> text=ПШ-2026-014');
  await p.locator('#step-theory').getByRole('button', { name: 'Зрозуміло' }).click();
  await p.waitForSelector('#step-theory >> text=виконано');
  await p.locator('#step-example').getByRole('button', { name: 'Зрозуміло' }).click();
  await p.waitForSelector('#step-example >> text=виконано');
  // 450 ÷ (0,94 × 0,99 × 0,85) × 42 г ÷ 100 ≈ 238,9 кг/га — дані партії з навчального господарства
  await p.locator('#step-task').getByLabel('Ваша відповідь').fill('239');
  await p.locator('#step-task').getByRole('button', { name: 'Перевірити' }).click();
  await p.waitForSelector('#step-task >> text=Правильно');
  await p.locator('#step-practice').getByRole('button', { name: 'Виконано' }).click();
  await p.waitForSelector('#step-practice >> text=виконано');
  const quiz = p.locator('#step-quiz');
  await quiz.getByLabel('Показує попередження і пропонує позначити «невідомо»').check();
  for (const o of ['Глибина на контрольних точках', 'Погода на момент посіву', 'Проблеми й зупинки']) await quiz.getByLabel(o).check();
  await quiz.getByLabel('Відповідь, насінин/м²').fill('556');
  await quiz.getByRole('button', { name: 'Перевірити відповіді' }).click();
  await p.waitForSelector('#step-quiz >> text=Результат: 3 з 3');
  await p.locator('#step-reflection').getByLabel('Ваші думки').fill('Норма висіву залежить від маси 1000 насінин і схожості з документа партії.');
  await p.locator('#step-reflection').getByRole('button', { name: 'Зберегти' }).click();
  await p.waitForSelector('text=/Урок пройдено/');
});

await step('викладач оцінює практичну за критеріями; студент бачить оцінку й коментар', async () => {
  const p = teacher.page;
  const groups = (await api(p, 'GET', '/api/v1/groups')).body.items;
  await p.goto(`${base}/groups/${groups[0].id}`);
  await p.locator('#assignments').getByRole('link', { name: /Посівна кампанія: озима пшениця/ }).click();
  await p.locator('#students').getByRole('link', { name: 'Перевірити' }).click();
  await p.waitForSelector('#answer >> text=калібрування');
  await p.getByLabel(/План посіву з нормою/).fill('30');
  await p.getByLabel(/Факт посіву: глибина/).fill('25');
  await p.getByLabel(/Контроль сходів з методикою/).fill('10');
  await p.getByLabel(/Аналіз відхилень/).fill('18');
  await p.waitForSelector('#grade >> text=83 з 100');
  await p.getByLabel('Коментар студенту').fill('Контроль сходів ще не внесено — допишіть після підрахунку.');
  await p.getByRole('button', { name: 'Оцінити' }).click();
  await p.locator('.page-head + p').filter({ hasText: /оцінено.*· 83 з 100/ }).waitFor();
  const s = student.page;
  await s.goto(`${base}/learning`);
  await s.locator('#my-assignments').getByRole('link', { name: /Посівна кампанія: озима пшениця/ }).click();
  await s.waitForSelector('#state >> text=83 з 100');
  await s.waitForSelector('#state >> text=Контроль сходів ще не внесено');
});

await step('польовий огляд: відмітка точки з GPS у межах 50 м і пропуск з поясненням', async () => {
  const p = student.page;
  const me = (await api(p, 'GET', '/api/v1/me/learning')).body;
  const task = me.inspections[0];
  const detail = (await api(p, 'GET', `/api/v1/inspections/${task.id}`)).body;
  const [t1, t2] = detail.task.points;
  await student.ctx.grantPermissions(['geolocation'], { origin: base });
  await student.ctx.setGeolocation({ latitude: t1.lat + 0.0001, longitude: t1.lon, accuracy: 6 });
  await p.goto(`${base}/learning/inspections/${task.id}`);
  await p.getByRole('button', { name: 'Показати, де я' }).click();
  await p.waitForSelector('#points >> text=/До точки ≈ 1\\d м/');
  await p.locator('#points li').first().getByRole('button', { name: 'Відмітити без запису' }).click();
  await p.waitForSelector('#points >> text=/відмітка за 1\\d м від точки/');
  await p.locator('#points li').nth(1).getByRole('button', { name: 'Пропустити' }).click();
  await p.getByLabel('Чому точку не пройдено').fill('Вода в пониженні після дощу');
  await p.getByRole('dialog').getByRole('button', { name: 'Пропустити' }).click();
  await p.waitForSelector('#points >> text=причина пропуску: Вода в пониженні після дощу');
  const t = teacher.page;
  await t.goto(`${base}/learning/inspections/${task.id}`);
  await t.waitForSelector('#progress >> text=/Олена Студентенко.*: 2 з 3 точок/');
  assert.ok(t2);
});

await step('ШІ-сканер: фото → гіпотези з упевненістю → «Це воно» → спостереження на перевірку агроному', async () => {
  const { encodePng } = await import(pathToFileURL(path.resolve('dist/server/src/modules/photos/png.js')).href);
  // умовне «фото» з текстурою: зелень і рожево-фіолетові кошики
  const buffer = encodePng(320, 240, (x, y) => {
    const n = ((x * 7919 + y * 104729) % 61) - 30 + ((Math.floor(x / 6) + Math.floor(y / 9)) % 2 ? 18 : -18);
    const pink = [[96, 96, 40], [200, 130, 50], [160, 52, 26]].some(([cx, cy, r]) => (x - cx) ** 2 + (y - cy) ** 2 < r * r);
    return (pink ? [179, 95, 166] : [95, 143, 69]).map((v) => Math.max(0, Math.min(255, v + n)));
  });
  const p = student.page;
  await p.goto(`${base}/scanner`);
  await p.waitForSelector('text=Демонстраційна модель');
  await p.getByRole('button', { name: 'Бур’ян' }).click();
  await p.locator('#photo input[type=file]').nth(1).setInputFiles({ name: 'osot.png', mimeType: 'image/png', buffer });
  await p.waitForSelector('text=Кадр придатний');
  await p.getByRole('button', { name: 'Розпізнати' }).click();
  await p.waitForSelector('#result >> text=Осот рожевий');
  await p.locator('#result').getByRole('button', { name: 'Це воно' }).first().click();
  await p.getByRole('dialog').getByLabel('Поле').selectOption({ label: '№3 Біля ставу' });
  await p.getByRole('dialog').getByLabel('Примітка').fill('E2E: куртина осоту');
  await p.getByRole('button', { name: 'Надіслати на перевірку' }).click();
  await p.waitForURL(/\/observations\//);
  await p.waitForSelector('#ai >> text=припущення автора');
  await p.waitForSelector('#ai >> text=/rodiva-demo-colour 0\\.1\\.0-demo/');
  await p.waitForSelector('text=Потребує перевірки');
});

await step('визначник офлайн: ознаки → найбільш схожі записи без мережі й без ШІ', async () => {
  const p = student.page;
  await p.goto(`${base}/identifier`);
  await p.waitForSelector('#results >> text=Осот рожевий');
  await p.goto(`${base}/`);
  await p.waitForSelector('h1:has-text("Вітаємо")');
  await student.ctx.setOffline(true);
  try {
    await p.locator('nav').getByRole('link', { name: 'Визначник' }).first().click();
    await p.waitForSelector('#results');
    await p.getByRole('button', { name: 'Бур’яни' }).click();
    await p.getByRole('button', { name: 'Колючі зубчасті листки' }).click();
    await p.getByRole('button', { name: 'Рожево-фіолетові кошики' }).click();
    await p.waitForSelector('#results >> text=Збіг ознак: 2 з 2');
    const first = await p.locator('#results .guide-list li').first().innerText();
    assert.match(first, /Осот рожевий/);
  } finally {
    await student.ctx.setOffline(false);
    await p.evaluate(() => window.dispatchEvent(new Event('online')));
  }
});

await step('голосова нотатка: запис мікрофоном, завантаження на сервер, прослуховування агрономом', async () => {
  const p = student.page;
  await p.goto(`${base}/observations/new?field_id=${f3.id}`);
  await p.getByRole('button', { name: 'Записати голосову нотатку' }).click();
  await p.waitForSelector('[role=timer]');
  await p.waitForTimeout(1800);
  await p.getByRole('button', { name: /Зупинити й зберегти/ }).click();
  await p.waitForSelector('.voice-clip audio[src^="blob:"]');
  await p.getByRole('button', { name: 'Бур’яни' }).click();
  await p.getByLabel('Опис (що бачите)').fill('E2E: голосом про бур’яни на краю');
  await p.getByRole('button', { name: 'Зберегти й надіслати на перевірку' }).click();
  await p.waitForURL(/tab=observations/);
  const a = await session('agronomist@rodiva.local');
  try {
    const list = (await api(a.page, 'GET', `/api/v1/fields/${f3.id}/observations`)).body.items;
    const o = list.find((x) => x.description === 'E2E: голосом про бур’яни на краю');
    assert.equal(o?.voice_note_ids?.length, 1);
    await a.page.goto(`${base}/observations/${o.id}`);
    await a.page.waitForSelector('text=Голосові нотатки (1)');
    const ok = await a.page.locator('.voice-clip audio').first().evaluate((el) => new Promise((res) => {
      if (el.readyState >= 1) return res(el.duration > 0.5);
      el.preload = 'metadata';
      el.addEventListener('loadedmetadata', () => res(true), { once: true });
      el.addEventListener('error', () => res(false), { once: true });
      el.load();
    }));
    assert.ok(ok, 'запис не відтворюється');
  } finally {
    await a.ctx.close();
  }
});

await step('звіти в Excel (XLSX) і межі полів у GeoJSON: імпорт файлу та експорт', async () => {
  const a = await session('agronomist@rodiva.local');
  const p = a.page;
  try {
    await p.goto(`${base}/reports?report=operations`);
    const [dl] = await Promise.all([p.waitForEvent('download'), p.getByRole('link', { name: 'Excel (XLSX)' }).click()]);
    assert.match(dl.suggestedFilename(), /^rodiva-operations-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const buf = await fs.readFile(await dl.path());
    assert.equal(buf.subarray(0, 2).toString(), 'PK');

    const sq = [[[30.611, 50.311], [30.6155, 50.311], [30.6155, 50.314], [30.611, 50.314], [30.611, 50.311]]];
    const geo = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'E2E Імпорт з QGIS' }, geometry: { type: 'Polygon', coordinates: sq } }] };
    await p.goto(`${base}/fields/import`);
    await p.locator('#file input[type=file]').setInputFiles({ name: 'pole.geojson', mimeType: 'application/geo+json', buffer: Buffer.from(JSON.stringify(geo)) });
    await p.getByRole('button', { name: 'Імпортувати (1)' }).click();
    await p.waitForSelector('#rows >> text=додано');
    await p.goto(`${base}/fields`);
    const [dl2] = await Promise.all([p.waitForEvent('download'), p.getByRole('link', { name: 'GeoJSON' }).first().click()]);
    assert.match(dl2.suggestedFilename(), /\.geojson$/);
    const back = JSON.parse(await fs.readFile(await dl2.path(), 'utf8'));
    assert.ok(back.features.some((f) => f.properties.name === 'E2E Імпорт з QGIS'));
  } finally {
    await a.ctx.close();
  }
});

await step('довідник культур: «Звідки числа» з цитатою й посиланням; агроном пропонує затвердити «як є»', async () => {
  const a = await session('agronomist@rodiva.local');
  await a.page.goto(`${base}/reference`);
  await a.page.getByRole('button', { name: 'Звідки числа для культури Соняшник' }).click();
  const sheet = a.page.getByRole('dialog');
  await sheet.getByText('Базова температура GDD:').waitFor();
  await sheet.getByText('6,7 °C').first().waitFor();
  await sheet.locator('blockquote', { hasText: 'base temperature of 44 F' }).waitFor();
  assert.equal(await sheet.getByRole('link', { name: /Sunflower Production Guide/ }).first().getAttribute('href'), 'https://ndsu.edu/agriculture/sites/default/files/2023-12/a1995.pdf');
  await sheet.getByRole('button', { name: /Закрити/ }).click();
  await a.page.locator('tr', { hasText: 'Соняшник' }).getByRole('button', { name: 'Затвердити як є' }).click();
  await a.page.getByLabel(/Що перевірено/).fill('Звірено з NDSU A1995 і НУБіП (2021) за посиланнями');
  await a.page.getByRole('button', { name: 'Запропонувати затвердження' }).click();
  await a.page.waitForSelector('text=/Затвердження запропоновано/');
  await a.page.locator('#page-title, h1').first().waitFor();
  await a.page.getByText('Звірено з NDSU A1995').first().waitFor();
  await a.ctx.close();
});

// Google Map Tiles API підмінюється в браузері (без справжнього ключа й мережі): сесія, плитки, авторські права
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkqPhfDwAEBgGAwWcHNQAAAABJRU5ErkJggg==', 'base64');
async function mockGoogle(ctx, mode = 'ok') {
  const calls = { session: 0, tiles: 0, viewport: 0 };
  await ctx.route('https://tile.googleapis.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/v1/createSession') {
      calls.session++;
      if (mode === 'disabled') return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Map Tiles API has not been used in project 123 before or it is disabled.' } }) });
      const body = JSON.parse(route.request().postData() ?? '{}');
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ session: `test-${body.mapType}`, expiry: String(Math.floor(Date.now() / 1000) + 86400), tileWidth: 256, tileHeight: 256, imageFormat: 'png' }) });
    }
    if (u.pathname === '/tile/v1/viewport') {
      calls.viewport++;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ copyright: 'Imagery ©2026 Test, Map data ©2026 Google', maxZoomRects: [] }) });
    }
    calls.tiles++;
    return route.fulfill({ contentType: 'image/png', body: PNG_1PX });
  });
  return calls;
}

await step('Адміністрування → Огляд: картка веде одразу у свою вкладку (Користувачі, Невдалі входи → журнал з фільтром)', async () => {
  const a = await session('admin@rodiva.local');
  await a.page.goto(`${base}/admin`);
  await a.page.getByRole('link', { name: /^Користувачі/ }).click();
  await a.page.locator('[role=tab][aria-selected=true]', { hasText: 'Користувачі' }).waitFor();
  await a.page.getByRole('region', { name: 'Користувачі' }).waitFor();
  await a.page.goto(`${base}/admin`);
  await a.page.getByRole('link', { name: /^Невдалі входи/ }).click();
  await a.page.locator('[role=tab][aria-selected=true]', { hasText: 'Журнал аудиту' }).waitFor();
  if ((await a.page.getByLabel('Дія').inputValue()) !== 'auth.') throw new Error('фільтр журналу не підставився');
  await a.ctx.close();
});

await step('Google Maps: адміністратор підключає ключ; студент бачить супутник Google, «Де я» показує поле під ним, маршрут', async () => {
  const KEY = 'AIzaSyE2E-test-key-0123456789abcdefghij';
  const a = await session('admin@rodiva.local');
  await mockGoogle(a.ctx);
  await a.page.goto(`${base}/admin?tab=settings`);
  await a.page.getByLabel('Ключ API').fill(KEY);
  await a.page.getByRole('button', { name: 'Перевірити й зберегти' }).click();
  await a.page.waitForSelector('text=/Google Maps підключено/');
  await a.page.locator('#maps').getByText('підключено', { exact: true }).waitFor();
  await a.ctx.close();

  // студент у полі №3: браузер повідомляє координати центру поля
  const s = await session('student@rodiva.local');
  const calls = await mockGoogle(s.ctx);
  const c = f3.centroid;
  await s.ctx.grantPermissions(['geolocation'], { origin: base });
  await s.ctx.setGeolocation({ latitude: c.lat, longitude: c.lon, accuracy: 8 });
  await s.page.goto(`${base}/fields`);
  await s.page.waitForSelector('img.leaflet-tile[src*="tile.googleapis.com/v1/2dtiles"]');
  await s.page.locator('.leaflet-control-attribution', { hasText: 'Google Maps' }).waitFor();
  await s.page.locator('.leaflet-control-attribution', { hasText: 'Imagery ©2026 Test' }).waitFor();
  assert.ok(calls.session >= 1 && calls.tiles > 0);
  await s.page.getByRole('button', { name: 'Показати моє місцезнаходження' }).click();
  await s.page.locator('.map-me', { hasText: `Ви на полі ${f3.name}` }).waitFor();
  await s.page.locator('.map-me', { hasText: 'точність ±8 м' }).waitFor();
  assert.equal(await s.page.getByRole('button', { name: 'Показати моє місцезнаходження' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await s.page.locator('path.me-dot').count(), 1);
  // поза полями — найближче поле й відстань
  await s.ctx.setGeolocation({ latitude: c.lat + 0.01, longitude: c.lon, accuracy: 15 });
  await s.page.locator('.map-me', { hasText: 'Ви поза полями' }).waitFor();
  // маршрут до поля — посилання Google Maps з координатами центру поля
  await s.page.goto(`${base}/fields/${f3.id}`);
  const href = await s.page.getByRole('link', { name: /Маршрут до поля/ }).getAttribute('href');
  assert.match(href, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/);
  assert.ok(href.includes(`${c.lat.toFixed(6)},${c.lon.toFixed(6)}`), href);
  await s.ctx.close();

  // Google відмовив (API не ввімкнено) — безкоштовна мапа й зрозуміле пояснення
  const s2 = await session('student@rodiva.local');
  await mockGoogle(s2.ctx, 'disabled');
  await s2.page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('rodiva:gmaps:')).forEach((k) => localStorage.removeItem(k)));
  await s2.page.goto(`${base}/fields`);
  await s2.page.waitForSelector('text=/Google Maps недоступні: у проєкті Google Cloud не ввімкнено Map Tiles API/');
  assert.equal(await s2.page.locator('img.leaflet-tile[src*="tile.googleapis.com"]').count(), 0);
  await s2.ctx.close();

  // прибираємо ключ, щоб решта сценаріїв ішла з безкоштовною мапою
  const a2 = await session('admin@rodiva.local');
  assert.equal((await api(a2.page, 'PATCH', '/api/v1/admin/settings', { google_maps_key: null })).status, 200);
  await a2.ctx.close();
});

await step('двофакторний вхід: адміністратор вмикає TOTP (QR), вхід вимагає код, код відновлення працює', async () => {
  const { base32Decode, totp } = await import(pathToFileURL(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'dist', 'shared', 'src', 'totp.js')).href);
  const a = await session('admin@rodiva.local');
  const p = a.page;
  try {
    await p.goto(`${base}/settings`);
    await p.getByRole('button', { name: 'Увімкнути двофакторний вхід' }).click();
    await p.locator('#mfa').getByLabel('Пароль').fill(ADMIN_PASSWORD);
    await p.locator('#mfa').getByRole('button', { name: 'Далі' }).click();
    const secret = (await p.locator('#mfa code.secret').innerText()).replace(/\s/g, '');
    await p.locator('#mfa svg[role=img]').waitFor();
    await p.locator('#mfa').getByLabel('Код із застосунку').fill(totp(base32Decode(secret), Date.now()));
    await p.locator('#mfa').getByRole('button', { name: 'Увімкнути' }).click();
    await p.waitForSelector('#mfa .recovery-codes code');
    const codes = await p.locator('#mfa .recovery-codes code').allInnerTexts();
    assert.equal(codes.length, 10);
    await p.getByRole('button', { name: /Я зберіг/ }).click();
    await api(p, 'POST', '/api/v1/auth/logout');
    await login(p, 'admin@rodiva.local');
    await p.waitForSelector('h1:has-text("Підтвердження входу")');
    assert.equal((await api(p, 'GET', '/api/v1/fields')).status, 403);
    await p.getByLabel('Код').fill('000000');
    await p.getByRole('button', { name: 'Підтвердити' }).click();
    await p.waitForSelector('text=/Код не підходить/');
    await p.getByLabel('Код').fill(codes[0]);
    await p.getByRole('button', { name: 'Підтвердити' }).click();
    await p.waitForSelector('h1:has-text("Вітаємо")');
    // вимикаємо, щоб повторний запуск E2E стартував так само
    await p.goto(`${base}/settings`);
    await p.locator('#mfa').getByRole('button', { name: 'Вимкнути' }).click();
    await p.locator('#mfa').getByLabel('Пароль').fill(ADMIN_PASSWORD);
    await p.locator('#mfa').getByLabel('Код із застосунку або код відновлення').fill(codes[1]);
    await p.locator('#mfa').getByRole('button', { name: 'Вимкнути' }).click();
    await p.waitForSelector('#mfa >> text=Увімкнути двофакторний вхід');
  } finally {
    await a.ctx.close();
  }
});

await step('ШІ-консультант (власна модель коледжу): адміністратор підключає, студент питає про поле, бачить контекст без назви й «Прослухати»', async () => {
  // OpenAI-сумісний сервер моделі (як Ollama) — у самому сценарії; адресу задає адміністратор
  const { createServer } = await import('node:http');
  const seen = [];
  const fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push(body);
      const q = body.messages?.at(-1)?.content ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: /з’єднання/.test(q) ? 'З’єднання працює.' : '## Порада\n- Огляньте **5–10 точок** поля.\n- Запишіть спостереження з фазою BBCH.' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = fake.address().port;
  const a = await session('admin@rodiva.local');
  try {
    await a.page.goto(`${base}/admin?tab=settings#consultant`);
    const card = a.page.getByLabel('ШІ-консультант', { exact: true });
    await card.getByLabel('Модель', { exact: true }).selectOption('openai');
    await card.getByLabel('Адреса сервера моделі').fill(`http://127.0.0.1:${port}/v1`);
    await card.getByLabel('Назва моделі').fill('llama-e2e');
    await card.getByLabel('Хто може користуватися').selectOption('all');
    await card.getByRole('button', { name: 'Перевірити й зберегти' }).click();
    await card.getByText(/Пробний запит: відповідь/).waitFor();

    const s = await session('student@rodiva.local', { mobile: true });
    await s.page.goto(`${base}/consultant?field=${f3.id}`);
    await s.page.getByText(/Що ШІ дізнається про поле/).click();
    const ctxText = await s.page.locator('details.howto pre').innerText();
    assert.match(ctxText, /Культура: Пшениця озима/);
    assert.ok(!ctxText.includes(f3.name), 'назви поля в контексті немає');
    await s.page.getByLabel('Ваше питання').fill('Що робити цього тижня?');
    await s.page.getByLabel('Ваше питання').press('Enter');
    await s.page.locator('.bubble.ai .rich li').first().waitFor();
    assert.equal(await s.page.locator('.bubble.ai strong', { hasText: '5–10 точок' }).count(), 1);
    assert.equal(await s.page.getByRole('button', { name: 'Прослухати' }).count(), 1);
    const sent = JSON.stringify(seen.at(-1));
    assert.match(sent, /ДАНІ ПОЛЯ/);
    assert.ok(!sent.includes(f3.name) && !sent.includes('student@'), 'до моделі — без назви поля й пошти');
    const noScroll = await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.ok(noScroll, 'без горизонтального прокручування на телефоні');
    await s.ctx.close();
    // вимикаємо, щоб повторний запуск E2E стартував так само
    assert.equal((await api(a.page, 'PATCH', '/api/v1/admin/consultant', { provider: 'off', audience: 'staff' })).status, 200);
  } finally {
    await a.ctx.close();
    await new Promise((r) => fake.close(r));
  }
});

await step('безпека: адміністратор перевіряє журнал аудиту, отримує контрольний код і звіряє його', async () => {
  const a = await session('admin@rodiva.local');
  try {
    await a.page.goto(`${base}/admin?tab=security`);
    await a.page.getByText('Журнал аудиту лише для додавання').waitFor();
    await a.page.getByRole('button', { name: 'Перевірити журнал' }).click();
    await a.page.getByText('Порушень не знайдено').waitFor();
    const code = (await a.page.locator('.code-box').innerText()).trim();
    assert.match(code, /^\d+-[0-9a-f]{12}$/);
    await a.page.getByLabel('Перевірити записаний раніше код').fill(code);
    await a.page.getByRole('button', { name: 'Перевірити код' }).click();
    await a.page.getByText(/Збігається/).waitFor();
  } finally {
    await a.ctx.close();
  }
});

await step('паспорт поля: сівозміна за роками; кадастровий номер вносить і бачить лише персонал', async () => {
  const ag = await session('agronomist@rodiva.local');
  try {
    await ag.page.goto(`${base}/fields/${f3.id}/edit`);
    await ag.page.getByLabel(/Кадастровий номер/).fill('3221480000:01:002:0999');
    await ag.page.getByRole('button', { name: /Зберегти/ }).first().click();
    await ag.page.waitForURL(new RegExp(`/fields/${f3.id}$`));
    await ag.page.getByText('3221480000:01:002:0999').waitFor();
    await ag.page.locator('#rotation').waitFor();
    assert.match(await ag.page.locator('#rotation').innerText(), /Пшениця озима/);
    await student.page.goto(`${base}/fields/${f3.id}`);
    await student.page.locator('#rotation').waitFor();
    assert.equal(await student.page.getByText('3221480000').count(), 0, 'студент не бачить кадастрового номера');
    // повертаємо як було
    const v = (await api(ag.page, 'GET', `/api/v1/fields/${f3.id}`)).body.field.version;
    assert.equal((await api(ag.page, 'PATCH', `/api/v1/fields/${f3.id}`, { version: v, cadastral_number: null })).status, 200);
  } finally {
    await ag.ctx.close();
  }
});

await step('мобільна ширина 390 px: нижня навігація, без горизонтального прокручування', async () => {
  const m = await session('student@rodiva.local', { mobile: true });
  await m.page.waitForSelector('.bottomnav');
  const overflow = await m.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `горизонтальне прокручування: ${overflow}px`);
  await m.ctx.close();
});

await step('index.html збірки, відкритий з диска, веде до автономної версії (працює без сервера)', async () => {
  const file = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'dist', 'public', 'index.html');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => pageErrors.push(`file://: ${e.message}`));
  await p.goto(pathToFileURL(file).href);
  await p.waitForURL(/\/index\.html#\/login$/, { timeout: 30000 });
  assert.ok(!p.url().includes('/dist/public/'), p.url());
  await p.waitForSelector('text=Автономна версія.');
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `горизонтальне прокручування: ${overflow}px`);
  await ctx.close();
});

await step('SERVER-RODIVA.html: як запустити RODIVA на комп’ютері коледжу (і для телефонів)', async () => {
  const file = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'SERVER-RODIVA.html');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage();
  await p.goto(pathToFileURL(file).href);
  await p.waitForSelector('h1:has-text("Запуск RODIVA на комп’ютері коледжу")');
  await p.waitForSelector('text=RODIVA-Windows.bat');
  await p.waitForSelector('text=RODIVA-Windows-LAN.bat');
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `горизонтальне прокручування: ${overflow}px`);
  await ctx.close();
});

await step('клавіатура: посилання «Перейти до основного вмісту» — перший Tab', async () => {
  const p = student.page;
  await p.goto(base + '/fields');
  await p.waitForSelector('#page-title');
  await p.keyboard.press('Tab');
  const txt = await p.evaluate(() => document.activeElement?.textContent ?? '');
  assert.match(txt, /Перейти до основного вмісту/);
});

await student.ctx.close();
await teacher.ctx.close();
await browser.close();

const failed = results.filter((r) => !r.ok);
if (pageErrors.length) console.log(`\nПомилки JavaScript на сторінках:\n  ${pageErrors.join('\n  ')}`);
console.log(`\nE2E: ${results.length - failed.length}/${results.length} сценаріїв пройдено`);
process.exit(failed.length || pageErrors.length ? 1 : 0);
