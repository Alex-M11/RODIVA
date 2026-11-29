// Фонові завдання погоди: попередження про заморозки (ТЗ §31.2) і щотижневе уточнення вікна збору
// за сумою ефективних температур (ТЗ §31.1, метод 2).
import { one, query, type Queryable } from '../../db/pool.js';
import { frostAlerts, climateNormal, accumulatedGdd, WEATHER_SOURCE } from '../../../../shared/src/weather.js';
import { harvestWindowByGdd, inDormancy } from '../../../../shared/src/agrocalendar.js';
import { addDays, dateInTz } from '../../../../shared/src/dates.js';
import { fieldRecipients } from '../access.js';
import { notifyUsers } from '../notifications/notify.js';
import { applyHarvestWindow, cropParams } from '../calendar/calendar.service.js';
import { getArchiveDaily, getForecast, WeatherUnavailable } from './weather.service.js';

interface FieldPoint {
  id: string;
  name: string;
  centroid_lat: number;
  centroid_lon: number;
  timezone: string;
  crop_id: string | null;
}

export async function frostJob(db: Queryable, now = new Date()): Promise<{ fields: number; alerts: number; failed: number }> {
  const fields = await query<FieldPoint>(
    `SELECT DISTINCT ON (f.id) f.id, f.name, f.centroid_lat, f.centroid_lon, fm.timezone, cc.crop_id
       FROM fields f JOIN farms fm ON fm.id = f.farm_id
       JOIN crop_cycles cc ON cc.field_id = f.id AND cc.status IN ('planned', 'sown')
      WHERE f.archived_at IS NULL AND f.centroid_lat IS NOT NULL
      ORDER BY f.id`,
    [],
    db
  );
  let alerts = 0;
  let failed = 0;
  for (const f of fields) {
    let fc;
    try {
      fc = await getForecast(db, f.centroid_lat, f.centroid_lon, { tz: f.timezone });
    } catch (e) {
      if (e instanceof WeatherUnavailable) { failed++; continue; }
      throw e;
    }
    // Попередження лише за свіжим прогнозом: на застарілій копії критичних висновків не робимо (ТЗ §11.1).
    if (fc.stale) continue;
    const today = dateInTz(now, f.timezone);
    for (const a of frostAlerts(fc.data.daily, today)) {
      const ins = await one<{ id: string }>(
        `INSERT INTO weather_alerts (field_id, kind, valid_for, value_c, critical, text, source, forecast_fetched_at)
         VALUES ($1, 'frost', $2, $3, $4, $5, $6, $7) ON CONFLICT (field_id, kind, valid_for) DO NOTHING RETURNING id`,
        [f.id, a.date, a.tmin_c, a.critical, a.text, WEATHER_SOURCE.id, fc.fetched_at],
        db
      );
      if (!ins) continue;
      alerts++;
      await notifyUsers(db, await fieldRecipients(db, f.id), {
        category: 'weather',
        type: 'frost',
        title: `${a.text} — поле ${f.name}`,
        body: `Дата: ${a.date.slice(8, 10)}.${a.date.slice(5, 7)}. Прогноз ${WEATHER_SOURCE.title}; горизонт до ${7} днів. Це прогноз, а не факт — перевірте локальні умови.`,
        fieldId: f.id,
        cropId: f.crop_id,
        link: `/fields/${f.id}?tab=weather`,
        critical: a.critical,
        fireAt: now,
        dedupeKey: `frost:${f.id}:${a.date}`
      });
    }
  }
  return { fields: fields.length, alerts, failed };
}

interface GddCycle {
  id: string;
  field_id: string;
  crop_id: string;
  variety_id: string | null;
  sowing_date: string;
  centroid_lat: number;
  centroid_lon: number;
  timezone: string;
}

/** Уточнення вікна збору одного циклу за фактичною погодою + прогнозом + кліматичною нормою. */
export async function refineCycleByGdd(db: Queryable, c: GddCycle, now = new Date()): Promise<{ changed: boolean; accumulated: number | null; reason?: string }> {
  const params = await cropParams(db, c.crop_id, c.variety_id);
  if (!params.gddRequired || params.baseTempC === null || params.baseTempC === undefined) return { changed: false, accumulated: null, reason: 'немає потреби GDD у довіднику' };
  const today = dateInTz(now, c.timezone);
  const fc = await getForecast(db, c.centroid_lat, c.centroid_lon, { tz: c.timezone });
  const recentFrom = addDays(today, -7);
  const archiveTo = addDays(recentFrom, -1);
  const archive = c.sowing_date <= archiveTo ? await getArchiveDaily(db, c.centroid_lat, c.centroid_lon, c.sowing_date, archiveTo) : [];
  const recent = fc.data.daily.filter((d) => d.kind === 'actual' && d.date >= c.sowing_date && d.tmax_c !== null && d.tmin_c !== null).map((d) => ({ date: d.date, tmax: d.tmax_c as number, tmin: d.tmin_c as number }));
  const observed = [...archive.filter((d) => d.date < recentFrom), ...recent];
  const forecastDays = new Map(fc.data.daily.filter((d) => d.kind === 'forecast' && d.tmax_c !== null && d.tmin_c !== null).map((d) => [d.date, { tmax: d.tmax_c as number, tmin: d.tmin_c as number }]));
  const window = harvestWindowByGdd({
    sowingDate: c.sowing_date,
    today: addDays(today, -1),
    observed,
    expectedDaily: (date) => forecastDays.get(date) ?? climateNormal(date),
    baseTempC: Number(params.baseTempC),
    gddRequired: Number(params.gddRequired),
    isWinter: params.isWinter,
    springResume: params.springResume
  });
  const acc = accumulatedGdd(observed, Number(params.baseTempC), (d) => inDormancy(d, params));
  await query('UPDATE crop_cycles SET gdd_checked_at = now(), gdd_accumulated = $2 WHERE id = $1', [c.id, acc], db);
  if (!window) return { changed: false, accumulated: acc, reason: 'не вдалося оцінити' };
  const changed = await applyHarvestWindow(db, c.id, window, now);
  return { changed, accumulated: acc };
}

export async function gddJob(db: Queryable, now = new Date(), opts: { force?: boolean } = {}): Promise<{ cycles: number; changed: number; failed: number }> {
  const cycles = await query<GddCycle>(
    `SELECT cc.id, cc.field_id, cc.crop_id, cc.variety_id, cc.sowing_date, f.centroid_lat, f.centroid_lon, fm.timezone
       FROM crop_cycles cc JOIN fields f ON f.id = cc.field_id JOIN farms fm ON fm.id = f.farm_id JOIN crops cr ON cr.id = cc.crop_id
      WHERE cc.status = 'sown' AND cc.sowing_date IS NOT NULL AND f.centroid_lat IS NOT NULL
        AND cr.base_temp_c IS NOT NULL
        -- сума GDD — у культури або в сорту/гібрида (для кукурудзи вона залежить від групи ФАО)
        AND (cr.gdd_required IS NOT NULL OR EXISTS (SELECT 1 FROM varieties v WHERE v.id = cc.variety_id AND v.gdd_required IS NOT NULL))
        AND ($1 OR cc.gdd_checked_at IS NULL OR cc.gdd_checked_at < now() - interval '7 days')`,
    [Boolean(opts.force)],
    db
  );
  let changed = 0;
  let failed = 0;
  for (const c of cycles) {
    try {
      if ((await refineCycleByGdd(db, c, now)).changed) changed++;
    } catch (e) {
      if (e instanceof WeatherUnavailable) failed++;
      else throw e;
    }
  }
  return { cycles: cycles.length, changed, failed };
}
