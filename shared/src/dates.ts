// Дати без пасток часових поясів: агрокалендар оперує календарними датами (РРРР-ММ-ДД)
// у часовому поясі господарства (за замовчуванням Europe/Kyiv).

export const DEFAULT_TZ = 'Europe/Kyiv';

export function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.UTC(+fromIso.slice(0, 4), +fromIso.slice(5, 7) - 1, +fromIso.slice(8, 10));
  const b = Date.UTC(+toIso.slice(0, 4), +toIso.slice(5, 7) - 1, +toIso.slice(8, 10));
  return Math.round((b - a) / 86400000);
}

/** Календарна дата в заданому поясі для моменту часу. */
export function dateInTz(at: Date, tz = DEFAULT_TZ): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Хвилини від початку доби в заданому поясі. */
export function minutesInTz(at: Date, tz = DEFAULT_TZ): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

/** Зсув поясу (хв) для моменту: місцевий час − UTC. */
export function tzOffsetMinutes(at: Date, tz = DEFAULT_TZ): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - at.getTime()) / 60000);
}

/** Момент часу (UTC) для локальної дати й часу «ГГ:ХХ» у заданому поясі. */
export function zonedTimeToUtc(isoDate: string, hhmm: string, tz = DEFAULT_TZ): Date {
  const [h, m] = hhmm.split(':').map(Number);
  const guess = new Date(Date.UTC(+isoDate.slice(0, 4), +isoDate.slice(5, 7) - 1, +isoDate.slice(8, 10), h, m));
  const off1 = tzOffsetMinutes(guess, tz);
  const candidate = new Date(guess.getTime() - off1 * 60000);
  const off2 = tzOffsetMinutes(candidate, tz);
  return off1 === off2 ? candidate : new Date(guess.getTime() - off2 * 60000);
}

export function formatDateUa(iso: string | null | undefined): string {
  if (!iso) return '—';
  const s = iso.slice(0, 10);
  return `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}`;
}

export function formatDateTimeUa(iso: string | Date | null | undefined, tz = DEFAULT_TZ): string {
  if (!iso) return '—';
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('uk-UA', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
}

/** «10.07–25.07.2027» або «28.12.2026–05.01.2027». */
export function formatRangeUa(from: string, to: string): string {
  if (from === to) return formatDateUa(from);
  if (from.slice(0, 4) === to.slice(0, 4)) return `${from.slice(8, 10)}.${from.slice(5, 7)}–${formatDateUa(to)}`;
  return `${formatDateUa(from)}–${formatDateUa(to)}`;
}

export function todayIso(tz = DEFAULT_TZ): string {
  return dateInTz(new Date(), tz);
}

export function isQuietTime(minutes: number, from: string | null, to: string | null): boolean {
  if (!from || !to || from === to) return false;
  const f = Number(from.slice(0, 2)) * 60 + Number(from.slice(3, 5));
  const t = Number(to.slice(0, 2)) * 60 + Number(to.slice(3, 5));
  return f < t ? minutes >= f && minutes < t : minutes >= f || minutes < t;
}
