// Погода й розрахункові індикатори (ТЗ §11.1, §9.3, §31.1–31.2, §32.1).
// Принципи: фактичні дані, прогноз і розрахункові індикатори — окремо; часовий горизонт прогнозу
// показується; критичні рекомендації не будуються лише на прогнозі; вікно обприскування —
// інформаційна підказка з посиланням на регламент препарату.

export interface HourPoint {
  time: string; // ISO локальний час поясу господарства, 'YYYY-MM-DDTHH:mm'
  temp_c: number | null;
  precip_mm: number | null;
  wind_ms: number | null;
  gust_ms: number | null;
  humidity_pct: number | null;
  code: number | null;
}

export interface DayPoint {
  date: string;
  tmax_c: number | null;
  tmin_c: number | null;
  precip_mm: number | null;
  wind_max_ms: number | null;
  code: number | null;
  kind: 'actual' | 'forecast';
}

export const WEATHER_SOURCE = {
  id: 'open-meteo',
  title: 'Open-Meteo (модельні дані ECMWF/DWD/NOAA)',
  url: 'https://open-meteo.com/',
  note: 'Минулі дні — модельний аналіз (не станційні спостереження), майбутні — прогноз. Точність знижується з горизонтом.'
};

export const SPRAY_SOURCE = {
  id: 'epa-drift',
  title: 'U.S. EPA. National Pesticide Applicator Certification Core Manual — дрейф, вітер, температурна інверсія',
  url: 'https://nepis.epa.gov/Exe/ZyPURL.cgi?Dockey=P1017DIK.TXT',
  note: 'Загальні принципи зменшення дрейфу. Остаточні умови — лише за етикеткою конкретного препарату й локальним регламентом.'
};

/** Опис коду погоди WMO (Open-Meteo weathercode). */
export function weatherCodeText(code: number | null | undefined): string {
  if (code === null || code === undefined) return '—';
  if (code === 0) return 'ясно';
  if (code <= 2) return 'мінлива хмарність';
  if (code === 3) return 'хмарно';
  if (code === 45 || code === 48) return 'туман';
  if (code >= 51 && code <= 57) return 'мряка';
  if (code >= 61 && code <= 67) return 'дощ';
  if (code >= 71 && code <= 77) return 'сніг';
  if (code >= 80 && code <= 82) return 'зливи';
  if (code >= 85 && code <= 86) return 'снігопад';
  if (code >= 95) return 'гроза';
  return 'опади';
}

export interface FrostAlert {
  date: string;
  tmin_c: number;
  critical: boolean;
  text: string;
}

/**
 * Заморозки за прогнозом (ТЗ §31.2 «Прогнозується заморозок −3 °C уночі»). Лише майбутні дні прогнозу.
 * Критичним вважаємо мінімум ≤ −2 °C (може обходити тихі години, якщо користувач дозволив).
 */
export function frostAlerts(daily: DayPoint[], today: string, threshold = 0): FrostAlert[] {
  return daily
    .filter((d) => d.kind === 'forecast' && d.date >= today && d.tmin_c !== null && d.tmin_c <= threshold)
    .map((d) => {
      const t = Math.round((d.tmin_c as number) * 10) / 10;
      const sign = t > 0 ? '+' : t < 0 ? '−' : '';
      return {
        date: d.date,
        tmin_c: t,
        critical: t <= -2,
        text: `Прогнозується заморозок ${sign}${Math.abs(t).toLocaleString('uk-UA')} °C уночі`
      };
    });
}

export interface SprayHour {
  time: string;
  ok: boolean;
  reasons: string[];
}

export interface SprayWindow {
  from: string;
  to: string;
  hours: number;
}

export const SPRAY_LIMITS = {
  windMinMs: 1,
  windMaxMs: 4,
  gustMaxMs: 7,
  tempMaxC: 25,
  tempMinC: 5,
  humidityMinPct: 40,
  rainFreeHoursAfter: 2
};

/** Оцінка годин для обприскування за загальними принципами (вітер, опади, температура, вологість). */
export function sprayHours(hourly: HourPoint[]): SprayHour[] {
  return hourly.map((h, i) => {
    const reasons: string[] = [];
    if (h.wind_ms === null || h.temp_c === null) reasons.push('немає даних');
    else {
      if (h.wind_ms < SPRAY_LIMITS.windMinMs) reasons.push('штиль — ризик температурної інверсії');
      if (h.wind_ms > SPRAY_LIMITS.windMaxMs) reasons.push(`вітер ${h.wind_ms} м/с — ризик дрейфу`);
      if (h.gust_ms !== null && h.gust_ms > SPRAY_LIMITS.gustMaxMs) reasons.push(`пориви ${h.gust_ms} м/с`);
      if (h.temp_c > SPRAY_LIMITS.tempMaxC) reasons.push(`спека ${h.temp_c} °C — випаровування`);
      if (h.temp_c < SPRAY_LIMITS.tempMinC) reasons.push(`холодно ${h.temp_c} °C`);
      if (h.humidity_pct !== null && h.humidity_pct < SPRAY_LIMITS.humidityMinPct) reasons.push(`суха атмосфера ${h.humidity_pct} %`);
      const next = hourly.slice(i, i + 1 + SPRAY_LIMITS.rainFreeHoursAfter);
      if (next.some((n) => (n.precip_mm ?? 0) >= 0.2)) reasons.push('опади зараз або протягом 2 год');
    }
    return { time: h.time, ok: reasons.length === 0, reasons };
  });
}

/** Безперервні придатні вікна тривалістю ≥ minHours. */
export function sprayWindows(hourly: HourPoint[], minHours = 2): SprayWindow[] {
  const hours = sprayHours(hourly);
  const out: SprayWindow[] = [];
  let start = -1;
  for (let i = 0; i <= hours.length; i++) {
    const ok = i < hours.length && hours[i].ok;
    if (ok && start < 0) start = i;
    if (!ok && start >= 0) {
      const len = i - start;
      if (len >= minHours) out.push({ from: hours[start].time, to: hours[i - 1].time, hours: len });
      start = -1;
    }
  }
  return out;
}

/** Кліматична норма (наближено, Київ, 1991–2020) для дат поза прогнозом — навчальні значення. */
export const CLIMATE_NORMALS_KYIV: Array<{ tmax: number; tmin: number }> = [
  { tmax: -1.2, tmin: -6.4 }, { tmax: 0.1, tmin: -6.0 }, { tmax: 5.7, tmin: -1.9 }, { tmax: 14.2, tmin: 4.3 },
  { tmax: 20.7, tmin: 9.8 }, { tmax: 24.2, tmin: 13.6 }, { tmax: 26.3, tmin: 15.6 }, { tmax: 25.6, tmin: 14.6 },
  { tmax: 19.6, tmin: 9.5 }, { tmax: 12.6, tmin: 4.4 }, { tmax: 5.2, tmin: -0.2 }, { tmax: 0.4, tmin: -4.5 }
];

export function climateNormal(date: string): { tmax: number; tmin: number } {
  return CLIMATE_NORMALS_KYIV[Number(date.slice(5, 7)) - 1];
}

/** Накопичений GDD від дати (без зимового спокою для озимих — передається фільтром). */
export function accumulatedGdd(days: Array<{ date: string; tmax: number; tmin: number }>, baseC: number, skip: (d: string) => boolean = () => false): number {
  let sum = 0;
  for (const d of days) if (!skip(d.date)) sum += Math.max(0, (d.tmax + d.tmin) / 2 - baseC);
  return Math.round(sum * 10) / 10;
}
