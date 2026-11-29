#!/usr/bin/env node
// Навантажувальна перевірка сервера RODIVA: «ціла група на парі» — N студентів одночасно входять, відкривають
// головну, поля, сповіщення, додають спостереження й фото (з паузами, як люди). Наприкінці — таблиця часу
// відповіді (медіана, 95-й і 99-й процентилі), частка помилок і запитів за секунду.
//
// ЗАПУСКАЙТЕ НА ТЕСТОВІЙ УСТАНОВЦІ (копія або демо-дані), не на робочій: тест створює акаунти
// load-…@load.rodiva.test і спостереження «Навантажувальний тест»; акаунти наприкінці блокуються.
//
//   Сервер: TRUST_PROXY=true (кожен віртуальний студент — окрема адреса в X-Forwarded-For, як телефони в Wi-Fi
//   коледжу; без цього всі запити — з однієї адреси й упираються в обмеження частоти входів).
//   node scripts/load-test.mjs --url http://127.0.0.1:8080 --users 60 --seconds 120
//   Змінні: RODIVA_ADMIN_EMAIL (типово admin@rodiva.local), RODIVA_ADMIN_PASSWORD (типово стандартний),
//   NODE_EXTRA_CA_CERTS=storage/tls/ca.crt — для https з сертифікатом RODIVA коледжу.
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const URL_BASE = (arg('url', process.env.RODIVA_URL ?? 'http://127.0.0.1:8080')).replace(/\/$/, '');
const USERS = Number(arg('users', 60));
const SECONDS = Number(arg('seconds', 120));
const RAMP = Number(arg('ramp', Math.min(30, Math.max(5, SECONDS / 4))));
const THINK = [Number(arg('think-min', 1)), Number(arg('think-max', 4))];
const JSON_OUT = arg('json', null);
const ADMIN_EMAIL = process.env.RODIVA_ADMIN_EMAIL ?? 'admin@rodiva.local';
const ADMIN_PASSWORD = process.env.RODIVA_ADMIN_PASSWORD ?? 'Pole-2026-ADMIN';

const local = /^https?:\/\/(localhost|127\.|\[::1\])/.test(URL_BASE);
if (!local && !process.argv.includes('--yes')) {
  console.error(`Сервер ${URL_BASE} — не на цьому комп’ютері. Тест створює акаунти й записи; запускайте його на тестовій установці й додайте --yes, якщо впевнені.`);
  process.exit(2);
}

const RUN = randomBytes(3).toString('hex');
const PASSWORD = `load-${RUN}-pw`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** Клієнт з cookie сесії й власною «адресою» (X-Forwarded-For). */
class Agent {
  constructor(ip) {
    this.ip = ip;
    this.cookie = '';
  }
  async req(method, path, body, raw) {
    const headers = { 'X-Forwarded-For': this.ip };
    if (this.cookie) headers.Cookie = this.cookie;
    if (method !== 'GET') headers['X-Requested-With'] = 'RODIVA';
    let payload;
    if (raw) {
      headers['Content-Type'] = raw.type;
      payload = raw.data;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const t = performance.now();
    const r = await fetch(URL_BASE + path, { method, headers, body: payload });
    const text = await r.text();
    const ms = performance.now() - t;
    for (const c of r.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(';');
      if (pair.startsWith('rodiva_session=')) this.cookie = pair.endsWith('=') ? '' : pair;
    }
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: r.status, body: json, ms };
  }
}

const stats = new Map();
const errors = new Map();
function record(name, r) {
  if (!stats.has(name)) stats.set(name, []);
  stats.get(name).push(r.ms);
  if (r.status >= 400) {
    const k = `${name} → ${r.status}${r.body?.error?.code ? ` ${r.body.error.code}` : ''}`;
    errors.set(k, (errors.get(k) ?? 0) + 1);
  }
}
async function timed(name, agent, method, path, body, raw) {
  try {
    const r = await agent.req(method, path, body, raw);
    record(name, r);
    return r;
  } catch (e) {
    const k = `${name} → мережа: ${e.cause?.code ?? e.message}`;
    errors.set(k, (errors.get(k) ?? 0) + 1);
    if (!stats.has(name)) stats.set(name, []);
    return { status: 0, body: null, ms: 0 };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const think = () => sleep((THINK[0] + Math.random() * (THINK[1] - THINK[0])) * 1000);
const pick = (a) => a[Math.floor(Math.random() * a.length)];

// ── підготовка: адміністратор створює акаунти студентів і призначає їм поля ─────────────────────────────
console.log(`Навантажувальна перевірка RODIVA: ${URL_BASE}, студентів ${USERS}, ${SECONDS} с (розгін ${RAMP} с), пауза між діями ${THINK[0]}–${THINK[1]} с`);
const admin = new Agent('10.77.0.1');
const st = await admin.req('GET', '/api/v1/setup/status');
if (st.status !== 200) throw new Error(`Сервер не відповідає: ${st.status}`);
const login = await admin.req('POST', '/api/v1/auth/login', { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
if (login.status !== 200) throw new Error(`Вхід адміністратора: ${login.status} ${login.body?.error?.message ?? ''} (задайте RODIVA_ADMIN_EMAIL і RODIVA_ADMIN_PASSWORD)`);
const fields = (await admin.req('GET', '/api/v1/fields')).body?.items ?? [];
if (!fields.length) throw new Error('На сервері немає жодного поля — створіть хоча б одне (або запустіть на установці з демо-даними)');
const emails = Array.from({ length: USERS }, (_, i) => `load-${RUN}-${String(i + 1).padStart(3, '0')}@load.rodiva.test`);
const imp = await admin.req('POST', '/api/v1/admin/users/import', {
  rows: emails.map((email, i) => ({ line: i + 2, email, display_name: `Навантаження ${RUN} ${i + 1}`, role: 'студент', password: PASSWORD, group: '' })),
  default_role: 'student'
});
if (imp.status !== 200 || imp.body.summary.create !== USERS) throw new Error(`Створення акаунтів: ${imp.status} ${JSON.stringify(imp.body?.summary ?? imp.body)}`);
const list = (await admin.req('GET', `/api/v1/admin/users?q=load-${RUN}&limit=500`)).body.items;
const ids = new Map(list.map((u) => [u.email, u.id]));
for (let i = 0; i < emails.length; i++) {
  const r = await admin.req('POST', `/api/v1/fields/${fields[i % fields.length].id}/assignments`, { user_id: ids.get(emails[i]) });
  if (r.status !== 201) throw new Error(`Призначення поля: ${r.status} ${r.body?.error?.message ?? ''}`);
}
console.log(`  підготовлено: ${USERS} акаунтів, поля: ${fields.slice(0, Math.min(fields.length, USERS)).map((f) => f.name).join(', ')}`);

// ── сценарій одного студента ─────────────────────────────────────────────────────────────────────────────
const end = Date.now() + RAMP * 1000 + SECONDS * 1000;
let actions = 0;
let obsCreated = 0;
let photos = 0;
async function student(i) {
  await sleep((RAMP * 1000 * i) / USERS);
  const a = new Agent(`10.77.${1 + Math.floor(i / 250)}.${2 + (i % 250)}`);
  const r = await timed('вхід', a, 'POST', '/api/v1/auth/login', { email: emails[i], password: PASSWORD });
  if (r.status !== 200) return;
  const my = (await timed('поля (список)', a, 'GET', '/api/v1/fields')).body?.items ?? [];
  const field = my[0];
  while (Date.now() < end) {
    const x = Math.random();
    if (x < 0.35) {
      // головна: як браузер — кілька запитів одночасно
      await Promise.all([
        timed('головна: /me', a, 'GET', '/api/v1/me'),
        timed('головна: календар', a, 'GET', '/api/v1/calendar/upcoming'),
        timed('головна: сповіщення', a, 'GET', '/api/v1/notifications'),
        timed('головна: поля', a, 'GET', '/api/v1/fields'),
        timed('головна: навчання', a, 'GET', '/api/v1/me/learning')
      ]);
    } else if (x < 0.6 && field) {
      await Promise.all([timed('поле: картка', a, 'GET', `/api/v1/fields/${field.id}`), timed('поле: спостереження', a, 'GET', `/api/v1/fields/${field.id}/observations`)]);
    } else if (x < 0.72) {
      await timed('сповіщення', a, 'GET', '/api/v1/notifications');
    } else if (x < 0.8) {
      await timed('довідник культур', a, 'GET', '/api/v1/reference/crops');
    } else if (x < 0.95 && field) {
      const o = await timed('нове спостереження', a, 'POST', '/api/v1/observations', {
        field_id: field.id,
        category: pick(['weed', 'pest', 'disease', 'emergence', 'nutrition']),
        description: `Навантажувальний тест ${RUN}: запис студента ${i + 1}`,
        observed_at: new Date().toISOString()
      });
      if (o.status === 201) obsCreated++;
    } else if (field) {
      const p = await timed('фото', a, 'POST', `/api/v1/photos?field_id=${field.id}`, undefined, { type: 'image/png', data: PNG });
      if (p.status === 200 || p.status === 201) photos++;
    }
    actions++;
    await think();
  }
}

const t0 = Date.now();
const timer = setInterval(() => {
  const n = [...stats.values()].reduce((s, a) => s + a.length, 0);
  process.stdout.write(`\r  ${Math.round((Date.now() - t0) / 1000)} с: запитів ${n}, помилок ${[...errors.values()].reduce((s, x) => s + x, 0)}   `);
}, 2000);
await Promise.all(emails.map((_, i) => student(i)));
clearInterval(timer);
const wall = (Date.now() - t0) / 1000;
process.stdout.write('\n');

// ── прибирання: акаунти тесту блокуються (записи лишаються — тому лише тестова установка) ─────────────
let blocked = 0;
for (const id of ids.values()) if ((await admin.req('PATCH', `/api/v1/admin/users/${id}`, { status: 'blocked' })).status === 200) blocked++;

// ── звіт ─────────────────────────────────────────────────────────────────────────────────────────────────
const q = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0);
const rows = [...stats.entries()].map(([name, a]) => {
  const s = [...a].sort((x, y) => x - y);
  return { name, n: s.length, p50: q(s, 50), p95: q(s, 95), p99: q(s, 99), max: s[s.length - 1] ?? 0 };
});
const total = rows.reduce((s, r) => s + r.n, 0);
const errTotal = [...errors.values()].reduce((s, x) => s + x, 0);
const all = [...stats.values()].flat().sort((x, y) => x - y);
const pad = (s, n) => String(s).padEnd(n);
const num = (x) => String(Math.round(x)).padStart(7);
console.log(`\n${pad('Дія', 26)}${'запитів'.padStart(8)}${'медіана'.padStart(9)}${'95%'.padStart(8)}${'99%'.padStart(8)}${'макс'.padStart(8)}  (мс)`);
for (const r of rows) console.log(`${pad(r.name, 26)}${String(r.n).padStart(8)}${num(r.p50)}  ${num(r.p95)} ${num(r.p99)} ${num(r.max)}`);
console.log(`${pad('УСЕ', 26)}${String(total).padStart(8)}${num(q(all, 50))}  ${num(q(all, 95))} ${num(q(all, 99))} ${num(all[all.length - 1] ?? 0)}`);
console.log(`\nЗа ${Math.round(wall)} с: ${total} запитів (${(total / wall).toFixed(1)} за секунду), дій студентів ${actions}, спостережень ${obsCreated}, фото ${photos}.`);
console.log(`Помилки: ${errTotal} (${total ? ((100 * errTotal) / total).toFixed(2) : 0} %)`);
for (const [k, n] of errors) console.log(`  ${k}: ${n}`);
if ([...errors.keys()].some((k) => /→ 429/.test(k))) console.log('  429 — обмеження частоти: запустіть сервер з TRUST_PROXY=true (див. початок файла).');
console.log(`Акаунти тесту заблоковано: ${blocked} з ${USERS} (load-${RUN}-…@load.rodiva.test).`);
const verdict = errTotal / Math.max(1, total) < 0.01 && q(all, 95) < 1000;
console.log(verdict ? '\nВИСНОВОК: сервер витримує таке навантаження (помилок < 1 %, 95 % відповідей швидше за 1 с).' : '\nВИСНОВОК: є проблеми — див. помилки й час відповіді вище.');
if (JSON_OUT) await fs.writeFile(JSON_OUT, JSON.stringify({ url: URL_BASE, users: USERS, seconds: SECONDS, wall, total, errors: Object.fromEntries(errors), rows, overall: { p50: q(all, 50), p95: q(all, 95), p99: q(all, 99) }, actions, obsCreated, photos }, null, 2));
process.exit(verdict ? 0 : 1);
