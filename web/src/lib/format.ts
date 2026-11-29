// Форматування для інтерфейсу (українська локаль).
export { formatDateUa as fmtDate, formatDateTimeUa as fmtDateTime, formatRangeUa as fmtRange } from '../../../shared/src/dates.js';
export { formatQuantity as fmtQty, formatNumber as fmtNum, unitLabel } from '../../../shared/src/units.js';

export function fmtRelative(iso: string | null | undefined): string {
  if (!iso) return '—';
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  const rtf = new Intl.RelativeTimeFormat('uk', { numeric: 'auto' });
  const abs = Math.abs(diff);
  if (abs < 60) return 'щойно';
  if (abs < 3600) return rtf.format(-Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(-Math.round(diff / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(-Math.round(diff / 86400), 'day');
  return new Intl.DateTimeFormat('uk-UA', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(iso));
}

export function fmtHa(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  return `${Number(v).toLocaleString('uk-UA', { maximumFractionDigits: 2 })} га`;
}

export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

export function localDateTimeInput(d = new Date()): string {
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 16);
}

export function localDateInput(d = new Date()): string {
  return localDateTimeInput(d).slice(0, 10);
}

/** Значення <input type="datetime-local"> → ISO (UTC). */
export function fromLocalInput(v: string): string {
  return new Date(v).toISOString();
}
