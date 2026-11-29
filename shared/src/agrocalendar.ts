// Агрокалендар «посів → збір» (ТЗ §31). Після факту посіву формується календар культури:
// сходи, контроль сходів, планові огляди, наближення й вікно збору. Вікно збору — завжди
// діапазон з позначкою «прогноз». Ці самі функції використовують сервер і клієнт (офлайн).
import { addDays, daysBetween, formatDateUa, formatRangeUa } from './dates.js';

export type CalendarEventType =
  | 'sowing'
  | 'emergence_expected'
  | 'emergence_check'
  | 'scouting'
  | 'vegetation_resume'
  | 'harvest_approach_14'
  | 'harvest_approach_3'
  | 'harvest_window';

export type CalendarMethod = 'fact' | 'days' | 'gdd' | 'interval';

export interface CropCalendarParams {
  cropId: string;
  cropName: string;
  /** Назва в родовому відмінку («озимої пшениці») для повідомлень. */
  cropNameGenitive?: string | null;
  isWinter: boolean;
  /** Дні від посіву до появи сходів (мін–макс), з довідника. */
  emergenceDays: [number, number] | null;
  /** Через скільки днів після посіву контроль сходів. */
  emergenceCheckDays: number | null;
  /** Інтервал планових оглядів, днів. */
  scoutingIntervalDays: number | null;
  /** Тривалість від посіву до стиглості (мін–макс), днів — метод 1 (ТЗ §31.1). */
  vegDays: [number, number] | null;
  /** Потреба в GDD від посіву до стиглості (метод 2), °C·доба. */
  gddRequired?: number | null;
  baseTempC?: number | null;
  /** Орієнтовна дата відновлення весняної вегетації (ММ-ДД) для озимих. */
  springResume?: string | null;
  sourceId: string;
  sourceTitle: string;
  /** draft — навчальна чернетка, потребує погодження агрономом (ТЗ §27.2). */
  contentStatus: 'draft' | 'reviewed' | 'published' | 'retired';
  version: number;
}

export interface CalendarEventDraft {
  type: CalendarEventType;
  title: string;
  plannedFrom: string;
  plannedTo: string;
  method: CalendarMethod;
  isForecast: boolean;
  sourceId: string | null;
  note?: string;
}

export interface HarvestWindow {
  from: string;
  to: string;
  method: CalendarMethod;
  note: string;
}

export const MAX_SCOUTING_EVENTS = 40;
export const DEFAULT_SCOUTING_DAYS = 7;

export const EVENT_TYPE_TEXT: Record<CalendarEventType, string> = {
  sowing: 'Посів',
  emergence_expected: 'Очікувані сходи',
  emergence_check: 'Контроль сходів',
  scouting: 'Плановий огляд',
  vegetation_resume: 'Огляд після перезимівлі',
  harvest_approach_14: 'До збору 14 днів',
  harvest_approach_3: 'До збору 3 дні',
  harvest_window: 'Орієнтовне вікно збору'
};

/** Вікно збору за тривалістю вегетації (метод 1). null, якщо в довіднику немає даних — система чесно не рахує. */
export function harvestWindowByDays(sowingDate: string, p: Pick<CropCalendarParams, 'vegDays'>): HarvestWindow | null {
  if (!p.vegDays) return null;
  const [min, max] = p.vegDays;
  if (!(min > 0) || !(max >= min)) return null;
  // джерело дає одне середнє (або вузький діапазон) — вікно щонайменше два тижні навколо нього
  const pad = max - min < 14 ? Math.ceil((14 - (max - min)) / 2) : 0;
  return {
    from: addDays(sowingDate, min - pad),
    to: addDays(sowingDate, max + pad),
    method: 'days',
    note: min === max
      ? `Прогноз за тривалістю вегетації ≈ ${min} днів від посіву (довідник), ±${pad} днів. Буде уточнюватися.`
      : `Прогноз за тривалістю вегетації ${min}–${max} днів від посіву (довідник)${pad ? `, з запасом ±${pad} днів` : ''}. Буде уточнюватися.`
  };
}

/** Чи дата потрапляє в зимовий спокій озимої культури (від 1 грудня до відновлення вегетації). */
export function inDormancy(date: string, p: Pick<CropCalendarParams, 'isWinter' | 'springResume'>): boolean {
  if (!p.isWinter) return false;
  const md = date.slice(5);
  const resume = p.springResume ?? '03-15';
  return md >= '12-01' || md < resume;
}

function nextResumeDate(after: string, springResume: string): string {
  const year = Number(after.slice(0, 4));
  const candidate = `${year}-${springResume}`;
  return candidate > after ? candidate : `${year + 1}-${springResume}`;
}

/**
 * Події календаря після факту посіву. `window` — уточнене вікно (наприклад, за GDD);
 * якщо не передано, рахується за тривалістю вегетації.
 */
export function buildCalendar(
  sowingDate: string,
  fieldLabel: string,
  p: CropCalendarParams,
  window?: HarvestWindow | null
): { events: CalendarEventDraft[]; harvest: HarvestWindow | null } {
  const events: CalendarEventDraft[] = [];
  const harvest = window === undefined ? harvestWindowByDays(sowingDate, p) : window;
  const src = p.sourceId;

  events.push({
    type: 'sowing',
    title: `Посів ${(p.cropNameGenitive ?? p.cropName).toLowerCase()} на полі ${fieldLabel}`,
    plannedFrom: sowingDate,
    plannedTo: sowingDate,
    method: 'fact',
    isForecast: false,
    sourceId: null
  });

  let emergenceEnd = sowingDate;
  if (p.emergenceDays) {
    const [a, b] = p.emergenceDays;
    emergenceEnd = addDays(sowingDate, b);
    events.push({
      type: 'emergence_expected',
      title: `Очікувані сходи на полі ${fieldLabel}`,
      plannedFrom: addDays(sowingDate, a),
      plannedTo: emergenceEnd,
      method: 'days',
      isForecast: true,
      sourceId: src,
      note: 'Прогноз: строк сходів залежить від вологи й температури ґрунту.'
    });
  }

  if (p.emergenceCheckDays) {
    const d = addDays(sowingDate, p.emergenceCheckDays);
    events.push({
      type: 'emergence_check',
      title: `Контроль сходів на полі ${fieldLabel}`,
      plannedFrom: d,
      plannedTo: d,
      method: 'interval',
      isForecast: false,
      sourceId: src,
      note: 'Підрахуйте рослини на облікових точках і зафіксуйте методику.'
    });
    if (d > emergenceEnd) emergenceEnd = d;
  }

  // Планові огляди: від завершення сходів до вікна збору (або 180 днів), без зимового спокою.
  const interval = p.scoutingIntervalDays ?? DEFAULT_SCOUTING_DAYS;
  const scoutingEnd = harvest ? addDays(harvest.from, -1) : addDays(sowingDate, 180);
  let cursor = addDays(emergenceEnd, interval);
  let count = 0;
  let resumeAdded = false;
  while (cursor <= scoutingEnd && count < MAX_SCOUTING_EVENTS) {
    if (inDormancy(cursor, p)) {
      const resume = nextResumeDate(cursor, p.springResume ?? '03-15');
      if (!resumeAdded && resume <= scoutingEnd) {
        events.push({
          type: 'vegetation_resume',
          title: `Огляд після перезимівлі на полі ${fieldLabel}`,
          plannedFrom: resume,
          plannedTo: addDays(resume, 10),
          method: 'days',
          isForecast: true,
          sourceId: src,
          note: 'Орієнтовне відновлення весняної вегетації — уточнюйте за погодою.'
        });
        resumeAdded = true;
      }
      cursor = addDays(resume, interval);
      continue;
    }
    events.push({
      type: 'scouting',
      title: `Плановий огляд поля ${fieldLabel}: шкідники, хвороби, бур’яни`,
      plannedFrom: cursor,
      plannedTo: cursor,
      method: 'interval',
      isForecast: false,
      sourceId: src
    });
    count++;
    cursor = addDays(cursor, interval);
  }

  if (harvest) {
    const d14 = addDays(harvest.from, -14);
    const d3 = addDays(harvest.from, -3);
    if (d14 > sowingDate) {
      events.push({ type: 'harvest_approach_14', title: `До орієнтовного збору на полі ${fieldLabel} — 14 днів`, plannedFrom: d14, plannedTo: d14, method: harvest.method, isForecast: true, sourceId: src });
    }
    if (d3 > sowingDate) {
      events.push({ type: 'harvest_approach_3', title: `До орієнтовного збору на полі ${fieldLabel} — 3 дні`, plannedFrom: d3, plannedTo: d3, method: harvest.method, isForecast: true, sourceId: src });
    }
    events.push({
      type: 'harvest_window',
      title: `Орієнтовне вікно збору на полі ${fieldLabel}`,
      plannedFrom: harvest.from,
      plannedTo: harvest.to,
      method: harvest.method,
      isForecast: true,
      sourceId: src,
      note: `${harvest.note} Остаточне рішення про початок збору приймає агроном (стиглість, вологість зерна, погода).`
    });
  }

  events.sort((a, b) => (a.plannedFrom === b.plannedFrom ? 0 : a.plannedFrom < b.plannedFrom ? -1 : 1));
  return { events, harvest };
}

/** «Посів озимої пшениці на полі №3 відбувся 25.09.2026. Орієнтовний період збору — 10.07–25.07.2027 (прогноз, буде уточнюватися).» */
export function sowingSummary(cropNameGenitive: string, fieldLabel: string, sowingDate: string, harvest: HarvestWindow | null): string {
  const base = `Посів ${cropNameGenitive.toLowerCase()} на полі ${fieldLabel} відбувся ${formatDateUa(sowingDate)}.`;
  if (!harvest) return `${base} Вікно збору не розраховано: у довіднику немає перевірених даних про тривалість вегетації цієї культури/сорту.`;
  return `${base} Орієнтовний період збору — ${formatRangeUa(harvest.from, harvest.to)} (прогноз, буде уточнюватися).`;
}

/** Уточнення вікна збору за сумою ефективних температур (метод 2). */
export function harvestWindowByGdd(args: {
  sowingDate: string;
  today: string;
  /** Фактичні щоденні значення від посіву до сьогодні (включно). */
  observed: Array<{ date: string; tmax: number; tmin: number }>;
  /** Прогноз/кліматична норма на майбутні дні (за датою). */
  expectedDaily: (date: string) => { tmax: number; tmin: number } | null;
  baseTempC: number;
  gddRequired: number;
  isWinter: boolean;
  springResume?: string | null;
  /** Половина ширини вікна, днів (невизначеність прогнозу). */
  spreadDays?: number;
  maxDays?: number;
}): HarvestWindow | null {
  const { sowingDate, today, baseTempC, gddRequired } = args;
  if (!(gddRequired > 0)) return null;
  const spread = args.spreadDays ?? 7;
  const maxDays = args.maxDays ?? 420;
  const dormant = (d: string) => inDormancy(d, { isWinter: args.isWinter, springResume: args.springResume });
  let sum = 0;
  let lastObserved = sowingDate;
  for (const day of args.observed) {
    if (day.date < sowingDate || day.date > today) continue;
    if (!dormant(day.date)) sum += Math.max(0, (day.tmax + day.tmin) / 2 - baseTempC);
    if (day.date > lastObserved) lastObserved = day.date;
  }
  if (sum >= gddRequired) {
    return { from: today, to: addDays(today, spread), method: 'gdd', note: `Накопичено ${Math.round(sum)} з ${gddRequired} °C·діб (GDD) — культура може бути близькою до стиглості.` };
  }
  let date = addDays(lastObserved, 1);
  const limit = addDays(sowingDate, maxDays);
  while (date <= limit) {
    const e = args.expectedDaily(date);
    if (!e) return null;
    if (!dormant(date)) sum += Math.max(0, (e.tmax + e.tmin) / 2 - baseTempC);
    if (sum >= gddRequired) {
      const daysAhead = daysBetween(today, date);
      const s = Math.max(3, Math.min(spread, Math.round(daysAhead / 20) + 3));
      return {
        from: addDays(date, -s),
        to: addDays(date, s),
        method: 'gdd',
        note: `Прогноз за сумою ефективних температур: потреба ${gddRequired} °C·діб, база ${baseTempC} °C; фактична погода до ${formatDateUa(lastObserved)}, далі — кліматична норма.`
      };
    }
    date = addDays(date, 1);
  }
  return null;
}
