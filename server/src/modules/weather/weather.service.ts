// Погода (ТЗ §11.1, §18.2): адаптер Open-Meteo з кешем останнього успішного запиту, позначкою часу
// й джерела; при збої — збережена копія з позначкою «застаріло». Координати передаються загрублено.
import { config } from '../../config.js';
import { one, query, type Queryable } from '../../db/pool.js';
import { WEATHER_SOURCE, weatherCodeText, type DayPoint, type HourPoint } from '../../../../shared/src/weather.js';
import { addDays, dateInTz, DEFAULT_TZ } from '../../../../shared/src/dates.js';

export const GRID = 0.05; // ~5 км: модельна погода точніша не буває, а точні координати поля не потрібні
export const FORECAST_TTL_MIN = 60;
export const PAST_DAYS = 7;
export const FORECAST_DAYS = 7;

export function roundCoord(v: number): number {
  return Math.round(Math.round(v / GRID) * GRID * 10000) / 10000;
}

export interface ParsedForecast {
  current: HourPoint | null;
  hourly: HourPoint[];
  daily: DayPoint[];
  timezone: string;
}

export interface WeatherResult<T> {
  data: T;
  fetched_at: string;
  stale: boolean;
  source: string;
  request_url: string;
  error?: string;
}

export class WeatherUnavailable extends Error {}

async function fetchJson(url: string, timeoutMs = 10_000): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'RODIVA/0.3 (educational agronomy app)' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

function num(a: any, i: number): number | null {
  const v = a?.[i];
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
}

export function parseForecast(p: any, today: string): ParsedForecast {
  const h = p.hourly ?? {};
  const hourly: HourPoint[] = (h.time ?? []).map((t: string, i: number) => ({
    time: t,
    temp_c: num(h.temperature_2m, i),
    precip_mm: num(h.precipitation, i),
    wind_ms: num(h.wind_speed_10m, i),
    gust_ms: num(h.wind_gusts_10m, i),
    humidity_pct: num(h.relative_humidity_2m, i),
    code: num(h.weather_code, i)
  }));
  const d = p.daily ?? {};
  const daily: DayPoint[] = (d.time ?? []).map((t: string, i: number) => ({
    date: t,
    tmax_c: num(d.temperature_2m_max, i),
    tmin_c: num(d.temperature_2m_min, i),
    precip_mm: num(d.precipitation_sum, i),
    wind_max_ms: num(d.wind_speed_10m_max, i),
    code: num(d.weather_code, i),
    kind: t < today ? 'actual' : 'forecast'
  }));
  const c = p.current;
  const current: HourPoint | null = c
    ? { time: c.time, temp_c: num([c.temperature_2m], 0), precip_mm: num([c.precipitation], 0), wind_ms: num([c.wind_speed_10m], 0), gust_ms: num([c.wind_gusts_10m], 0), humidity_pct: num([c.relative_humidity_2m], 0), code: num([c.weather_code], 0) }
    : null;
  return { current, hourly, daily, timezone: p.timezone ?? DEFAULT_TZ };
}

function forecastUrl(lat: number, lon: number): string {
  const u = new URL(config.openMeteoUrl);
  u.searchParams.set('latitude', String(lat));
  u.searchParams.set('longitude', String(lon));
  u.searchParams.set('current', 'temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,wind_gusts_10m,weather_code');
  u.searchParams.set('hourly', 'temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,wind_gusts_10m,weather_code');
  u.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max,weather_code');
  u.searchParams.set('wind_speed_unit', 'ms');
  u.searchParams.set('timezone', DEFAULT_TZ);
  u.searchParams.set('past_days', String(PAST_DAYS));
  u.searchParams.set('forecast_days', String(FORECAST_DAYS));
  return u.toString();
}

async function cached(db: Queryable, key: string, kind: 'forecast' | 'archive', lat: number, lon: number, url: string, ttlMin: number, force = false): Promise<WeatherResult<any>> {
  const hit = await one<{ payload: any; fetched_at: Date; expires_at: Date; request_url: string }>('SELECT payload, fetched_at, expires_at, request_url FROM weather_cache WHERE key = $1', [key], db);
  if (hit && !force && new Date(hit.expires_at).getTime() > Date.now()) {
    return { data: hit.payload, fetched_at: new Date(hit.fetched_at).toISOString(), stale: false, source: WEATHER_SOURCE.title, request_url: hit.request_url };
  }
  try {
    const payload = await fetchJson(url);
    await query(
      `INSERT INTO weather_cache (key, kind, lat, lon, source, request_url, payload, fetched_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now() + make_interval(mins => $8))
       ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, request_url = EXCLUDED.request_url, fetched_at = now(), expires_at = EXCLUDED.expires_at`,
      [key, kind, lat, lon, WEATHER_SOURCE.id, url, JSON.stringify(payload), ttlMin],
      db
    );
    return { data: payload, fetched_at: new Date().toISOString(), stale: false, source: WEATHER_SOURCE.title, request_url: url };
  } catch (e) {
    if (hit) return { data: hit.payload, fetched_at: new Date(hit.fetched_at).toISOString(), stale: true, source: WEATHER_SOURCE.title, request_url: hit.request_url, error: (e as Error).message };
    throw new WeatherUnavailable(`Метеосервіс недоступний (${(e as Error).message}) і збереженої копії немає`);
  }
}

export async function getForecast(db: Queryable, latIn: number, lonIn: number, opts: { force?: boolean; tz?: string } = {}): Promise<WeatherResult<ParsedForecast> & { lat: number; lon: number }> {
  const lat = roundCoord(latIn);
  const lon = roundCoord(lonIn);
  const r = await cached(db, `forecast:${lat.toFixed(2)}:${lon.toFixed(2)}`, 'forecast', lat, lon, forecastUrl(lat, lon), FORECAST_TTL_MIN, opts.force);
  const today = dateInTz(new Date(), opts.tz ?? DEFAULT_TZ);
  return { ...r, data: parseForecast(r.data, today), lat, lon };
}

/** Денні фактичні (архівні модельні) дані з дати посіву — для GDD (ТЗ §31.1 метод 2). */
export async function getArchiveDaily(db: Queryable, latIn: number, lonIn: number, from: string, to: string): Promise<Array<{ date: string; tmax: number; tmin: number }>> {
  if (to < from) return [];
  const lat = roundCoord(latIn);
  const lon = roundCoord(lonIn);
  const u = new URL(config.openMeteoArchiveUrl);
  u.searchParams.set('latitude', String(lat));
  u.searchParams.set('longitude', String(lon));
  u.searchParams.set('start_date', from);
  u.searchParams.set('end_date', to);
  u.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min');
  u.searchParams.set('timezone', DEFAULT_TZ);
  const r = await cached(db, `archive:${lat.toFixed(2)}:${lon.toFixed(2)}:${from}:${to}`, 'archive', lat, lon, u.toString(), 24 * 60);
  const d = r.data.daily ?? {};
  const out: Array<{ date: string; tmax: number; tmin: number }> = [];
  (d.time ?? []).forEach((t: string, i: number) => {
    const tmax = d.temperature_2m_max?.[i];
    const tmin = d.temperature_2m_min?.[i];
    if (typeof tmax === 'number' && typeof tmin === 'number') out.push({ date: t, tmax, tmin });
  });
  return out;
}

export function nearestHour(hourly: HourPoint[], at: Date, tz = DEFAULT_TZ): HourPoint | null {
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at).replace(' ', 'T');
  const key = local.slice(0, 13);
  return hourly.find((h) => h.time.slice(0, 13) === key) ?? null;
}

export function summarize(h: HourPoint | null): string {
  if (!h) return 'немає даних';
  const parts = [];
  if (h.temp_c !== null) parts.push(`${h.temp_c} °C`);
  if (h.wind_ms !== null) parts.push(`вітер ${h.wind_ms} м/с`);
  if (h.precip_mm) parts.push(`опади ${h.precip_mm} мм`);
  if (h.humidity_pct !== null) parts.push(`вологість ${h.humidity_pct} %`);
  parts.push(weatherCodeText(h.code));
  return parts.join(', ');
}

/** Знімок погодного контексту поля для перевірки готовності (не частіше ніж раз на 6 год). */
export async function snapshotField(db: Queryable, fieldId: string, f: ParsedForecast, fetchedAt: string): Promise<void> {
  const recent = await one(`SELECT 1 FROM weather_snapshots WHERE field_id = $1 AND source = $2 AND created_at > now() - interval '6 hours'`, [fieldId, WEATHER_SOURCE.id], db);
  if (recent || !f.current) return;
  await query(
    `INSERT INTO weather_snapshots (field_id, observed_at, kind, metrics, summary, source, source_url, fetched_at)
     VALUES ($1, now(), 'actual', $2, $3, $4, $5, $6)`,
    [fieldId, JSON.stringify({ temp_c: f.current.temp_c, precip_mm: f.current.precip_mm, wind_ms: f.current.wind_ms, humidity_pct: f.current.humidity_pct }), `Метеосервіс: ${summarize(f.current)}`, WEATHER_SOURCE.id, WEATHER_SOURCE.url, fetchedAt],
    db
  );
}

export function dayRange(from: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => addDays(from, i));
}
