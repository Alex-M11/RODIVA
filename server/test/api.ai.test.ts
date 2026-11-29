// ШІ-сканер у режимі «підказка», довідник-визначник, коментарі агронома (ТЗ §5.17, §30, §32.1, §27.3).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { login, query, setup, type Client, type TestEnv } from './helpers.js';
import { uuid } from '../../shared/src/ids.js';
import { config } from '../src/config.js';
import { encodePng } from '../src/modules/photos/png.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());
const X = () => env.s.extra as any;

const png = () => encodePng(48, 36, (x, y) => ((x - 24) ** 2 + (y - 18) ** 2 < 120 ? [179, 95, 166] : [95, 143, 69]));
/** Ознаки «фото»: 70 % зелень, 30 % рожево-фіолетовий (кошики осоту), різке, світле. */
const thistle = { hue: [0, 0, 0, 0.7, 0, 0, 0, 0, 0, 0, 0.3, 0], brightness: 130, sharpness: 400, plant_share: 0.7 };

async function upload(c: Client, fieldId?: string): Promise<string> {
  const id = uuid();
  const r = await c.req('POST', `/api/v1/photos?id=${id}${fieldId ? `&field_id=${fieldId}` : ''}`, undefined, { raw: png(), headers: { 'Content-Type': 'image/png' } });
  assert.equal(r.status, 201, r.text);
  return id;
}

test('визначник: 16 записів з ознаками й джерелом; редагують викладач/агроном, перевіряє агроном; без назв препаратів і норм', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  const list = await st.get('/api/v1/guide');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 16);
  assert.equal(list.body.can_edit, false);
  const cir = list.body.items.find((e: any) => e.id === 'cirsium-arvense');
  assert.equal(cir.kind, 'weed');
  assert.equal(cir.status, 'demo');
  assert.ok(cir.traits.includes('spiny_leaves'));
  assert.equal(cir.source.id, 'rodiva-guide-demo-2026');
  const bug = list.body.items.find((e: any) => e.id === 'eurygaster-integriceps');
  assert.match(bug.threshold, /2 екз\./);
  assert.equal(bug.threshold_source.id, 'rodiva-guide-demo-2026');
  assert.equal((await st.get('/api/v1/guide/nope-entry')).status, 404);

  const one = await st.get('/api/v1/guide/cirsium-arvense');
  assert.equal(one.body.can_edit, false);
  const body = { ...one.body.entry, version: one.body.entry.version, threshold_source_id: null, source_id: one.body.entry.source.id };
  for (const k of ['id', 'status', 'reviewed_at', 'reviewer_name', 'source', 'threshold_source', 'updated_at']) delete body[k];
  assert.equal((await st.put('/api/v1/guide/cirsium-arvense', body)).status, 403);

  const teacher = await login(env.base, 'teacher@rodiva.local');
  const rate = await teacher.put('/api/v1/guide/cirsium-arvense', { ...body, ipm: `${body.ipm}\n• Обробити 0,6 л/га` });
  assert.equal(rate.status, 422, 'норм витрати в довіднику немає');
  const prod = await teacher.put('/api/v1/guide/cirsium-arvense', { ...body, ipm: `${body.ipm}\n• Гербіцид навчальний «Д-демо» (умовний препарат)` });
  assert.equal(prod.status, 422, 'назв препаратів у довіднику немає');
  // еталонне фото коледжу бачать усі
  const photo = await upload(teacher);
  const upd = await teacher.put('/api/v1/guide/cirsium-arvense', { ...body, features: `${body.features} Навесні розетки сизуваті.`, photo_ids: [photo] });
  assert.equal(upd.status, 200, upd.text);
  assert.equal(upd.body.entry.version, 2);
  assert.equal((await teacher.put('/api/v1/guide/cirsium-arvense', body)).status, 409, 'стара версія → конфлікт');
  assert.equal((await st.get(`/api/v1/photos/${photo}`)).status, 200, 'еталонне фото видно студенту');

  assert.equal((await teacher.post('/api/v1/guide/cirsium-arvense/status', { version: 2, status: 'reviewed' })).status, 403, 'перевіряє агроном');
  const agro = await login(env.base, 'agronomist@rodiva.local');
  const rev = await agro.post('/api/v1/guide/cirsium-arvense/status', { version: 2, status: 'reviewed' });
  assert.equal(rev.status, 200, rev.text);
  assert.equal(rev.body.entry.status, 'reviewed');
  assert.ok(rev.body.entry.reviewer_name);
  // нова зміна — знову на перевірку
  const again = await teacher.put('/api/v1/guide/cirsium-arvense', { ...body, version: 3, photo_ids: [photo] });
  assert.equal(again.body.entry.status, 'demo');

  const created = await teacher.post('/api/v1/guide', { ...body, id: 'sonchus-arvensis', name: 'Осот жовтий польовий', latin: 'Sonchus arvensis L.', aliases: [], photo_ids: [], illustration: { type: 'weed_spiny', main: '#5f8f45', accent: '#e8c93a' } });
  assert.equal(created.status, 201, created.text);
  assert.equal((await teacher.post('/api/v1/guide', { ...body, id: 'sonchus-arvensis', name: 'Дубль', latin: 'X y', photo_ids: [] })).status, 409);
  const audit = await query("SELECT action FROM audit_logs WHERE object_type = 'guide_entry' ORDER BY id");
  assert.deepEqual(audit.map((a) => a.action), ['guide.update', 'guide.review', 'guide.update', 'guide.create']);
});

test('ШІ-сканер: до 3 гіпотез з упевненістю й версією моделі; поріг; чуже фото недоступне; вибір → спостереження «на перевірці»', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  const status = await st.get('/api/v1/ai/status');
  assert.equal(status.body.provider, 'demo');
  assert.equal(status.body.demo, true);
  assert.equal(status.body.threshold, 0.6);
  const photo = await upload(st, env.s.fieldIds.f3);
  const r = await st.post('/api/v1/ai/detections', { photo_id: photo, task: 'weed', field_id: env.s.fieldIds.f3, features: thistle });
  assert.equal(r.status, 201, r.text);
  const d = r.body.detection;
  assert.ok(d.hypotheses.length >= 1 && d.hypotheses.length <= 3);
  assert.equal(d.hypotheses[0].guide_id, 'cirsium-arvense');
  assert.ok(d.hypotheses.every((h: any) => h.kind === 'weed'), 'лише обраний напрям');
  assert.equal(d.recognized, true);
  assert.equal(d.model.version, '0.1.0-demo');
  assert.equal(d.status, 'hint');

  // розмите темне фото → нижче порогу, «не вдалося розпізнати»
  const blurry = await st.post('/api/v1/ai/detections', { photo_id: photo, task: 'unknown', features: { ...thistle, brightness: 30, sharpness: 10 } });
  assert.equal(blurry.body.detection.recognized, false);
  // без ознак кадру демо-модель гіпотез не дає
  const none = await st.post('/api/v1/ai/detections', { photo_id: photo, task: 'pest' });
  assert.deepEqual(none.body.detection.hypotheses, []);

  const st2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await st2.post('/api/v1/ai/detections', { photo_id: photo, task: 'weed' })).status, 404, 'чуже фото');
  assert.equal((await st2.get(`/api/v1/ai/detections/${d.id}`)).status, 404, 'чуже розпізнавання');

  const bad = await st.post(`/api/v1/ai/detections/${d.id}/observation`, { choice: 'no-such-entry', field_id: env.s.fieldIds.f3, observed_at: new Date().toISOString() });
  assert.equal(bad.status, 422);
  const obs = await st.post(`/api/v1/ai/detections/${d.id}/observation`, { choice: 'cirsium-arvense', field_id: env.s.fieldIds.f3, note: 'Куртина біля дороги', severity: 2, observed_at: new Date().toISOString() });
  assert.equal(obs.status, 201, obs.text);
  const o = obs.body.observation;
  assert.equal(o.status, 'needs_review');
  assert.equal(o.guide_id, 'cirsium-arvense');
  assert.equal(o.category, 'weed');
  assert.deepEqual(o.photo_ids, [photo]);
  assert.match(o.description, /ШІ-підказка/);
  assert.match(o.description, /0\.1\.0-demo/);
  assert.equal((await st.post(`/api/v1/ai/detections/${d.id}/observation`, { choice: 'unsure', field_id: env.s.fieldIds.f3, observed_at: new Date().toISOString() })).status, 409);
  const hist = await st.get('/api/v1/ai/detections');
  assert.ok(hist.body.items.find((x: any) => x.id === d.id).observation_id);

  // агроном бачить ШІ-блок запису й виправляє визначення → статус «виправлено», метрики якості
  const agro = await login(env.base, 'agronomist@rodiva.local');
  const queue = await agro.get('/api/v1/observations/review-queue');
  const item = queue.body.items.find((x: any) => x.id === o.id);
  assert.equal(item.has_ai, true);
  assert.equal(item.guide_name, 'Осот рожевий');
  const dets = await agro.get(`/api/v1/observations/${o.id}/detections`);
  assert.equal(dets.body.items[0].id, d.id);
  assert.equal((await agro.post(`/api/v1/observations/${o.id}/review`, { status: 'confirmed', guide_id: 'no-such' })).status, 422);
  const rv = await agro.post(`/api/v1/observations/${o.id}/review`, { status: 'confirmed', guide_id: 'sonchus-arvensis', note: 'Жовті кошики й молочний сік — осот жовтий' });
  assert.equal(rv.status, 200, rv.text);
  const det = (await query('SELECT status, verified_class FROM ai_detections WHERE id = $1', [d.id]))[0];
  assert.deepEqual(det, { status: 'corrected', verified_class: 'sonchus-arvensis' });
  const n = await query("SELECT title FROM notifications WHERE user_id = $1 AND type = 'observation_reviewed' ORDER BY created_at DESC LIMIT 1", [env.s.users.student]);
  assert.match(n[0].title, /виправив визначення: «Осот жовтий польовий»/);

  assert.equal((await st.get('/api/v1/ai/quality')).status, 403);
  const q = await agro.get('/api/v1/ai/quality');
  assert.equal(q.status, 200);
  assert.equal(q.body.overall.verified, 2, 'демо-запис + цей');
  assert.equal(q.body.overall.top1, 50);
  assert.equal(q.body.overall.confirmed_share, 50);
});

test('коментарі: агроном просить уточнення (позначка в черзі, сповіщення), відповідь автора знімає позначку; чужим — недоступно', async () => {
  const obsId = X().aiWeedObservationId;
  const st = await login(env.base, 'student@rodiva.local');
  const list = await st.get(`/api/v1/observations/${obsId}/comments`);
  assert.equal(list.status, 200);
  assert.equal(list.body.items[0].kind, 'request_info');
  assert.ok(list.body.info_requested_at);
  assert.equal(list.body.can_request_info, false, 'автор не просить уточнень сам у себе');
  assert.equal((await st.post(`/api/v1/observations/${obsId}/comments`, { body: 'Сам себе', kind: 'request_info' })).status, 403);
  const reply = await st.post(`/api/v1/observations/${obsId}/comments`, { body: 'Додала фото кореня окремим записом; сік не молочний.' });
  assert.equal(reply.status, 201, reply.text);
  assert.equal((await query('SELECT info_requested_at FROM observations WHERE id = $1', [obsId]))[0].info_requested_at, null);
  const toAgro = await query("SELECT title FROM notifications WHERE user_id = $1 AND type = 'observation_reply'", [env.s.users.agronomist]);
  assert.equal(toAgro.length, 1);

  const agro = await login(env.base, 'agronomist@rodiva.local');
  const ask = await agro.post(`/api/v1/observations/${obsId}/comments`, { body: 'Дякую! Ще фото нижніх листків, будь ласка.', kind: 'request_info' });
  assert.equal(ask.status, 201);
  const toStudent = await query("SELECT title FROM notifications WHERE user_id = $1 AND type = 'observation_info_request'", [env.s.users.student]);
  assert.match(toStudent[0].title, /просить уточнити/);
  const queue = await agro.get('/api/v1/observations/review-queue');
  assert.ok(queue.body.items.find((x: any) => x.id === obsId).info_requested_at);

  const st2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await st2.get(`/api/v1/observations/${obsId}/comments`)).status, 404, 'поле №3 студентові 2 недоступне');
  const teacher = await login(env.base, 'teacher@rodiva.local');
  assert.equal((await teacher.post(`/api/v1/observations/${obsId}/comments`, { body: '<script>alert(1)</script>' })).status, 201);
  const raw = await st.get(`/api/v1/observations/${obsId}/comments`);
  assert.equal(raw.body.items.at(-1).body, '<script>alert(1)</script>', 'зберігається як текст, екранування — на виводі');
  assert.equal((await st.post(`/api/v1/observations/${obsId}/comments`, { body: 'x'.repeat(2001) })).status, 422);
});

test('осередок поруч: підтверджений шкідник — сповіщення лише тим, хто ввімкнув категорію, без автора й точних координат', async () => {
  const st2 = await login(env.base, 'student2@rodiva.local');
  const cur = (await st2.get('/api/v1/me/notification-settings')).body;
  const put = await st2.put('/api/v1/me/notification-settings', { version: cur.version, settings: { ...cur.settings, categories: { ...cur.settings.categories, nearby: true } } });
  assert.equal(put.status, 200, put.text);
  const st = await login(env.base, 'student@rodiva.local');
  const created = await st.post('/api/v1/observations', {
    field_id: env.s.fieldIds.f3, category: 'pest', description: 'Клопи на листках, 3 на рамку', guide_id: 'eurygaster-integriceps', observed_at: new Date().toISOString()
  });
  assert.equal(created.status, 201, created.text);
  const agro = await login(env.base, 'agronomist@rodiva.local');
  assert.equal((await agro.post(`/api/v1/observations/${created.body.observation.id}/review`, { status: 'confirmed' })).status, 200);
  const n = await query("SELECT title, body, link, status FROM notifications WHERE user_id = $1 AND type = 'nearby_outbreak' AND title LIKE '%черепашка%'", [env.s.users.student2]);
  assert.equal(n.length, 1);
  assert.match(n[0].title, /Клоп шкідлива черепашка/);
  assert.match(n[0].body, /км від поля №1/);
  assert.doesNotMatch(n[0].body, /Олена|\d+\.\d{4}/, 'без автора й координат');
  assert.equal(n[0].link, '/identifier/eurygaster-integriceps');
  const author = await query("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'nearby_outbreak' AND title LIKE '%черепашка%'", [env.s.users.student]);
  assert.equal(author.length, 0);
});

test('Kindwise: фото без EXIF і геолокації, ключ у заголовку, зіставлення наукових назв; таймаут → «не розпізнано» без падіння', async () => {
  let seen: any = null;
  let delay = 0;
  const fake: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen = { key: req.headers['api-key'], body: JSON.parse(body), url: req.url };
      setTimeout(() => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model_version: 'crop_health:2.1', result: {
            is_plant: { probability: 0.99 },
            disease: { suggestions: [
              { name: 'powdery mildew', scientific_name: 'Blumeria graminis', probability: 0.81, similar_images: [{ url: 'https://example.org/a.jpg', url_small: 'https://example.org/a_s.jpg' }] },
              { name: 'leaf rust', scientific_name: 'Puccinia triticina', probability: 0.1 },
              { name: 'unknown blight', scientific_name: 'Nothing here', probability: 0.05 }
            ] }
          }
        }));
      }, delay);
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api/v1/identification`;
  const saved = { p: config.aiProvider, k: config.aiApiKey, u: config.kindwiseCropUrl, t: config.aiTimeoutMs };
  Object.assign(config, { aiProvider: 'kindwise', aiApiKey: 'test-key', kindwiseCropUrl: url, aiTimeoutMs: 300 });
  try {
    const st = await login(env.base, 'student@rodiva.local');
    const s = await st.get('/api/v1/ai/status');
    assert.match(s.body.external_service, /Kindwise/);
    const photo = await upload(st);
    const r = await st.post('/api/v1/ai/detections', { photo_id: photo, task: 'disease', features: thistle });
    assert.equal(r.status, 201, r.text);
    assert.equal(seen.key, 'test-key');
    assert.match(seen.body.images[0], /^data:image\/png;base64,/);
    assert.equal(seen.body.latitude, undefined, 'геолокація зовнішньому сервісу не передається');
    const h = r.body.detection.hypotheses;
    assert.equal(h[0].guide_id, 'blumeria-graminis');
    assert.equal(h[0].confidence, 0.81);
    assert.deepEqual(h[0].refs, ['https://example.org/a_s.jpg']);
    assert.equal(h[1].guide_id, 'puccinia-triticina');
    assert.equal(h[2].guide_id, null, 'немає в довіднику — визначить агроном');
    assert.equal(r.body.detection.model.version, 'disease:crop_health:2.1');
    assert.equal(r.body.detection.recognized, true);

    delay = 1000;
    const slow = await st.post('/api/v1/ai/detections', { photo_id: photo, task: 'disease' });
    assert.equal(slow.status, 201);
    assert.equal(slow.body.detection.status, 'failed');
    assert.match(slow.body.detection.error, /не відповів вчасно/);
    assert.equal(slow.body.detection.recognized, false);
  } finally {
    Object.assign(config, { aiProvider: saved.p, aiApiKey: saved.k, kindwiseCropUrl: saved.u, aiTimeoutMs: saved.t });
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test('набір для дотренування: лише перевірені фото авторів зі згодою; експорт — адміністратору', async () => {
  const admin = await login(env.base, 'admin@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  assert.equal((await st.get('/api/v1/ai/dataset')).status, 403);
  const before = await admin.req('GET', '/api/v1/ai/dataset');
  assert.equal(before.status, 200);
  assert.equal(before.text.trim(), '', 'згоди ніхто не давав');
  await query('UPDATE ai_detections SET training_consent = true WHERE observation_id = $1', [X().aiMildewObservationId]);
  const after = await admin.req('GET', '/api/v1/ai/dataset');
  const lines = after.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].label, 'blumeria-graminis');
  assert.ok(!('user_id' in lines[0]) && !('field_id' in lines[0]), 'без персональних даних');
});
