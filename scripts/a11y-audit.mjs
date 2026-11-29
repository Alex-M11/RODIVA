#!/usr/bin/env node
// Автоматична перевірка доступності (ТЗ §20, WCAG 2.2 AA) на ключових сторінках для кожної ролі.
// За замовчуванням — автономна версія index.html (сервер не потрібен); A11Y_BASE_URL=http://localhost:8080 — серверна.
//   npm run a11y                       світла й темна теми, ширина 1280 і 320 px
//   A11Y_ONLY=/fields npm run a11y     лише сторінки, що містять підрядок
// Перевіряється: мова й заголовок документа, один <h1>, область <main>; доступні назви кнопок, посилань, полів,
// вкладок і зображень (за деревом доступності Chromium); дублікати id; контраст тексту (4.5:1, великий — 3:1);
// перекомпонування на 320 px без горизонтального прокручування (WCAG 1.4.10); розмір цілей натискання 24×24 (2.5.8).
// Ручна перевірка (зчитувач екрана, клавіатура, масштаб 200 %) — у docs/ACCESSIBILITY.md.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = process.env.A11Y_BASE_URL?.replace(/\/$/, '');
const fileUrl = pathToFileURL(process.env.STANDALONE_FILE ?? path.join(root, 'index.html')).href;
const url = (p) => (server ? `${server}${p}` : `${fileUrl}#${p}`);
const only = process.env.A11Y_ONLY;
const mod = process.env.PLAYWRIGHT_MODULE ? await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href) : await import('playwright');
const { chromium } = mod.default ?? mod;
const PASSWORD = 'Pole-2026-demo';
// головний адміністратор (демо й робоча установка) — shared/src/domain.ts
const ADMIN_PASSWORD = 'Pole-2026-ADMIN';
const pwFor = (email) => (email === 'admin@rodiva.local' ? ADMIN_PASSWORD : PASSWORD);

const browser = await chromium.launch();
const problems = [];
let checked = 0;

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'uk-UA', timezoneId: 'Europe/Kyiv' });
if (!server) await ctx.route(/^https?:\/\//, (r) => r.abort()); // без мережі: результат не залежить від тайлів і погоди
const page = await ctx.newPage();
page.on('pageerror', (e) => problems.push({ where: page.url(), rule: 'js-error', detail: e.message }));
const cdp = await ctx.newCDPSession(page);

async function login(email) {
  await page.goto(url('/login'));
  await page.waitForSelector('h1', { timeout: 30000 });
  await page.evaluate(() => fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'X-Requested-With': 'RODIVA' } }).catch(() => {}));
  await page.goto(url('/login'));
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Пароль').fill(pwFor(email));
  await page.getByRole('button', { name: 'Увійти' }).click();
  await page.waitForSelector('h1:has-text("Вітаємо")', { timeout: 30000 });
}

async function apiGet(p) {
  return page.evaluate(async (p) => (await fetch(p)).json(), p);
}

const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'slider', 'spinbutton', 'option', 'treeitem']);

async function axNames(label) {
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  for (const n of nodes) {
    if (n.ignored) continue;
    const role = n.role?.value;
    const name = (n.name?.value ?? '').trim();
    if (INTERACTIVE.has(role) && !name) {
      const hidden = (n.properties ?? []).some((p) => p.name === 'hidden' && p.value?.value);
      if (!hidden) problems.push({ where: label, rule: 'name', detail: `${role} без доступної назви (backendId ${n.backendDOMNodeId})`, node: n.backendDOMNodeId });
    }
    if ((role === 'image' || role === 'img') && !name) problems.push({ where: label, rule: 'img-alt', detail: 'зображення без текстової альтернативи', node: n.backendDOMNodeId });
  }
}

/** Перевірки в самій сторінці: документ, id, контраст, цілі натискання. */
async function domChecks(label, { mobile }) {
  const out = await page.evaluate(({ mobile }) => {
    const res = [];
    const add = (rule, detail) => res.push({ rule, detail });
    const doc = document.documentElement;
    if (!doc.lang?.startsWith('uk')) add('lang', `lang="${doc.lang}"`);
    if (!document.title.trim()) add('title', 'порожній <title>');
    const h1 = [...document.querySelectorAll('h1')].filter((h) => h.offsetParent !== null || getComputedStyle(h).position === 'fixed');
    if (h1.length !== 1) add('h1', `видимих <h1>: ${h1.length}`);
    if (document.querySelectorAll('main, [role=main]').length !== 1) add('main', 'немає (або кілька) області main');
    const ids = new Map();
    for (const el of document.querySelectorAll('[id]')) ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
    for (const [id, n] of ids) if (n > 1) add('duplicate-id', `id="${id}" × ${n}`);

    // ── контраст ──
    const parse = (c) => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const blend = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 });
    const bgOf = (el) => {
      const layers = [];
      for (let e = el; e; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.backgroundImage !== 'none' && !cs.backgroundImage.startsWith('url("data:image/svg')) return null; // градієнт/картинка — не оцінюємо
        const c = parse(cs.backgroundColor);
        if (c && c.a > 0) {
          layers.push(c);
          if (c.a >= 1) break;
        }
        if (Number(cs.opacity) < 1) return null;
      }
      let bg = { r: 255, g: 255, b: 255, a: 1 };
      for (const l of layers.reverse()) bg = blend(l, bg);
      return bg;
    };
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let low = 0;
    while (walker.nextNode()) {
      const t = walker.currentNode;
      if (!t.textContent.trim()) continue;
      const el = t.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || el.closest('[aria-hidden=true], .sr-only, .leaflet-container, svg')) continue;
      if (el.closest('[disabled], [aria-disabled=true]')) continue; // неактивні елементи — виняток WCAG 1.4.3
      const fg = parse(cs.color);
      const bg = bgOf(el);
      if (!fg || !bg) continue;
      const fgB = blend(fg, bg);
      const L1 = lum(fgB), L2 = lum(bg);
      const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const size = parseFloat(cs.fontSize);
      const bold = Number(cs.fontWeight) >= 700;
      const large = size >= 24 || (bold && size >= 18.66);
      const need = large ? 3 : 4.5;
      if (ratio + 0.005 < need && low < 15) {
        low++;
        add('contrast', `${ratio.toFixed(2)}:1 < ${need}:1 — «${t.textContent.trim().slice(0, 40)}» (${cs.color} на rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)}), ${size}px, <${el.tagName.toLowerCase()} class="${el.className}">)`);
      }
    }

    // ── перекомпонування й цілі натискання (мобільна ширина) ──
    if (mobile) {
      const over = doc.scrollWidth - window.innerWidth;
      if (over > 1) {
        const wide = [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && !e.closest('.table-wrap, .report-table, [style*="overflow"], .leaflet-container, pre'))
          .slice(0, 3).map((e) => `<${e.tagName.toLowerCase()} class="${e.className}">`);
        add('reflow', `горизонтальне прокручування ${over}px: ${wide.join(', ')}`);
      }
      for (const e of document.querySelectorAll('button, a.btn, [role=button], input[type=checkbox], input[type=radio], [role=tab]')) {
        const b = e.getBoundingClientRect();
        if (!b.width || !b.height || e.closest('.leaflet-container, .sr-only')) continue;
        if (b.width < 24 && b.height < 24) add('target-size', `${Math.round(b.width)}×${Math.round(b.height)} px: «${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 30)}»`);
      }
    }
    return res;
  }, { mobile });
  for (const p of out) problems.push({ where: label, ...p });
}

async function audit(route, label) {
  if (only && !route.includes(only)) return;
  for (const scheme of ['light', 'dark']) {
    for (const mobile of [false, true]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(mobile ? { width: 320, height: 720 } : { width: 1280, height: 900 });
      await page.goto(url(route));
      await page.waitForSelector('#page-title, h1', { timeout: 30000 });
      await page.waitForLoadState('networkidle').catch(() => {});
      await page.waitForTimeout(250);
      const where = `${label} ${route} [${scheme}${mobile ? ', 320px' : ''}]`;
      await domChecks(where, { mobile });
      if (!mobile && scheme === 'light') await axNames(where);
      checked++;
    }
  }
}

console.log(`Аудит доступності: ${server ?? fileUrl}`);
await page.goto(url('/login'));
await page.waitForSelector('h1', { timeout: 30000 });
// Нова установка відкривається з першого налаштування: перевіряємо його, а для решти сторінок беремо демо-дані
if (await page.locator('h1:has-text("Перше налаштування")').count()) {
  await audit('/setup', 'гість');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url('/setup'));
  await page.getByRole('button', { name: 'Відкрити з демо-даними' }).click();
  await page.waitForSelector('h1:has-text("Вхід")', { timeout: 60000 });
}
for (const r of ['/login', '/register', '/accessibility', '/privacy']) await audit(r, 'гість');

await login('student@rodiva.local');
const f3 = (await apiGet('/api/v1/fields')).items.find((f) => f.name.startsWith('№3'));
const obs = (await apiGet(`/api/v1/fields/${f3.id}/observations`)).items?.[0];
const studentRoutes = [
  '/', '/fields', `/fields/${f3.id}`, `/fields/${f3.id}?tab=cycle`, `/fields/${f3.id}?tab=operations`, `/fields/${f3.id}?tab=observations`,
  `/fields/${f3.id}?tab=calendar`, `/fields/${f3.id}?tab=weather`, `/fields/${f3.id}?tab=satellite`, `/fields/${f3.id}?tab=history`,
  `/observations/new?field_id=${f3.id}`, ...(obs ? [`/observations/${obs.id}`] : []), '/calendar', '/notifications', '/scanner', '/identifier',
  '/learning', '/calculators', '/registry', '/machinery', '/inventory', '/reports', '/satellite', '/settings', '/sync', '/consultant'
];
for (const r of studentRoutes) await audit(r, 'студент');

// Режими з «Налаштування → Доступність»: польовий (сонце), вибрана темна тема, висока контрастність, великий текст на 320 px
const MODES = [
  { name: 'польовий режим', prefs: { fieldMode: true } },
  { name: 'польовий режим, темна', prefs: { fieldMode: true, theme: 'dark' } },
  { name: 'темна тема (вибрана)', prefs: { theme: 'dark' } },
  { name: 'висока контрастність', prefs: { highContrast: true } },
  { name: 'текст XL', prefs: { textSize: 'xl' }, mobile: true }
];
const modeRoutes = ['/', `/fields/${f3.id}`, `/fields/${f3.id}?tab=satellite`, `/observations/new?field_id=${f3.id}`, '/reports', '/settings'];
for (const m of MODES) {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(m.mobile ? { width: 320, height: 720 } : { width: 1280, height: 900 });
  await page.evaluate((prefs) => localStorage.setItem('rodiva:prefs', JSON.stringify(prefs)), m.prefs);
  for (const r of modeRoutes) {
    if (only && !r.includes(only)) continue;
    await page.goto(url(r));
    await page.reload();
    await page.waitForSelector('#page-title, h1', { timeout: 30000 });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(250);
    await domChecks(`студент ${r} [${m.name}${m.mobile ? ', 320px' : ''}]`, { mobile: Boolean(m.mobile) });
    checked++;
  }
}
await page.evaluate(() => localStorage.removeItem('rodiva:prefs'));
await page.reload();

await login('teacher@rodiva.local');
const groups = (await apiGet('/api/v1/groups')).items ?? [];
for (const r of ['/groups', ...(groups[0] ? [`/groups/${groups[0].id}`] : []), '/review', '/reference', '/reference?tab=revisions', '/fields/import']) await audit(r, 'викладач');

await login('admin@rodiva.local');
for (const r of ['/admin', '/admin?tab=settings', '/admin?tab=security', '/settings']) await audit(r, 'адміністратор');

// ШІ-консультант з розмовою (серверна версія): модель — OpenAI-сумісний сервер у самому скрипті
if (server && (!only || '/consultant'.includes(only))) {
  const { createServer } = await import('node:http');
  const fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '## Порада\nКоротко: **огляньте поле**.\n- перше\n- друге\n1. крок' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const patchConsultant = (body) => page.evaluate(async (b) => (await fetch('/api/v1/admin/consultant', { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: JSON.stringify(b) })).status, body);
  const st = await patchConsultant({ provider: 'openai', base_url: `http://127.0.0.1:${fake.address().port}/v1`, model: 'a11y', audience: 'all' });
  if (st !== 200) throw new Error(`Не вдалося ввімкнути консультанта: ${st}`);
  for (const scheme of ['light', 'dark']) {
    for (const mobile of [false, true]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(mobile ? { width: 320, height: 720 } : { width: 1280, height: 900 });
      await page.goto(url(`/consultant?field=${f3.id}`));
      await page.getByText(/Що ШІ дізнається/).click();
      await page.getByLabel('Ваше питання').fill('Питання для перевірки доступності');
      await page.getByRole('button', { name: 'Надіслати' }).click();
      await page.locator('.bubble.ai .rich').waitFor();
      const where = `адміністратор /consultant (розмова) [${scheme}${mobile ? ', 320px' : ''}]`;
      await domChecks(where, { mobile });
      if (!mobile && scheme === 'light') await axNames(where);
      checked++;
    }
  }
  await audit('/admin?tab=settings', 'адміністратор (консультант увімкнено)');
  await patchConsultant({ provider: 'off', audience: 'staff' });
  await new Promise((r) => fake.close(r));
}

await browser.close();

const byRule = new Map();
for (const p of problems) byRule.set(p.rule, [...(byRule.get(p.rule) ?? []), p]);
console.log(`Перевірено станів сторінок: ${checked}`);
if (!problems.length) {
  console.log('Порушень не знайдено.');
  process.exit(0);
}
for (const [rule, list] of byRule) {
  console.log(`\n${rule}: ${list.length}`);
  const uniq = new Map();
  for (const p of list) if (!uniq.has(p.detail)) uniq.set(p.detail, p.where);
  for (const [d, w] of [...uniq].slice(0, 25)) console.log(`  - ${d}\n      ${w}`);
}
process.exit(1);
