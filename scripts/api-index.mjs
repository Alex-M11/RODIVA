#!/usr/bin/env node
// Перелік маршрутів API для docs/API.md — з реєстрацій r.get/post/… у server/src (не вручну, щоб не розходився з кодом).
//   node scripts/api-index.mjs          оновити таблицю між <!-- routes:start --> і <!-- routes:end -->
//   node scripts/api-index.mjs --check  лише перевірити, що таблиця актуальна (код виходу 1, якщо ні)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'server', 'src');
const doc = path.join(root, 'docs', 'API.md');

const MODULES = {
  identity: 'Вхід, профіль, сесії, двофакторний вхід',
  admin: 'Адміністрування',
  fields: 'Поля, межі, призначення, імпорт/експорт меж',
  agronomy: 'Культури, сезони, плани, готовність',
  records: 'Факти операцій, урожай',
  observations: 'Спостереження',
  photos: 'Фото',
  voice: 'Голосові нотатки',
  calendar: 'Агрокалендар',
  notifications: 'Сповіщення',
  channels: 'Канали доставки (Web Push, email, Telegram)',
  calculators: 'Калькулятори',
  reports: 'Звіти',
  weather: 'Погода',
  satellite: 'Супутниковий моніторинг',
  inventory: 'Склад',
  machinery: 'Техніка',
  protection: 'Захист рослин (реєстр ЗЗР, журнал обробок)',
  ai: 'ШІ-сканер і довідник-визначник',
  education: 'Групи й прогрес',
  learning: 'Навчальний центр (курси, завдання, огляди)',
  reference: 'Довідники з версіями',
  audit: 'Історія змін',
  sync: 'Офлайн-синхронізація',
  meta: 'Службове'
};
const CONSTS = { ADMIN: ['admin'], EDITORS: ['teacher', 'agronomist', 'admin'], PUBLISHERS: ['admin'], STAFF: ['teacher', 'agronomist', 'manager', 'admin'] };
const ROLE = { student: 'студент', teacher: 'викладач', agronomist: 'агроном', manager: 'керівник', admin: 'адміністратор' };

function walk(d, out = []) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

const routes = [];
for (const f of walk(src)) {
  const s = fs.readFileSync(f, 'utf8');
  const re = /\br\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(s))) {
    // аргументи виклику з урахуванням дужок і рядків — щоб знайти параметри { auth: … }
    let i = s.indexOf('(', m.index) + 1;
    let depth = 1;
    let q = null;
    const start = i;
    for (; i < s.length && depth; i++) {
      const c = s[i];
      if (q) {
        if (c === '\\') i++;
        else if (c === q) q = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') q = c;
      else if ('({['.includes(c)) depth++;
      else if (')}]'.includes(c)) depth--;
    }
    const call = s.slice(start, i - 1);
    const am = /\{\s*auth:\s*(true|\[[^\]]*\]|[A-Z_]+)/.exec(call);
    let access = 'без входу';
    if (am) {
      if (am[1] === 'true') access = 'після входу';
      else {
        const list = am[1].startsWith('[') ? [...am[1].matchAll(/'(\w+)'/g)].map((x) => x[1]) : CONSTS[am[1]] ?? [am[1]];
        access = list.map((r) => ROLE[r] ?? r).join(', ');
      }
    } else if (/\bme\(ctx\)|ctx\.user/.test(call)) access = 'після входу (перевірка в обробнику)';
    const rel = path.relative(src, f).split(path.sep);
    const mod = rel[0] === 'modules' ? (rel[1].endsWith('.ts') ? rel[1].replace(/\.routes\.ts$/, '') : rel[1]) : rel[0];
    routes.push({ mod, method: m[1].toUpperCase(), path: m[2], access });
  }
}

const order = Object.keys(MODULES);
routes.sort((a, b) => (order.indexOf(a.mod) - order.indexOf(b.mod)) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
let table = `Усього маршрутів: **${routes.length}**. «Після входу» — потрібна сесія; доступ до конкретного поля, групи чи запису\nобробник перевіряє окремо (чуже → 404).\n`;
for (const mod of [...new Set(routes.map((r) => r.mod))]) {
  const list = routes.filter((r) => r.mod === mod);
  table += `\n### ${MODULES[mod] ?? mod} (${list.length})\n\n| Метод | Адреса | Доступ |\n|---|---|---|\n`;
  for (const r of list) table += `| ${r.method} | \`${r.path}\` | ${r.access} |\n`;
}

const text = fs.readFileSync(doc, 'utf8');
const a = text.indexOf('<!-- routes:start -->');
const b = text.indexOf('<!-- routes:end -->');
if (a < 0 || b < 0) throw new Error('docs/API.md: немає позначок <!-- routes:start --> / <!-- routes:end -->');
const next = `${text.slice(0, a)}<!-- routes:start -->\n${table}\n${text.slice(b)}`;
if (process.argv.includes('--check')) {
  if (next !== text) {
    console.error('docs/API.md застарів: виконайте node scripts/api-index.mjs');
    process.exit(1);
  }
  console.log(`docs/API.md актуальний (${routes.length} маршрутів)`);
} else {
  fs.writeFileSync(doc, next);
  console.log(`docs/API.md: ${routes.length} маршрутів`);
}
