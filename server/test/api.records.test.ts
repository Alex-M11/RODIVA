// План і факт, готовність, агрокалендар, спостереження, урожай, звіти, калькулятори, фото (ТЗ §7, §8, §22.2, §31).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, query, rect, setup, type TestEnv } from './helpers.js';
import { uuid } from '../../shared/src/ids.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

async function newCycle(c: Awaited<ReturnType<typeof login>>, crop = 'winter_wheat', year = 2027) {
  const f = await c.post('/api/v1/fields', { name: `Поле ${Math.random().toString(36).slice(2, 6)}`, boundary: rect(30.3, 49.82, 400, 300) });
  assert.equal(f.status, 201, f.text);
  const cy = await c.post(`/api/v1/fields/${f.body.field.id}/cycles`, { season_year: year, crop_id: crop, predecessor_status: 'unknown' });
  assert.equal(cy.status, 201, cy.text);
  return { field: f.body.field, cycle: cy.body };
}

test('сценарій ТЗ: план посіву → готовність → факт → агрокалендар і сповіщення', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const { field, cycle } = await newCycle(s1);
  const plan = await s1.post(`/api/v1/cycles/${cycle.id}/plans`, { planned_date: '2026-09-24', params: { seeding_rate: { value: 220, unit: 'kg_ha' }, target_density: { value: 450, unit: 'plants_m2' }, depth: { value: 4, unit: 'cm' } } });
  assert.equal(plan.status, 201, plan.text);
  const rd = plan.body.plan.readiness;
  assert.equal(rd.items.plan.status, 'complete');
  assert.equal(rd.items.seed.status, 'missing');
  assert.equal(rd.items.soil.status, 'unknown');
  assert.equal(rd.items.weather.status, 'informational');
  // без погоди факт посіву не приймається
  const noWeather = await s1.post('/api/v1/operations', { type: 'sowing', crop_cycle_id: cycle.id, plan_id: plan.body.plan.id, performed_from: '2026-09-25T06:00:00Z', weather: { source: 'none' }, params: { seeding_rate: { value: 225, unit: 'kg_ha' }, depth_points: [{ label: 'Т1', depth: { value: 4, unit: 'cm' } }] } });
  assert.equal(noWeather.status, 422);
  // без вимірювання глибини на контрольних точках — теж ні
  const noDepth = await s1.post('/api/v1/operations', { type: 'sowing', crop_cycle_id: cycle.id, performed_from: '2026-09-25T06:00:00Z', weather: { source: 'manual', temp_c: 12 }, params: { seeding_rate: { value: 225, unit: 'kg_ha' }, depth_points: [] } });
  assert.equal(noDepth.status, 422);
  const fact = await s1.post('/api/v1/operations', {
    id: uuid(), type: 'sowing', crop_cycle_id: cycle.id, plan_id: plan.body.plan.id, performed_from: '2026-09-25T06:00:00Z',
    weather: { source: 'manual', temp_c: 13, wind_ms: 3 },
    params: { seeding_rate: { value: 225, unit: 'kg_ha' }, depth_points: [{ label: 'Т1', depth: { value: 4, unit: 'cm' } }, { label: 'Т2', depth: { value: 50, unit: 'mm' } }] }
  });
  assert.equal(fact.status, 201, fact.text);
  assert.equal(fact.body.fact.params.depth_avg_cm, 4.5);
  // довідник: ≈300 днів від сівби (ВНАУ, 2025) → вікно ±7 днів; приклад ТЗ §31 (288–303 дні) — у демо-сорту «Колосок-Демо»
  assert.equal(fact.body.calendar.harvest.from, '2027-07-15');
  assert.equal(fact.body.calendar.harvest.to, '2027-07-29');
  assert.match(fact.body.calendar.summary, /Посів озимої пшениці на полі .* відбувся 25\.09\.2026\. Орієнтовний період збору — 15\.07–29\.07\.2027 \(прогноз/);
  const cal = await s1.get(`/api/v1/crop-cycles/${cycle.id}/calendar`);
  assert.equal(cal.status, 200);
  const types = cal.body.events.map((e: any) => e.type);
  for (const t of ['sowing', 'emergence_expected', 'emergence_check', 'scouting', 'harvest_approach_14', 'harvest_approach_3', 'harvest_window']) assert.ok(types.includes(t), t);
  const n = await query("SELECT type, status FROM notifications WHERE user_id = $1 AND field_id = $2", [env.s.users.student, field.id]);
  assert.ok(n.some((x) => x.type === 'sowing_recorded'));
  assert.ok(n.some((x) => x.type === 'harvest_approach_14' && x.status === 'scheduled'));
  // план → виконано, цикл → посіяно
  assert.equal((await s1.get(`/api/v1/plans/${plan.body.plan.id}`)).body.plan.status, 'done');
  // повторний посів — конфлікт, виправлення — новим записом
  const again = await s1.post('/api/v1/operations', { type: 'sowing', crop_cycle_id: cycle.id, performed_from: '2026-09-26T06:00:00Z', weather: { source: 'manual', temp_c: 12 }, params: { seeding_rate: { value: 225, unit: 'kg_ha' }, depth_points: [{ label: 'Т1', depth: { value: 4, unit: 'cm' } }] } });
  assert.equal(again.status, 409);
  const corr = await s1.post(`/api/v1/operations/${fact.body.fact.id}/corrections`, { type: 'sowing', crop_cycle_id: cycle.id, performed_from: '2026-09-26T06:00:00Z', weather: { source: 'manual', temp_c: 12 }, params: { seeding_rate: { value: 230, unit: 'kg_ha' }, depth_points: [{ label: 'Т1', depth: { value: 4, unit: 'cm' } }] } });
  assert.equal(corr.status, 201, corr.text);
  assert.equal(corr.body.fact.supersedes_id, fact.body.fact.id);
  assert.equal(corr.body.calendar.harvest.from, '2027-07-16');
  const chain = await s1.get(`/api/v1/operations/${corr.body.fact.id}`);
  assert.equal(chain.body.versions.length, 2);
});

test('факт незмінний на рівні БД (append-only)', async () => {
  const [f] = await query("SELECT id FROM operations WHERE kind = 'fact' LIMIT 1");
  await assert.rejects(query(`UPDATE operations SET params = '{}' WHERE id = $1`, [f.id]), /не можна змінювати/);
  // і примітки, фото, оператор теж (міграція 013) — змінюється лише перевірка
  await assert.rejects(query(`UPDATE operations SET notes = 'дописано заднім числом' WHERE id = $1`, [f.id]), /не можна змінювати/);
  await assert.rejects(query(`UPDATE operations SET operator_name = 'Інший' WHERE id = $1`, [f.id]), /не можна змінювати/);
  await query(`UPDATE operations SET verify_note = 'перевірено', verified_at = now(), updated_at = now() WHERE id = $1`, [f.id]);
  await assert.rejects(query(`DELETE FROM operations WHERE id = $1`, [f.id]), /не можна видалити/);
});

test('факт у майбутньому відхиляється; витрата насіння понад залишок — теж', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const { cycle } = await newCycle(s1);
  const future = await s1.post('/api/v1/operations', { type: 'tillage', crop_cycle_id: cycle.id, performed_from: new Date(Date.now() + 86400000).toISOString(), params: { kind: 'культивація' } });
  assert.equal(future.status, 422);
  const t = await login(env.base, 'teacher@rodiva.local');
  const tcy = await t.post(`/api/v1/fields/${env.s.fieldIds.f1}/cycles`, { season_year: 2028, crop_id: 'winter_wheat', predecessor_status: 'unknown' });
  const tooMuch = await t.post('/api/v1/operations', {
    type: 'sowing', crop_cycle_id: tcy.body.id, performed_from: '2026-09-28T06:00:00Z', seed_lot_id: env.s.lots.wheat, seed_used: { value: 50, unit: 't' },
    weather: { source: 'manual', temp_c: 11 }, params: { seeding_rate: { value: 220, unit: 'kg_ha' }, depth_points: [{ label: 'Т1', depth: { value: 4, unit: 'cm' } }] }
  });
  assert.equal(tooMuch.status, 422);
  assert.match(tooMuch.body.error.message, /залишок/);
});

test('контроль сходів: польова схожість з методикою за фактичною нормою', async () => {
  const a = await login(env.base, 'agronomist@rodiva.local');
  const r = await a.post('/api/v1/operations', {
    type: 'emergence_check', crop_cycle_id: env.s.cycles.wheat3, performed_from: '2026-10-05T08:00:00Z',
    params: { method: 'frame', methodology: 'Рамка 0,25 м², 4 точки по діагоналі', uniformity: 'uneven', points: [{ label: 'Т1', count: 90, area_m2: 0.25 }, { label: 'Т2', count: 100, area_m2: 0.25 }, { label: 'Т3', count: 95, area_m2: 0.25 }, { label: 'Т4', count: 95, area_m2: 0.25 }] }
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.fact.params.plants_m2, 380);
  // 225 кг/га × 100 / 42 г = 535,7 насінин/м² → 70,9 %
  assert.equal(r.body.fact.params.seeds_sown_m2, 535.7);
  assert.equal(r.body.fact.params.field_germination_pct, 70.9);
  assert.match(r.body.fact.params.germination_basis, /методика: Рамка/);
  const ev = await query("SELECT status FROM calendar_events WHERE crop_cycle_id = $1 AND type = 'emergence_check'", [env.s.cycles.wheat3]);
  assert.equal(ev[0].status, 'done');
});

test('обробка ЗЗР: лише з документом і погодою; система не призначає препарат', async () => {
  const a = await login(env.base, 'agronomist@rodiva.local');
  const base = { type: 'protection', crop_cycle_id: env.s.cycles.rapeseed7, performed_from: '2026-10-01T06:00:00Z', params: { product_name: 'Препарат (демо)', target: 'Ріпаковий квіткоїд' } };
  assert.equal((await a.post('/api/v1/operations', { ...base, weather: { source: 'manual', temp_c: 12, wind_ms: 2 } })).status, 422);
  assert.equal((await a.post('/api/v1/operations', { ...base, official_doc_ref: 'Етикетка препарату, ред. 2026' })).status, 422);
});

test('план: конфлікт версій повертає серверну версію', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const { cycle } = await newCycle(s1);
  const p = await s1.post(`/api/v1/cycles/${cycle.id}/plans`, { planned_date: '2026-09-20' });
  const v1 = p.body.plan.version;
  assert.equal((await s1.patch(`/api/v1/plans/${p.body.plan.id}`, { version: v1, planned_date: '2026-09-21' })).status, 200);
  const stale = await s1.patch(`/api/v1/plans/${p.body.plan.id}`, { version: v1, planned_date: '2026-09-22' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.details.server.planned_date, '2026-09-21');
});

test('спостереження: «потребує перевірки», можливі причини — довідка; перевірка агрономом і сповіщення автору', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const o = await s1.post('/api/v1/observations', {
    field_id: env.s.fieldIds.f3, category: 'nutrition', symptom: 'yellowing', description: 'Жовтіють листки в пониженні',
    bbch: 12, distribution: 'patches', context: { heavyRainLast7d: true, lowSpot: true },
    location: { type: 'Point', coordinates: [30.106, 49.8 + 0.0005] }, location_accuracy_m: 8, observed_at: new Date(Date.now() - 60000).toISOString()
  });
  assert.equal(o.status, 201, o.text);
  assert.equal(o.body.observation.status, 'needs_review');
  assert.equal(o.body.observation.possible_causes[0].id, 'waterlogging');
  assert.ok(o.body.observation.possible_causes.every((c: any) => c.needsVerification));
  // студент не може перевіряти
  assert.equal((await s1.post(`/api/v1/observations/${o.body.observation.id}/review`, { status: 'confirmed' })).status, 403);
  const a = await login(env.base, 'agronomist@rodiva.local');
  const q = await a.get('/api/v1/observations/review-queue');
  assert.ok(q.body.items.some((x: any) => x.id === o.body.observation.id));
  assert.equal((await a.post(`/api/v1/observations/${o.body.observation.id}/review`, { status: 'rejected' })).status, 422);
  const rv = await a.post(`/api/v1/observations/${o.body.observation.id}/review`, { status: 'confirmed', note: 'Перезволоження, підтверджую' });
  assert.equal(rv.status, 200);
  const notes = await query("SELECT title FROM notifications WHERE user_id = $1 AND type = 'observation_reviewed'", [env.s.users.student]);
  assert.ok(notes.some((n) => /підтвердив/.test(n.title)));
  // власний запис агроном не підтверджує
  const own = await a.post('/api/v1/observations', { field_id: env.s.fieldIds.f7, category: 'weed', description: 'Падалиця', observed_at: new Date().toISOString() });
  assert.equal((await a.post(`/api/v1/observations/${own.body.observation.id}/review`, { status: 'confirmed' })).status, 403);
});

test('урожай: урожайність рахується, нереалістичні значення відхиляються, календар закривається', async () => {
  const a = await login(env.base, 'agronomist@rodiva.local');
  const bad = await a.post('/api/v1/harvests', { crop_cycle_id: env.s.cycles.rapeseed7, harvested_on: '2026-10-04', quantity: { value: 9000, unit: 't' }, measurement_source: 'estimate' });
  assert.equal(bad.status, 422);
  const before2 = await query("SELECT area_ha FROM fields WHERE id = $1", [env.s.fieldIds.f7]);
  const ok = await a.post('/api/v1/harvests', { crop_cycle_id: env.s.cycles.rapeseed7, harvested_on: '2026-10-04', quantity: { value: 100, unit: 't' }, moisture_pct: 9, measurement_source: 'weighbridge' });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.harvest.yield_t_ha, Math.round((100 / before2[0].area_ha) * 1000) / 1000);
  const ev = await query("SELECT count(*)::int AS n FROM calendar_events WHERE crop_cycle_id = $1 AND status = 'scheduled'", [env.s.cycles.rapeseed7]);
  assert.equal(ev[0].n, 0);
});

test('звіт «план vs факт»: дані й CSV без персональних даних, захист від формул', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  const r = await t.get('/api/v1/reports/plan-vs-fact?season=2026');
  const maize = r.body.items.find((x: any) => x.crop_name === 'Кукурудза');
  assert.ok(maize);
  assert.equal(maize.plan_date, '2026-04-22');
  assert.equal(maize.fact_date, '2026-04-25');
  assert.equal(maize.days_shift, 3);
  assert.equal(maize.rate_diff_pct, 4);
  assert.equal(maize.plants_m2, 7);
  assert.equal(maize.field_germination_pct, 89.7);
  const csv = await t.get('/api/v1/reports/plan-vs-fact?format=csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
  const raw = Buffer.from(await (await fetch(`${env.base}/api/v1/reports/plan-vs-fact?format=csv`, { headers: { Cookie: t.cookie } })).arrayBuffer());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(!/@rodiva\.local|Студентенко|Агрономенко/.test(csv.text));
  // назва поля з формулою екранується
  const a = await login(env.base, 'agronomist@rodiva.local');
  const f = await a.post('/api/v1/fields', { farm_id: env.s.farmId, name: '=HYPERLINK("http://x")', boundary: rect(30.4, 49.83, 300, 300) });
  await a.post(`/api/v1/fields/${f.body.field.id}/cycles`, { season_year: 2026, crop_id: 'maize' });
  const csv2 = await a.get('/api/v1/reports/plan-vs-fact?format=csv&season=2026');
  assert.ok(csv2.text.includes(`"'=HYPERLINK(""http://x"")"`) || csv2.text.includes(`'=HYPERLINK`));
});

test('калькулятор: збереження й відтворення розрахунку', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const r = await s1.post('/api/v1/calculations', { calculator: 'seeding_rate', inputs: { targetPlants: '450', tsw: '42', germination: '92', expectedLoss: '10' }, save: true });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.saved.method_version, 'seeding-rate@1.1');
  const rep = await s1.get(`/api/v1/calculations/${r.body.saved.id}`);
  assert.equal(rep.body.reproducible, true);
  const bad = await s1.post('/api/v1/calculations', { calculator: 'seeding_rate', inputs: { targetPlants: 450, tsw: 42, germination: 150, expectedLoss: 10 } });
  assert.equal(bad.status, 422);
  const s2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await s2.get(`/api/v1/calculations/${r.body.saved.id}`)).status, 404);
});

// мінімальний JPEG 1×1 з EXIF-сегментом (APP1) і коментарем
function jpegWithExif(): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const exifPayload = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from('GPS 49.8N 30.1E SECRET-DEVICE')]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([(exifPayload.length + 2) >> 8, (exifPayload.length + 2) & 0xff]), exifPayload]);
  const com = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x08]), Buffer.from('author')]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0x00, 0xff, 0xd9]);
  return Buffer.concat([soi, app0, app1, com, sof, sos]);
}

test('фото: magic bytes, видалення EXIF/GPS, доступ лише з правами до поля', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const id = uuid();
  const up = await s1.req('POST', `/api/v1/photos?id=${id}&field_id=${env.s.fieldIds.f3}`, undefined, { raw: jpegWithExif(), headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(up.status, 201, up.text);
  assert.ok(up.body.removed.some((x: string) => x.includes('EXIF')));
  const img = await fetch(`${env.base}/api/v1/photos/${id}`, { headers: { Cookie: s1.cookie } });
  assert.equal(img.status, 200);
  const bytes = Buffer.from(await img.arrayBuffer());
  assert.ok(!bytes.includes(Buffer.from('SECRET-DEVICE')));
  assert.ok(!bytes.includes(Buffer.from('author')));
  assert.equal(bytes[0], 0xff);
  const s2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await s2.get(`/api/v1/photos/${id}`)).status, 404);
  // HTML під виглядом JPEG відхиляється
  const fake = await s1.req('POST', '/api/v1/photos', undefined, { raw: Buffer.from('<html><script>alert(1)</script></html>'), headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(fake.status, 422);
  const svg = await s1.req('POST', '/api/v1/photos', undefined, { raw: Buffer.from('<svg/>'), headers: { 'Content-Type': 'image/svg+xml' } });
  assert.equal(svg.status, 422);
  // фото прив'язується до спостереження
  const o = await s1.post('/api/v1/observations', { field_id: env.s.fieldIds.f3, category: 'pest', description: 'Жук на листку', photo_ids: [id], observed_at: new Date().toISOString() });
  assert.equal(o.status, 201, o.text);
  const foreign = await s2.post('/api/v1/observations', { field_id: env.s.fieldIds.f1, category: 'pest', description: 'чуже фото', photo_ids: [id], observed_at: new Date().toISOString() });
  assert.equal(foreign.status, 422);
});

test('експорт агрокалендаря .ics', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const r = await s1.get('/api/v1/me/calendar.ics');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/calendar/);
  assert.match(r.text, /BEGIN:VCALENDAR\r\n/);
  assert.match(r.text, /DTSTART;VALUE=DATE:20270710/);
  assert.match(r.text, /прогноз/);
  for (const line of r.text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `рядок довший за 75 октетів: ${line}`);
});
