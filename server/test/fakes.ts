// Підставні зовнішні сервіси для тестів і демо без інтернету: Open-Meteo (прогноз і архів).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { addDays, dateInTz } from '../../shared/src/dates.js';
import { climateNormal } from '../../shared/src/weather.js';

export interface FakeMeteoState {
  fail: boolean;
  frostOn: string | null;
  frostTemp: number;
  windMs: number;
  rainHours: string[];
  requests: string[];
  /** Зсув температур відносно кліматичної норми, °C */
  warm: number;
}

export function fakeMeteoState(): FakeMeteoState {
  return { fail: false, frostOn: null, frostTemp: -3, windMs: 2.5, rainHours: [], requests: [], warm: 2 };
}

function forecastPayload(s: FakeMeteoState, lat: number, lon: number) {
  const today = dateInTz(new Date());
  const days = Array.from({ length: 14 }, (_, i) => addDays(today, i - 7));
  const daily = { time: days, temperature_2m_max: [] as number[], temperature_2m_min: [] as number[], precipitation_sum: [] as number[], wind_speed_10m_max: [] as number[], weather_code: [] as number[] };
  const hourly = { time: [] as string[], temperature_2m: [] as number[], relative_humidity_2m: [] as number[], precipitation: [] as number[], wind_speed_10m: [] as number[], wind_gusts_10m: [] as number[], weather_code: [] as number[] };
  for (const d of days) {
    const n = climateNormal(d);
    const tmax = n.tmax + s.warm;
    const tmin = s.frostOn === d ? s.frostTemp : n.tmin + s.warm;
    daily.temperature_2m_max.push(tmax);
    daily.temperature_2m_min.push(tmin);
    daily.precipitation_sum.push(0);
    daily.wind_speed_10m_max.push(s.windMs + 2);
    daily.weather_code.push(1);
    for (let h = 0; h < 24; h++) {
      const t = `${d}T${String(h).padStart(2, '0')}:00`;
      const k = (1 - Math.cos(((h - 4) / 24) * 2 * Math.PI)) / 2;
      hourly.time.push(t);
      hourly.temperature_2m.push(Math.round((tmin + (tmax - tmin) * k) * 10) / 10);
      hourly.relative_humidity_2m.push(65);
      const rain = s.rainHours.includes(t) ? 1.2 : 0;
      hourly.precipitation.push(rain);
      hourly.wind_speed_10m.push(s.windMs);
      hourly.wind_gusts_10m.push(s.windMs + 2);
      hourly.weather_code.push(rain ? 61 : 1);
    }
  }
  const nowHour = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).format(new Date()).replace(' ', 'T') + ':00';
  const idx = Math.max(0, hourly.time.indexOf(nowHour));
  return {
    latitude: lat, longitude: lon, timezone: 'Europe/Kyiv',
    current: { time: hourly.time[idx], temperature_2m: hourly.temperature_2m[idx], relative_humidity_2m: 65, precipitation: 0, wind_speed_10m: s.windMs, wind_gusts_10m: s.windMs + 2, weather_code: 1 },
    hourly, daily
  };
}

function archivePayload(s: FakeMeteoState, from: string, to: string) {
  const time: string[] = [];
  const tmax: number[] = [];
  const tmin: number[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const n = climateNormal(d);
    time.push(d);
    tmax.push(n.tmax + s.warm);
    tmin.push(n.tmin + s.warm);
  }
  return { daily: { time, temperature_2m_max: tmax, temperature_2m_min: tmin } };
}

export async function startFakeMeteo(state = fakeMeteoState(), port = 0): Promise<{ server: Server; url: string; state: FakeMeteoState }> {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    state.requests.push(u.pathname + u.search);
    if (state.fail) {
      res.writeHead(503);
      res.end('unavailable');
      return;
    }
    let body: unknown = { error: true };
    if (u.pathname.endsWith('/forecast')) body = forecastPayload(state, Number(u.searchParams.get('latitude')), Number(u.searchParams.get('longitude')));
    else if (u.pathname.endsWith('/archive')) body = archivePayload(state, u.searchParams.get('start_date')!, u.searchParams.get('end_date')!);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const p = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${p}`, state };
}
