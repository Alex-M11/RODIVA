// Погода поля: фактичні дані, прогноз і розрахункові індикатори окремо; джерело, час, горизонт (ТЗ §11.1, §5.11).
import { getPool, one, query } from '../../db/pool.js';
import { Router, badRequest, idParam, me, notFound, HttpError, type Ctx } from '../../http/core.js';
import { getFieldFor } from '../access.js';
import { frostAlerts, sprayHours, sprayWindows, SPRAY_LIMITS, SPRAY_SOURCE, WEATHER_SOURCE, weatherCodeText } from '../../../../shared/src/weather.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { FORECAST_DAYS, GRID, getForecast, nearestHour, snapshotField, summarize, WeatherUnavailable } from './weather.service.js';

async function fieldWeather(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const f = await getFieldFor(db, user, id, 'read');
  if (f.centroid_lat === null || f.centroid_lon === null) throw new HttpError(422, 'У поля немає меж — погоду неможливо прив’язати до місця', 'no_location');
  let fc;
  try {
    fc = await getForecast(db, f.centroid_lat, f.centroid_lon, { force: ctx.query.get('refresh') === '1', tz: f.farm_timezone });
  } catch (e) {
    if (e instanceof WeatherUnavailable) throw new HttpError(503, e.message, 'weather_unavailable');
    throw e;
  }
  if (!fc.stale) await snapshotField(db, f.id, fc.data, fc.fetched_at);
  const tz = f.farm_timezone;
  const now = new Date();
  const today = dateInTz(now, tz);
  const nowLocal = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).format(now).replace(' ', 'T');
  const next48 = fc.data.hourly.filter((h) => h.time.slice(0, 13) >= nowLocal.slice(0, 13)).slice(0, 48);
  const cycle = await one(
    `SELECT cc.id, cc.sowing_date, cc.gdd_accumulated, cc.gdd_checked_at, cc.harvest_method, cr.name AS crop_name, cr.name_genitive AS crop_name_genitive, cr.base_temp_c, COALESCE(v.gdd_required, cr.gdd_required) AS gdd_required
       FROM crop_cycles cc JOIN crops cr ON cr.id = cc.crop_id LEFT JOIN varieties v ON v.id = cc.variety_id
      WHERE cc.field_id = $1 AND cc.status = 'sown' ORDER BY cc.created_at DESC LIMIT 1`,
    [f.id]
  );
  const alerts = await query('SELECT valid_for, value_c, critical, text, created_at FROM weather_alerts WHERE field_id = $1 AND valid_for >= $2 ORDER BY valid_for', [f.id, today]);
  return {
    source: { ...WEATHER_SOURCE, fetched_at: fc.fetched_at, stale: fc.stale, error: fc.error ?? null, age_minutes: Math.round((Date.now() - new Date(fc.fetched_at).getTime()) / 60000) },
    location: { lat: fc.lat, lon: fc.lon, precision_note: `Координати центру поля загрублено до ~${Math.round(GRID * 111)} км перед запитом до метеосервісу.` },
    horizon_days: FORECAST_DAYS,
    today,
    current: fc.data.current ? { ...fc.data.current, text: weatherCodeText(fc.data.current.code), summary: summarize(fc.data.current) } : null,
    daily: fc.data.daily.map((d) => ({ ...d, text: weatherCodeText(d.code) })),
    hourly: next48,
    indicators: {
      frost: frostAlerts(fc.data.daily, today),
      frost_notified: alerts,
      spray: {
        windows: sprayWindows(next48),
        hours: sprayHours(next48),
        limits: SPRAY_LIMITS,
        source: SPRAY_SOURCE,
        disclaimer: 'Інформаційна підказка за загальними принципами зменшення дрейфу. Умови застосування визначає етикетка препарату та локальний регламент (ТЗ §9.3).'
      },
      gdd: cycle && cycle.gdd_required ? {
        crop_name: cycle.crop_name, crop_name_genitive: cycle.crop_name_genitive, base_temp_c: cycle.base_temp_c, required: cycle.gdd_required, accumulated: cycle.gdd_accumulated,
        checked_at: cycle.gdd_checked_at, harvest_method: cycle.harvest_method, sowing_date: cycle.sowing_date
      } : null
    }
  };
}

/** Погода на момент польової події — для автозаповнення факту з позначкою джерела (ТЗ §9.3). */
async function weatherAt(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const t = ctx.query.get('time');
  const at = t ? new Date(t) : new Date();
  if (Number.isNaN(at.getTime())) throw badRequest('Неправильний час');
  const db = getPool();
  const f = await getFieldFor(db, user, id, 'read');
  if (f.centroid_lat === null || f.centroid_lon === null) throw new HttpError(422, 'У поля немає меж', 'no_location');
  let fc;
  try {
    fc = await getForecast(db, f.centroid_lat, f.centroid_lon, { tz: f.farm_timezone });
  } catch (e) {
    if (e instanceof WeatherUnavailable) throw new HttpError(503, e.message, 'weather_unavailable');
    throw e;
  }
  const h = nearestHour(fc.data.hourly, at, f.farm_timezone);
  if (!h) throw notFound('Даних метеосервісу для цього часу немає (доступні останні 7 днів) — внесіть погоду вручну');
  return {
    temp_c: h.temp_c, precip_mm: h.precip_mm, wind_ms: h.wind_ms, humidity_pct: h.humidity_pct, conditions: weatherCodeText(h.code),
    observed_at: at.toISOString(), hour: h.time, source: WEATHER_SOURCE.title, provider_ref: `${WEATHER_SOURCE.id} · ${h.time} · отримано ${fc.fetched_at}`,
    stale: fc.stale, note: h.time.slice(0, 10) < dateInTz(new Date(), f.farm_timezone) ? 'модельні дані за минулий час' : 'прогноз/поточні модельні дані'
  };
}

export function registerWeatherRoutes(r: Router): void {
  r.get('/api/v1/fields/:id/weather', fieldWeather, { auth: true });
  r.get('/api/v1/fields/:id/weather/at', weatherAt, { auth: true });
  // ТЗ §18.1: GET /api/v1/weather?field_id=…
  r.get('/api/v1/weather', (ctx) => {
    const fid = ctx.query.get('field_id');
    if (!fid) throw badRequest('Вкажіть field_id');
    ctx.params = { id: fid };
    return fieldWeather(ctx);
  }, { auth: true });
}
