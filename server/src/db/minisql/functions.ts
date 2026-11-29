// MiniSQL: вбудовані функції та агрегати.
import { castValue, cloneValue, compare, dateString, Interval, isBytes, isPlainJson, SqlError, textOf, toDate, valueKey } from './values.js';

export const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max', 'string_agg', 'array_agg', 'json_agg', 'jsonb_agg', 'bool_or', 'bool_and', 'every', 'json_object_agg', 'jsonb_object_agg']);

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** Значення → JSON, як to_json() у PostgreSQL (timestamptz → "…T…+00:00", date → "РРРР-ММ-ДД"). */
export function toJson(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    const ms = v.getUTCMilliseconds();
    return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}T${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}${ms ? `.${pad(ms, 3).replace(/0+$/, '')}` : ''}+00:00`;
  }
  if (v instanceof Interval || isBytes(v)) return textOf(v);
  if (Array.isArray(v)) return v.map(toJson);
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = toJson(x);
    return out;
  }
  if (typeof v === 'number' && !Number.isFinite(v)) return null;
  return v;
}

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  return castValue(v, 'float8') as number;
}

function roundHalfAway(x: number, digits = 0): number {
  const f = 10 ** digits;
  const r = Math.round(Math.abs(x) * f + 1e-9) / f;
  return x < 0 ? -r : r;
}

export function callScalar(name: string, args: unknown[], named: Record<string, unknown> | undefined, now: () => Date, uuid: () => string): unknown {
  switch (name) {
    case 'now':
    case 'transaction_timestamp':
    case 'statement_timestamp':
    case 'clock_timestamp':
      return new Date(now().getTime());
    case 'gen_random_uuid':
    case 'uuid_generate_v4':
      return uuid();
    case 'coalesce':
      for (const a of args) if (a !== null && a !== undefined) return a;
      return null;
    case 'nullif':
      return args[0] !== null && args[1] !== null && compare(args[0], args[1]) === 0 ? null : args[0];
    case 'greatest':
    case 'least': {
      let best: unknown = null;
      for (const a of args) {
        if (a === null) continue;
        if (best === null || (name === 'greatest' ? compare(a, best) > 0 : compare(a, best) < 0)) best = a;
      }
      return best;
    }
    case 'lower':
      return args[0] === null ? null : String(textOf(args[0])).toLowerCase();
    case 'upper':
      return args[0] === null ? null : String(textOf(args[0])).toUpperCase();
    case 'length':
    case 'char_length':
    case 'character_length':
      if (args[0] === null) return null;
      if (isBytes(args[0])) return args[0].length;
      return [...String(textOf(args[0]))].length;
    case 'octet_length':
      return args[0] === null ? null : isBytes(args[0]) ? args[0].length : new TextEncoder().encode(String(textOf(args[0]))).length;
    case 'left': {
      if (args[0] === null || args[1] === null) return null;
      const s = [...String(textOf(args[0]))];
      const n = num(args[1]);
      return (n >= 0 ? s.slice(0, n) : s.slice(0, Math.max(0, s.length + n))).join('');
    }
    case 'right': {
      if (args[0] === null || args[1] === null) return null;
      const s = [...String(textOf(args[0]))];
      const n = num(args[1]);
      return (n >= 0 ? s.slice(Math.max(0, s.length - n)) : s.slice(-n)).join('');
    }
    case 'substr':
    case 'substring': {
      if (args[0] === null) return null;
      const s = [...String(textOf(args[0]))];
      const from = num(args[1] ?? 1) - 1;
      const len = args[2] === undefined || args[2] === null ? undefined : num(args[2]);
      return s.slice(Math.max(0, from), len === undefined ? undefined : Math.max(0, from + len)).join('');
    }
    case 'trim':
    case 'btrim':
      return args[0] === null ? null : String(textOf(args[0])).trim();
    case 'ltrim':
      return args[0] === null ? null : String(textOf(args[0])).replace(/^\s+/, '');
    case 'rtrim':
      return args[0] === null ? null : String(textOf(args[0])).replace(/\s+$/, '');
    case 'replace':
      return args.some((a) => a === null) ? null : String(textOf(args[0])).split(String(textOf(args[1]))).join(String(textOf(args[2])));
    case 'concat':
      return args.map((a) => (a === null ? '' : textOf(a))).join('');
    case 'concat_ws':
      return args.slice(1).filter((a) => a !== null).map(textOf).join(String(textOf(args[0])));
    case 'abs':
      return args[0] === null ? null : Math.abs(num(args[0]));
    case 'round':
      return args[0] === null ? null : roundHalfAway(num(args[0]), args[1] === undefined ? 0 : num(args[1]));
    case 'floor':
      return args[0] === null ? null : Math.floor(num(args[0]));
    case 'ceil':
    case 'ceiling':
      return args[0] === null ? null : Math.ceil(num(args[0]));
    case 'trunc':
      return args[0] === null ? null : Math.trunc(num(args[0]));
    case 'sqrt':
      return args[0] === null ? null : Math.sqrt(num(args[0]));
    case 'power':
    case 'pow':
      return args[0] === null || args[1] === null ? null : num(args[0]) ** num(args[1]);
    case 'random':
      return Math.random();
    case 'jsonb_array_length':
    case 'json_array_length':
      if (args[0] === null) return null;
      if (!Array.isArray(args[0])) throw new SqlError('cannot get array length of a non-array', '22023');
      return args[0].length;
    case 'jsonb_typeof':
    case 'json_typeof': {
      const v = args[0];
      if (v === null || v === undefined) return null;
      if (Array.isArray(v)) return 'array';
      if (typeof v === 'object') return 'object';
      return typeof v === 'string' ? 'string' : typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'null';
    }
    case 'json_build_object':
    case 'jsonb_build_object': {
      const out: Record<string, unknown> = {};
      for (let i = 0; i + 1 < args.length; i += 2) out[String(textOf(args[i]))] = toJson(args[i + 1]);
      return out;
    }
    case 'json_build_array':
    case 'jsonb_build_array':
      return args.map(toJson);
    case 'to_json':
    case 'to_jsonb':
    case 'row_to_json':
      return args[0] === null ? null : toJson(args[0]);
    case 'make_interval': {
      const n = (k: string) => (named?.[k] === null || named?.[k] === undefined ? 0 : num(named[k]));
      return new Interval(n('years') * 12 + n('months'), n('weeks') * 7 + n('days'), n('hours') * 3600000 + n('mins') * 60000 + n('secs') * 1000);
    }
    case 'date_trunc': {
      if (args[1] === null) return null;
      const unit = String(args[0]).toLowerCase();
      const d = toDate(args[1]);
      const y = d.getUTCFullYear();
      const m = d.getUTCMonth();
      const day = d.getUTCDate();
      switch (unit) {
        case 'year':
          return new Date(Date.UTC(y, 0, 1));
        case 'month':
          return new Date(Date.UTC(y, m, 1));
        case 'week': {
          const wd = (d.getUTCDay() + 6) % 7;
          return new Date(Date.UTC(y, m, day - wd));
        }
        case 'day':
          return new Date(Date.UTC(y, m, day));
        case 'hour':
          return new Date(Date.UTC(y, m, day, d.getUTCHours()));
        case 'minute':
          return new Date(Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes()));
        case 'second':
          return new Date(Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
        case 'milliseconds':
          return new Date(d.getTime()); // час у MiniSQL і так з точністю до мілісекунд
        default:
          throw new SqlError(`date_trunc: непідтримувана одиниця ${unit}`, '22023');
      }
    }
    case 'date':
      return args[0] === null ? null : dateString(args[0]);
    case 'pg_try_advisory_lock':
    case 'pg_advisory_unlock':
      return true;
    case 'pg_advisory_lock':
    case 'pg_advisory_xact_lock':
      return null;
    case 'array_length':
    case 'cardinality':
      return Array.isArray(args[0]) ? (args[0].length || null) : null;
    case 'array_append':
      return [...((args[0] as unknown[]) ?? []), args[1]];
    case 'array_prepend':
      return [args[0], ...((args[1] as unknown[]) ?? [])];
    case 'array_remove':
      return args[0] === null ? null : (args[0] as unknown[]).filter((x) => !(x !== null && args[1] !== null && compare(x, args[1]) === 0));
    case 'array_position': {
      if (args[0] === null) return null;
      const i = (args[0] as unknown[]).findIndex((x) => x !== null && args[1] !== null && compare(x, args[1]) === 0);
      return i < 0 ? null : i + 1;
    }
    case 'row':
      return args;
    case 'md5':
      throw new SqlError('md5 не підтримується у вбудованій базі', '42883');
    case 'version':
      return 'PostgreSQL 16 (MiniSQL — вбудований рушій RODIVA)';
    default:
      throw new SqlError(`function ${name}() does not exist`, '42883');
  }
}

export interface AggItem {
  args: unknown[];
  order: unknown[];
}

export function callAggregate(name: string, items: AggItem[], distinct: boolean, orderDesc: boolean[] | null, star: boolean): unknown {
  let list = items;
  if (orderDesc && orderDesc.length) {
    list = [...items].sort((a, b) => {
      for (let i = 0; i < orderDesc.length; i++) {
        const x = a.order[i];
        const y = b.order[i];
        if (x === null && y === null) continue;
        if (x === null) return orderDesc[i] ? -1 : 1;
        if (y === null) return orderDesc[i] ? 1 : -1;
        const c = compare(x, y);
        if (c) return orderDesc[i] ? -c : c;
      }
      return 0;
    });
  }
  if (name === 'count' && star) return list.length;
  let vals = list.map((i) => i.args[0]);
  if (distinct) {
    const seen = new Set<string>();
    vals = vals.filter((v) => {
      const k = valueKey(v);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  const nonNull = vals.filter((v) => v !== null && v !== undefined);
  switch (name) {
    case 'count':
      return nonNull.length;
    case 'sum':
      if (!nonNull.length) return null;
      if (nonNull[0] instanceof Interval) return nonNull.reduce((acc: Interval, v) => new Interval(acc.months + (v as Interval).months, acc.days + (v as Interval).days, acc.ms + (v as Interval).ms), new Interval());
      return roundSum(nonNull.reduce((a: number, v) => a + num(v), 0));
    case 'avg':
      return nonNull.length ? nonNull.reduce((a: number, v) => a + num(v), 0) / nonNull.length : null;
    case 'min':
    case 'max': {
      let best: unknown = null;
      for (const v of nonNull) if (best === null || (name === 'max' ? compare(v, best) > 0 : compare(v, best) < 0)) best = v;
      return cloneValue(best);
    }
    case 'string_agg': {
      const parts = list.filter((i) => i.args[0] !== null && i.args[0] !== undefined);
      if (!parts.length) return null;
      return parts.map((i, k) => (k === 0 ? '' : textOf(i.args[1]) ?? '') + textOf(i.args[0])).join('');
    }
    case 'array_agg':
      return vals.length ? vals.map(cloneValue) : null;
    case 'json_agg':
    case 'jsonb_agg':
      return vals.length ? vals.map(toJson) : null;
    case 'json_object_agg':
    case 'jsonb_object_agg': {
      if (!list.length) return null;
      const out: Record<string, unknown> = {};
      for (const i of list) out[String(textOf(i.args[0]))] = toJson(i.args[1]);
      return out;
    }
    case 'bool_or':
      return nonNull.length ? nonNull.some((v) => v === true) : null;
    case 'bool_and':
    case 'every':
      return nonNull.length ? nonNull.every((v) => v === true) : null;
    default:
      throw new SqlError(`aggregate ${name} does not exist`, '42883');
  }
}

/** Прибирає похибку двійкових дробів у сумах (numeric у PostgreSQL точний). */
function roundSum(x: number): number {
  return Math.round(x * 1e9) / 1e9;
}

export { isPlainJson };
