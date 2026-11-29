// ШІ-консультант: ключ лише на сервері (зашифрований, у заголовку, не в адресі), мінімум даних до моделі,
// ліміти, доступ за налаштуванням адміністратора, зрозумілі помилки без тіла відповіді сервісу;
// Gemini як постачальник ШІ-сканера фото (вибір лише з визначника, гіпотези — на перевірку агронома).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, login, query, setup, type TestEnv } from './helpers.js';
import { config } from '../src/config.js';
import { uuid } from '../../shared/src/ids.js';
import { encodePng } from '../src/modules/photos/png.js';

let env: TestEnv;
const KEY = 'AIzaFAKE-consultant-key-0123456789abcdef';

interface Seen { url: string; headers: IncomingMessage['headers']; body: any }
const seen: Seen[] = [];
let mode: 'ok' | 'bad_key' | 'no_model' | 'quota' | 'blocked' | 'slow' | 'scan' = 'ok';
let fake: Server;

function reply(res: any, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

before(async () => {
  env = await setup();
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ url: req.url ?? '', headers: req.headers, body });
      if (req.url?.startsWith('/v1/chat/completions')) {
        if (req.headers.authorization && req.headers.authorization !== 'Bearer local-secret') return reply(res, 401, { error: { message: 'bad token' } });
        return reply(res, 200, { model: body.model, choices: [{ message: { role: 'assistant', content: 'Локальна модель: **так**.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5 } });
      }
      if (mode === 'slow') return setTimeout(() => reply(res, 200, {}), 1500);
      if (mode === 'bad_key') return reply(res, 400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key. SECRET-DETAIL', status: 'INVALID_ARGUMENT' } });
      if (mode === 'no_model') return reply(res, 404, { error: { code: 404, message: 'models/x is not found' } });
      if (mode === 'quota') return reply(res, 429, { error: { code: 429, message: 'quota' } });
      if (mode === 'blocked') return reply(res, 200, { promptFeedback: { blockReason: 'SAFETY' } });
      if (mode === 'scan') {
        return reply(res, 200, { candidates: [{ content: { parts: [{ text: JSON.stringify({ subject_probability: 0.95, predictions: [{ name: 'Борошниста роса', latin: 'Blumeria graminis', probability: 0.83 }, { name: 'Вигадана хвороба', probability: 0.1 }] }) }] }, finishReason: 'STOP' }] });
      }
      const last = body?.contents?.[body.contents.length - 1]?.parts?.[0]?.text ?? '';
      return reply(res, 200, {
        candidates: [{ content: { role: 'model', parts: [{ text: 'думки', thought: true }, { text: `## Порада\n- Огляньте поле.\n- Відповідь на: ${last.slice(0, 40)}` }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30 }
      });
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  config.geminiApiBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1beta`;
});
after(async () => {
  await new Promise<void>((r) => fake.close(() => r()));
  await env.close();
});

const fakeBase = () => `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;

test('налаштування: лише адміністратор; пробний запит перед збереженням; ключ зашифровано, у браузер і журнал — маска', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  assert.equal((await new Client(env.base).get('/api/v1/consultant/status')).status, 401);
  const s0 = await st.get('/api/v1/consultant/status');
  assert.equal(s0.status, 200);
  assert.equal(s0.body.enabled, false);
  assert.equal((await st.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Привіт' }] })).status, 422);
  assert.equal((await st.get('/api/v1/admin/consultant')).status, 403);
  assert.equal((await st.patch('/api/v1/admin/consultant', { provider: 'gemini', key: KEY })).status, 403);

  const a = await login(env.base, 'admin@rodiva.local');
  assert.equal((await a.patch('/api/v1/admin/consultant', { provider: 'gemini' })).status, 422, 'без ключа не можна');
  assert.equal((await a.patch('/api/v1/admin/consultant', { provider: 'gemini', key: 'з пробілами і кирилицею' })).status, 422);
  assert.equal((await a.patch('/api/v1/admin/consultant', { provider: 'openai', base_url: 'file:///etc/passwd', model: 'llama3' })).status, 422);
  assert.equal((await a.patch('/api/v1/admin/consultant', { provider: 'openai', base_url: 'http://user:pw@127.0.0.1:1/v1', model: 'llama3' })).status, 422);

  mode = 'bad_key';
  const bad = await a.patch('/api/v1/admin/consultant', { provider: 'gemini', key: KEY, model: 'gemini-3.8-flash' });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error.message, /Пробний запит не вдався: Gemini відхилив ключ/);
  assert.ok(!bad.text.includes('SECRET-DETAIL'), 'тіло відповіді сервісу не показується');
  assert.equal((await a.get('/api/v1/admin/consultant')).body.provider, 'off', 'невдала перевірка — нічого не збережено');

  mode = 'ok';
  seen.length = 0;
  const ok = await a.patch('/api/v1/admin/consultant', { provider: 'gemini', key: KEY, model: 'gemini-3.8-flash' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.key_set, true);
  assert.equal(ok.body.key_masked, `${KEY.slice(0, 4)}…${KEY.slice(-4)}`);
  assert.ok(ok.body.test.ms >= 0);
  assert.ok(!ok.text.includes(KEY));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers['x-goog-api-key'], KEY, 'ключ — у заголовку');
  assert.ok(!seen[0].url.includes(KEY) && !seen[0].url.includes('key='), 'ключа немає в адресі');
  assert.equal(seen[0].url, '/v1beta/models/gemini-3.8-flash:generateContent');

  const stored = await query("SELECT value FROM app_settings WHERE key = 'consultant.key'");
  assert.match(stored[0].value, /^v1:/);
  assert.ok(!stored[0].value.includes(KEY), 'у базі ключ зашифрований');
  const log = await query("SELECT before_json, after_json FROM audit_logs WHERE action = 'settings.consultant' ORDER BY id DESC LIMIT 1");
  assert.ok(!JSON.stringify(log[0]).includes(KEY), 'у журналі — маска');
});

test('Gemini зі студентами — лише з підтвердженням, що їм є 18 (умови Gemini API); типово — лише персонал', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  assert.equal((await a.get('/api/v1/admin/consultant')).body.audience, 'staff');
  const s = await st.get('/api/v1/consultant/status');
  assert.deepEqual([s.body.enabled, s.body.allowed], [true, false]);
  assert.equal((await st.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Привіт' }] })).status, 403);
  const no = await a.patch('/api/v1/admin/consultant', { audience: 'all' });
  assert.equal(no.status, 422);
  assert.match(no.body.error.message, /до 18 років/);
  const yes = await a.patch('/api/v1/admin/consultant', { audience: 'all', adults_confirmed: true });
  assert.equal(yes.status, 200, yes.text);
  assert.equal((await st.get('/api/v1/consultant/status')).body.allowed, true);
});

test('питання з полем: до моделі — узагальнений опис без назви, координат і людей; відповідь без «думок»; аудит без тексту', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  const fieldId = env.s.fieldIds.f3;
  const fieldName = (await query('SELECT name FROM fields WHERE id = $1', [fieldId]))[0].name;
  await query("UPDATE fields SET cadastral_number = '3221480000:01:002:0145' WHERE id = $1", [fieldId]);
  const ctx = await st.get(`/api/v1/consultant/context?field_id=${fieldId}`);
  assert.equal(ctx.status, 200, ctx.text);
  assert.match(ctx.body.text, /Культура: /);
  assert.equal(ctx.body.field_name, fieldName);

  seen.length = 0;
  const q = 'Що зробити на полі цього тижня? Мій телефон 0501234567';
  const r = await st.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: q }], field_id: fieldId });
  assert.equal(r.status, 200, r.text);
  assert.match(r.body.reply, /^## Порада/);
  assert.ok(!r.body.reply.includes('думки'), 'службові «думки» моделі не показуються');
  assert.equal(r.body.used_24h, 1);
  assert.equal(r.body.daily_limit, 30);
  const sent = JSON.stringify(seen[0].body);
  const sys = seen[0].body.systemInstruction.parts[0].text as string;
  assert.match(sys, /ДАНІ ПОЛЯ/);
  assert.match(sys, /Державний реєстр/);
  assert.ok(!sent.includes(fieldName), 'назва поля не передається');
  assert.ok(!sent.includes('3221480000'), 'кадастровий номер не передається');
  const f = (await query('SELECT centroid_lat, centroid_lon FROM fields WHERE id = $1', [fieldId]))[0];
  assert.ok(!sent.includes(String(f.centroid_lat).slice(0, 7)), 'координати не передаються');
  assert.ok(!/student@|Студент Петренко|Pole-2026/.test(sent), 'імена й пошта не передаються');
  assert.equal(seen[0].body.contents[0].role, 'user');

  const log = await query("SELECT after_json, object_id FROM audit_logs WHERE action = 'consultant.ask' ORDER BY id DESC LIMIT 1");
  assert.equal(log[0].object_id, fieldId);
  assert.equal(log[0].after_json.chars_in, q.length);
  assert.ok(!JSON.stringify(log[0]).includes('телефон'), 'текст питання не зберігається');

  // багатоходова розмова: ролі user/model
  seen.length = 0;
  const r2 = await st.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: q }, { role: 'assistant', text: r.body.reply }, { role: 'user', text: 'А якщо дощ?' }] });
  assert.equal(r2.status, 200);
  assert.deepEqual(seen[0].body.contents.map((c: any) => c.role), ['user', 'model', 'user']);
  assert.ok(!JSON.stringify(seen[0].body).includes('КІНЕЦЬ ДАНИХ ПОЛЯ'), 'без поля — без контексту');
});

test('чуже поле — 404; невалідна розмова — 422; помилки моделі — зрозумілим текстом', async () => {
  const st2 = await login(env.base, 'student2@rodiva.local');
  const other = env.s.fieldIds.f3;
  const can = (await query('SELECT 1 FROM field_assignments WHERE field_id = $1 AND user_id = $2', [other, env.s.users.student2])).length;
  if (!can) assert.equal((await st2.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Привіт' }], field_id: other })).status, 404);
  assert.equal((await st2.post('/api/v1/consultant/chat', { messages: [{ role: 'assistant', text: 'Я модель' }] })).status, 422);
  assert.equal((await st2.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'x'.repeat(2001) }] })).status, 422);
  assert.equal((await st2.post('/api/v1/consultant/chat', { messages: Array.from({ length: 17 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'ok' })) })).status, 422);

  const t = await login(env.base, 'teacher@rodiva.local');
  mode = 'blocked';
  const b = await t.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Питання' }] });
  assert.equal(b.status, 502);
  assert.match(b.body.error.message, /фільтрами безпеки/);
  mode = 'quota';
  const qq = await t.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Питання' }] });
  assert.equal(qq.status, 429);
  mode = 'no_model';
  assert.match((await t.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Питання' }] })).body.error.message, /Модель «gemini-3.8-flash» не знайдено/);
  const saved = config.consultantTimeoutMs;
  config.consultantTimeoutMs = 300;
  mode = 'slow';
  const slow = await t.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Питання' }] });
  config.consultantTimeoutMs = saved;
  assert.equal(slow.status, 502);
  assert.match(slow.body.error.message, /не відповів вчасно/);
  mode = 'ok';
  const errs = await query("SELECT after_json FROM audit_logs WHERE action = 'consultant.error' ORDER BY id");
  assert.deepEqual(errs.map((e: any) => e.after_json.code), ['blocked', 'quota', 'model', 'timeout']);
});

test('ліміти: на добу (налаштовує адміністратор) і лише для персоналу — за вибором адміністратора', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  assert.equal((await a.patch('/api/v1/admin/consultant', { student_daily: 2 })).status, 200);
  const st = await login(env.base, 'student@rodiva.local');
  const status = await st.get('/api/v1/consultant/status');
  assert.equal(status.body.used_24h, 2);
  assert.equal(status.body.daily_limit, 2);
  const over = await st.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Ще питання' }] });
  assert.equal(over.status, 429);
  assert.match(over.body.error.message, /Ліміт 2 відповідей/);

  assert.equal((await a.patch('/api/v1/admin/consultant', { audience: 'staff', student_daily: 30 })).status, 200);
  assert.equal((await st.get('/api/v1/consultant/status')).body.allowed, false);
  assert.equal((await st.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Питання' }] })).status, 403);
  const ag = await login(env.base, 'agronomist@rodiva.local');
  assert.equal((await ag.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Питання' }] })).status, 200);
  assert.equal((await a.patch('/api/v1/admin/consultant', { audience: 'all' })).status, 200);
});

test('власна модель коледжу (OpenAI-сумісна, напр. Ollama): дані не виходять за межі мережі', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  const r = await a.patch('/api/v1/admin/consultant', { provider: 'openai', base_url: `${fakeBase()}/`, model: 'llama3.1:8b', key: 'local-secret' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.base_url, fakeBase());
  const st = await login(env.base, 'student@rodiva.local');
  const s = await st.get('/api/v1/consultant/status');
  assert.equal(s.body.external, null, 'зовнішнього сервісу немає');
  seen.length = 0;
  const ans = await st.post('/api/v1/consultant/chat', { messages: [{ role: 'user', text: 'Працюєш?' }] });
  assert.equal(ans.status, 200, ans.text);
  assert.equal(ans.body.reply, 'Локальна модель: **так**.');
  assert.equal(seen[0].headers.authorization, 'Bearer local-secret');
  assert.equal(seen[0].body.messages[0].role, 'system');
  assert.equal(seen[0].body.model, 'llama3.1:8b');
  // власна модель коледжу не має вікових обмежень сторонніх умов
  assert.equal((await a.patch('/api/v1/admin/consultant', { adults_confirmed: false })).status, 200);
  assert.equal((await st.get('/api/v1/consultant/status')).body.allowed, true);
  // повернути Gemini для наступного тесту
  assert.equal((await a.patch('/api/v1/admin/consultant', { provider: 'gemini', key: KEY, model: 'gemini-3.8-flash', base_url: null, adults_confirmed: true })).status, 200);
});

test('Gemini для ШІ-сканера: вмикає адміністратор; модель обирає лише з визначника; без EXIF/GPS; гіпотеза — на перевірку', async () => {
  const a = await login(env.base, 'admin@rodiva.local');
  assert.equal((await a.patch('/api/v1/admin/consultant', { photos: true })).status, 200);
  const st = await login(env.base, 'student@rodiva.local');
  const status = await st.get('/api/v1/ai/status');
  assert.equal(status.body.provider, 'gemini');
  assert.match(status.body.external_service, /Gemini/);
  const id = uuid();
  const png = encodePng(32, 32, () => [90, 140, 70]);
  assert.equal((await st.req('POST', `/api/v1/photos?id=${id}`, undefined, { raw: png, headers: { 'Content-Type': 'image/png' } })).status, 201);
  mode = 'scan';
  seen.length = 0;
  const r = await st.post('/api/v1/ai/detections', { photo_id: id, task: 'disease' });
  mode = 'ok';
  assert.equal(r.status, 201, r.text);
  const body = seen[0].body;
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.equal(body.contents[0].parts[0].inlineData.mimeType, 'image/png');
  assert.match(body.contents[0].parts[1].text, /Blumeria graminis/, 'перелік визначника в запиті');
  assert.ok(!JSON.stringify(body).includes('latitude'));
  const h = r.body.detection.hypotheses;
  assert.equal(h[0].guide_id, 'blumeria-graminis');
  assert.equal(h[0].confidence, 0.83);
  assert.equal(h[1].guide_id, null, 'назва поза визначником — без прив’язки, вирішує агроном');
  assert.equal(r.body.detection.model.provider, 'gemini');
  assert.equal(r.body.detection.model.version, 'gemini-3.8-flash');
  assert.equal(r.body.detection.status, 'hint');
  // лише персонал — студентам ШІ-сканер працює типовою моделлю, агроному — через Gemini
  assert.equal((await a.patch('/api/v1/admin/consultant', { audience: 'staff' })).status, 200);
  assert.notEqual((await st.get('/api/v1/ai/status')).body.provider, 'gemini');
  const ag = await login(env.base, 'agronomist@rodiva.local');
  assert.equal((await ag.get('/api/v1/ai/status')).body.provider, 'gemini');
  // вимкнення консультанта вимикає й Gemini для фото
  assert.equal((await a.patch('/api/v1/admin/consultant', { provider: 'off' })).status, 200);
  assert.notEqual((await st.get('/api/v1/ai/status')).body.provider, 'gemini');
});
