// Погода: кеш і застаріла копія, заморозки → критичне сповіщення, вікно обприскування, GDD (ТЗ §11.1, §31).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { getPool, login, query, setup, type TestEnv } from './helpers.js';
import { startFakeMeteo, type FakeMeteoState } from './fakes.js';
import { config } from '../src/config.js';
import { frostJob, gddJob } from '../src/modules/weather/weather.jobs.js';
import { dispatchDue } from '../src/modules/notifications/notify.js';
import { addDays, dateInTz } from '../../shared/src/dates.js';
import { sprayWindows, frostAlerts, type HourPoint } from '../../shared/src/weather.js';

let env: TestEnv;
let meteo: { server: Server; url: string; state: FakeMeteoState };
before(async () => {
  env = await setup();
  meteo = await startFakeMeteo();
  config.openMeteoUrl = `${meteo.url}/v1/forecast`;
  config.openMeteoArchiveUrl = `${meteo.url}/v1/archive`;
});
after(async () => {
  meteo.server.close();
  await env.close();
});

test('погода поля: факт/прогноз окремо, джерело й час, горизонт, загрублені координати; кеш', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const r = await s1.get(`/api/v1/fields/${env.s.fieldIds.f3}/weather`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.horizon_days, 7);
  assert.match(r.body.source.title, /Open-Meteo/);
  assert.equal(r.body.source.stale, false);
  assert.ok(r.body.daily.some((d: any) => d.kind === 'actual') && r.body.daily.some((d: any) => d.kind === 'forecast'));
  assert.ok(r.body.hourly.length > 0 && r.body.hourly.length <= 48);
  // координати округлено до сітки 0,05°
  const req = meteo.state.requests.find((x) => x.includes('/forecast'))!;
  const lat = Number(new URLSearchParams(req.split('?')[1]).get('latitude'));
  assert.equal(Math.round(lat * 20), lat * 20);
  const before = meteo.state.requests.length;
  await s1.get(`/api/v1/fields/${env.s.fieldIds.f3}/weather`);
  assert.equal(meteo.state.requests.length, before, 'повторний запит — з кешу');
  // знімок погодного контексту для готовності
  const snap = await query("SELECT summary FROM weather_snapshots WHERE field_id = $1 AND source = 'open-meteo'", [env.s.fieldIds.f3]);
  assert.equal(snap.length, 1);
  // чуже поле — 404
  const s2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await s2.get(`/api/v1/fields/${env.s.fieldIds.f3}/weather`)).status, 404);
});

test('збій метеосервісу: показується збережена копія з позначкою «застаріло»', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  meteo.state.fail = true;
  const r = await s1.get(`/api/v1/fields/${env.s.fieldIds.f3}/weather?refresh=1`);
  assert.equal(r.status, 200);
  assert.equal(r.body.source.stale, true);
  assert.match(r.body.source.error, /503/);
  // для поля без кешу — чесна помилка 503
  const a = await login(env.base, 'agronomist@rodiva.local');
  await query('DELETE FROM weather_cache');
  const r2 = await a.get(`/api/v1/fields/${env.s.fieldIds.f7}/weather`);
  assert.equal(r2.status, 503);
  meteo.state.fail = false;
});

test('заморозок у прогнозі → критичне сповіщення (обходить тихі години, якщо дозволено), без дублікатів', async () => {
  const tomorrow = addDays(dateInTz(new Date()), 1);
  meteo.state.frostOn = tomorrow;
  meteo.state.frostTemp = -3;
  // узимку тестовий «клімат» сам дає морози: прогріваємо решту днів, щоб лишився тільки заданий
  meteo.state.warm = 30;
  await query('DELETE FROM weather_cache');
  const night = new Date();
  const r = await frostJob(getPool(), night);
  assert.ok(r.alerts >= 1, JSON.stringify(r));
  const n = await query("SELECT title, is_critical, status FROM notifications WHERE user_id = $1 AND type = 'frost'", [env.s.users.student]);
  assert.ok(n.length >= 1);
  assert.match(n[0].title, /Прогнозується заморозок −3 °C уночі/);
  assert.equal(n[0].is_critical, true);
  assert.equal(n[0].status, 'sent'); // критичне: доставлено навіть у тихі години (за замовчуванням дозволено)
  const again = await frostJob(getPool(), night);
  assert.equal(again.alerts, 0);
  const alerts = await query('SELECT count(*)::int AS c FROM weather_alerts WHERE valid_for = $1', [tomorrow]);
  assert.ok(alerts[0].c >= 1);
  meteo.state.frostOn = null;
  meteo.state.warm = 2;
});

test('застарілий прогноз не породжує попереджень', async () => {
  meteo.state.frostOn = addDays(dateInTz(new Date()), 2);
  meteo.state.fail = true;
  await query("UPDATE weather_cache SET expires_at = now() - interval '1 hour'");
  const r = await frostJob(getPool(), new Date());
  assert.equal(r.alerts, 0);
  meteo.state.fail = false;
  meteo.state.frostOn = null;
});

test('погода на момент події для факту операції (з позначкою джерела)', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const t = new Date(Date.now() - 3 * 3600_000).toISOString();
  const r = await s1.get(`/api/v1/fields/${env.s.fieldIds.f3}/weather/at?time=${encodeURIComponent(t)}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(typeof r.body.temp_c, 'number');
  assert.match(r.body.provider_ref, /^open-meteo/);
  const old = await s1.get(`/api/v1/fields/${env.s.fieldIds.f3}/weather/at?time=2025-01-01T10:00:00Z`);
  assert.equal(old.status, 404);
});

test('GDD: щотижневе уточнення вікна збору кукурудзи переносить нагадування', async () => {
  // посів кукурудзи нинішнього сезону на новому полі
  const a = await login(env.base, 'agronomist@rodiva.local');
  // сума GDD задається для гібрида (у довіднику культури її немає — залежить від групи ФАО)
  const hybrid = (await query("SELECT id FROM varieties WHERE crop_id = 'maize' AND gdd_required IS NOT NULL LIMIT 1"))[0];
  const cy = await a.post(`/api/v1/fields/${env.s.fieldIds.f7}/cycles`, { season_year: 2028, crop_id: 'maize', variety_id: hybrid.id, predecessor_status: 'unknown' });
  assert.equal(cy.status, 201, cy.text);
  const sow = addDays(dateInTz(new Date()), -20);
  const f = await a.post('/api/v1/operations', { type: 'sowing', crop_cycle_id: cy.body.id, performed_from: `${sow}T07:00:00Z`, weather: { source: 'manual', temp_c: 15 }, params: { seeding_rate: { value: 7.5, unit: 'seeds_m2' }, depth_points: [{ label: 'Т1', depth: { value: 5, unit: 'cm' } }] } });
  assert.equal(f.status, 201, f.text);
  const byDays = f.body.calendar.harvest;
  // тестова погода йде за кліматичною нормою поточної дати: узимку тепла для кукурудзи (база 10 °C) не набирається,
  // тож на час перевірки робимо останні тижні «теплими» — тест не залежить від пори року
  const warm0 = meteo.state.warm;
  meteo.state.warm = 15;
  const r = await gddJob(getPool(), new Date(), { force: true }).finally(() => {
    meteo.state.warm = warm0;
  });
  assert.ok(r.cycles >= 1);
  assert.equal(r.failed, 0, JSON.stringify(r));
  const c = await query('SELECT harvest_from, harvest_to, harvest_method, gdd_accumulated FROM crop_cycles WHERE id = $1', [cy.body.id]);
  assert.equal(c[0].harvest_method, 'gdd');
  assert.ok(Number(c[0].gdd_accumulated) > 0);
  assert.notEqual(c[0].harvest_from, byDays.from);
  const ev = await query("SELECT planned_from, method FROM calendar_events WHERE crop_cycle_id = $1 AND type = 'harvest_window'", [cy.body.id]);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].method, 'gdd');
  assert.equal(ev[0].planned_from, c[0].harvest_from);
  const notes = await query("SELECT count(*)::int AS n FROM notifications n JOIN calendar_events e ON e.id = n.event_id WHERE e.crop_cycle_id = $1 AND e.type = 'harvest_window' AND n.status = 'scheduled'", [cy.body.id]);
  assert.ok(notes[0].n >= 1);
  await dispatchDue(getPool(), new Date());
});

test('індикатори: вікно обприскування і заморозки (модульно)', () => {
  const hours: HourPoint[] = Array.from({ length: 12 }, (_, i) => ({ time: `2026-10-06T${String(6 + i).padStart(2, '0')}:00`, temp_c: 14, precip_mm: i === 8 ? 1 : 0, wind_ms: i < 2 ? 0.5 : i === 5 ? 6 : 2.5, gust_ms: 4, humidity_pct: 60, code: 1 }));
  const w = sprayWindows(hours);
  assert.deepEqual(w.map((x) => [x.from.slice(11, 13), x.to.slice(11, 13)]), [['08', '10'], ['15', '17']]);
  const fr = frostAlerts([{ date: '2026-10-07', tmin_c: -0.4, tmax_c: 8, precip_mm: 0, wind_max_ms: 3, code: 1, kind: 'forecast' }, { date: '2026-10-04', tmin_c: -5, tmax_c: 8, precip_mm: 0, wind_max_ms: 3, code: 1, kind: 'actual' }], '2026-10-06');
  assert.equal(fr.length, 1);
  assert.equal(fr[0].critical, false);
});
