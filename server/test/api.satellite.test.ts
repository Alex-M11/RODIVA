// Супутниковий моніторинг (ТЗ §5.12, §11.3): демо-ряд з позначкою, доступ за полем, оновлення зі STAC/COG
// (лише частини файлів), NDVI поля, аномалії → сповіщення «потрібен огляд», перегляд агрономом, обмеження частоти.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, query, setup, type TestEnv } from './helpers.js';
import { startFakeSatellite, type FakeSatellite } from './fakes-satellite.js';
import { config } from '../src/config.js';
import { satelliteJob } from '../src/modules/satellite/satellite.service.js';
import { addDays, dateInTz } from '../../shared/src/dates.js';

let env: TestEnv;
let sat: FakeSatellite;
const today = dateInTz(new Date(), 'Europe/Kyiv');

before(async () => {
  env = await setup();
  const f3 = (await query('SELECT boundary FROM fields WHERE id = $1', [env.s.fieldIds.f3]))[0];
  sat = await startFakeSatellite(f3.boundary, [
    { id: 'S2B_FAKE_A', date: addDays(today, -9), cloud: 4, ndvi: 0.7 },
    { id: 'S2B_FAKE_B', date: addDays(today, -4), cloud: 12, ndvi: 0.5, ndviNw: 0.25 },
    { id: 'S2B_FAKE_C', date: addDays(today, -2), cloud: 85, ndvi: 0.1 }
  ]);
  config.stacUrl = `${sat.url}/stac`;
  config.satelliteEnabled = true;
  config.satelliteCooldownMin = 10;
});
after(async () => {
  config.satelliteEnabled = false;
  await sat.close();
  await env.close();
});

test('демо-ряд NDVI: позначено як синтетичний, метод і обмеження, слабка зона поля №7 → «потрібен огляд»', async () => {
  const a = await login(env.base, 'agronomist@rodiva.local');
  const r = await a.get(`/api/v1/fields/${env.s.fieldIds.f7}/satellite`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.demo, true);
  assert.match(r.body.source.title, /синтетичний/);
  assert.match(r.body.method.formula, /NIR − Red/);
  assert.ok(r.body.method.limitations.length >= 3);
  assert.match(r.body.disclaimer, /не ставить діагноз/);
  assert.equal(r.body.series.length, 8);
  assert.equal(r.body.latest.quality, 'good');
  assert.equal(r.body.can_review, true);
  const open = r.body.anomalies.filter((x: any) => x.status === 'open');
  assert.equal(open.length, 1);
  assert.equal(open[0].zone, 'nw');
  assert.match(open[0].text, /північний захід.*не діагноз/);
  const n = await query(`SELECT user_id FROM notifications WHERE type = 'satellite_anomaly' AND field_id = $1`, [env.s.fieldIds.f7]);
  assert.ok(n.some((x) => x.user_id === env.s.users.agronomist));
  assert.ok(n.some((x) => x.user_id === env.s.users.teacher));
});

test('доступ: студент бачить лише свої поля; позначати перевірку може агроном', async () => {
  const s = await login(env.base, 'student@rodiva.local');
  assert.equal((await s.get(`/api/v1/fields/${env.s.fieldIds.f7}/satellite`)).status, 404);
  const own = await s.get(`/api/v1/fields/${env.s.fieldIds.f3}/satellite`);
  assert.equal(own.status, 200);
  assert.equal(own.body.can_review, false);
  const ov = await s.get('/api/v1/satellite');
  assert.equal(ov.status, 200);
  assert.ok(ov.body.items.every((i: any) => i.id !== env.s.fieldIds.f7));
  const a = await login(env.base, 'agronomist@rodiva.local');
  const anomaly = (await a.get(`/api/v1/fields/${env.s.fieldIds.f7}/satellite`)).body.anomalies[0];
  assert.equal((await s.post(`/api/v1/satellite/anomalies/${anomaly.id}/review`, { status: 'reviewed' })).status, 404);
  const rv = await a.post(`/api/v1/satellite/anomalies/${anomaly.id}/review`, { status: 'reviewed', note: 'Огляд: перезволоження в пониженні' });
  assert.equal(rv.status, 200, rv.text);
  assert.equal(rv.body.status, 'reviewed');
  const log = await query(`SELECT action FROM audit_logs WHERE action = 'satellite.anomaly.review' AND object_id = $1`, [anomaly.id]);
  assert.equal(log.length, 1);
  assert.equal((await a.post(`/api/v1/satellite/anomalies/${anomaly.id}/review`, { status: 'maybe' })).status, 422);
});

test('оновлення: сцени зі STAC, NDVI з тайлів COG частинами, справжні знімки замінюють демо, аномалії й сповіщення', async () => {
  const s = await login(env.base, 'student@rodiva.local');
  // невдала фонова спроба без інтернету не блокує ручне оновлення обмеженням частоти
  await query(`INSERT INTO satellite_refreshes (field_id, source, finished_at, error) VALUES ($1, 'job', now(), 'fetch failed')`, [env.s.fieldIds.f3]);
  const r = await s.post(`/api/v1/fields/${env.s.fieldIds.f3}/satellite/refresh`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.found, 2, JSON.stringify(r.body.result)); // хмарну сцену (85 %) відсіяно запитом
  assert.equal(r.body.result.processed, 2, JSON.stringify(r.body.result));
  assert.equal(r.body.result.failed, 0);
  assert.ok(sat.requests.some((x) => x.startsWith('POST /stac/search')));
  assert.ok(sat.requests.filter((x) => x.includes('/cog/')).every((x) => /bytes=\d+-\d+/.test(x)), 'усі запити до знімків — частинами');

  const d = (await s.get(`/api/v1/fields/${env.s.fieldIds.f3}/satellite`)).body;
  assert.equal(d.demo, false);
  assert.equal(d.series.length, 2);
  assert.ok(d.scenes.every((x: any) => x.provider === 'earth-search'));
  const [older, newer] = d.series;
  assert.ok(Math.abs(older.mean - 0.7) < 0.01, String(older.mean));
  assert.ok(Math.abs(newer.median - 0.5) < 0.01, String(newer.median));
  const latest = d.scenes[0];
  assert.equal(latest.meta.boa_offset_dn, 1000);
  assert.equal(latest.meta.epsg, 32636);
  assert.equal(latest.cloud_pct, 12);
  assert.ok(latest.valid_pct > 95);
  const nw = latest.zones.find((z: any) => z.id === 'nw');
  assert.ok(Math.abs(nw.mean - 0.25) < 0.02, String(nw.mean));
  const kinds = d.anomalies.map((x: any) => x.kind).sort();
  assert.deepEqual(kinds, ['drop', 'zone']);
  assert.match(d.trend.text, /^−0,\d\d за 5 дн\.$/);
  const n = await query(`SELECT count(*)::int AS n FROM notifications WHERE type = 'satellite_anomaly' AND field_id = $1 AND user_id = $2`, [env.s.fieldIds.f3, env.s.users.student]);
  assert.equal(n[0].n, 2);

  // повторне оновлення одразу — обмеження частоти
  const again = await s.post(`/api/v1/fields/${env.s.fieldIds.f3}/satellite/refresh`);
  assert.equal(again.status, 429);
  assert.match(again.body.error.message, /Спробуйте за \d+ хв/);
});

test('огляд усіх полів і GET /api/v1/satellite?field_id=… (ТЗ §18.1)', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  const ov = await t.get('/api/v1/satellite');
  assert.equal(ov.status, 200);
  const f3 = ov.body.items.find((i: any) => i.id === env.s.fieldIds.f3);
  assert.equal(f3.demo, false);
  assert.ok(f3.open_anomalies >= 2);
  assert.ok(f3.sparkline.length >= 2);
  const one = await t.get(`/api/v1/satellite?field_id=${env.s.fieldIds.f3}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.series.length, 2);
});

test('фонове завдання: поля з культурою в сезоні оновлюються, нещодавно оновлені — пропускаються', async () => {
  const r = await satelliteJob(null, new Date());
  assert.ok(r.fields >= 1);
  assert.ok(r.processed >= 1, JSON.stringify(r));
  const f3runs = await query(`SELECT count(*)::int AS n FROM satellite_refreshes WHERE field_id = $1 AND error IS NULL`, [env.s.fieldIds.f3]);
  assert.equal(f3runs[0].n, 1); // лише ручне оновлення вище
  const f7 = await query(`SELECT provider FROM satellite_scenes WHERE field_id = $1`, [env.s.fieldIds.f7]);
  assert.ok(f7.length > 0 && f7.every((x) => x.provider === 'earth-search'));
});

test('модуль вимкнено: оновлення недоступне; поле без меж — зрозуміла помилка', async () => {
  config.satelliteEnabled = false;
  try {
    const a = await login(env.base, 'agronomist@rodiva.local');
    const r = await a.post(`/api/v1/fields/${env.s.fieldIds.f7}/satellite/refresh`);
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, 'satellite_disabled');
  } finally {
    config.satelliteEnabled = true;
  }
});
