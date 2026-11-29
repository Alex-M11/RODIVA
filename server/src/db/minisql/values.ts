// MiniSQL: значення, приведення типів і порівняння (поведінка, сумісна з PostgreSQL + node-postgres у RODIVA:
// numeric/bigint → number, date → 'РРРР-ММ-ДД', timestamptz → Date, json/jsonb → об’єкти).
import type { TypeRef } from './ast.js';

export class SqlError extends Error {
  constructor(message: string, public code: string, public constraint?: string, public detail?: string) {
    super(message);
  }
}

export class Interval {
  constructor(public months = 0, public days = 0, public ms = 0) {}
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isBytes(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array;
}

export function isPlainJson(v: unknown): v is Record<string, unknown> | unknown[] {
  return typeof v === 'object' && v !== null && !(v instanceof Date) && !isBytes(v) && !(v instanceof Interval);
}

export function cloneValue<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return new Date(v.getTime()) as T;
  if (isBytes(v)) return v; // bytea не змінюється на місці
  if (v instanceof Interval) return v;
  if (Array.isArray(v)) return v.map(cloneValue) as T;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = cloneValue(x);
  return out as T;
}

// ── час ─────────────────────────────────────────────────────────────────────
export function parseTimestamp(s: string): Date {
  let t = s.trim();
  if (DATE_RE.test(t)) return new Date(`${t}T00:00:00Z`);
  // формат PostgreSQL: '2026-10-06 12:00:00.123+00' → ISO
  t = t.replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, '$1T$2').replace(/([+-]\d{2})$/, '$1:00').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t += 'Z';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) throw new SqlError(`invalid input syntax for type timestamp with time zone: "${s}"`, '22007');
  return d;
}

export function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (typeof v === 'string') return parseTimestamp(v);
  if (typeof v === 'number') return new Date(v);
  throw new SqlError(`cannot convert ${typeof v} to timestamp`, '22007');
}

export function dateString(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(v.trim());
    if (m && !Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`))) return m[1];
  }
  throw new SqlError(`invalid input syntax for type date: "${String(v)}"`, '22007');
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function addInterval(d: Date, iv: Interval, sign = 1): Date {
  const out = new Date(d.getTime());
  if (iv.months) out.setUTCMonth(out.getUTCMonth() + sign * iv.months);
  if (iv.days) out.setUTCDate(out.getUTCDate() + sign * iv.days);
  return new Date(out.getTime() + sign * iv.ms);
}

const UNIT_MS: Record<string, number> = { ms: 1, millisecond: 1, milliseconds: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, min: 60000, mins: 60000, minute: 60000, minutes: 60000, h: 3600000, hour: 3600000, hours: 3600000 };

export function parseInterval(s: string): Interval {
  const iv = new Interval();
  const re = /(-?\d+(?:\.\d+)?)\s*([a-zA-Z]+)/g;
  let m: RegExpExecArray | null;
  let any = false;
  while ((m = re.exec(s))) {
    any = true;
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (u.startsWith('year')) iv.months += 12 * n;
    else if (u.startsWith('mon')) iv.months += n;
    else if (u.startsWith('week')) iv.days += 7 * n;
    else if (u.startsWith('day')) iv.days += n;
    else if (UNIT_MS[u] !== undefined) iv.ms += n * UNIT_MS[u];
    else throw new SqlError(`invalid input syntax for type interval: "${s}"`, '22007');
  }
  const hms = /(-?)(\d+):(\d{2})(?::(\d{2}(?:\.\d+)?))?/.exec(s);
  if (hms) {
    any = true;
    const sign = hms[1] ? -1 : 1;
    iv.ms += sign * ((Number(hms[2]) * 60 + Number(hms[3])) * 60000 + Number(hms[4] ?? 0) * 1000);
  }
  if (!any) throw new SqlError(`invalid input syntax for type interval: "${s}"`, '22007');
  return iv;
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** Текстове подання timestamptz як у PostgreSQL з TimeZone=UTC. */
export function timestampText(d: Date): string {
  const ms = d.getUTCMilliseconds();
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${ms ? `.${pad(ms, 3).replace(/0+$/, '')}` : ''}+00`;
}

export function textOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : v > 0 ? 'Infinity' : v < 0 ? '-Infinity' : 'NaN';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof Date) return timestampText(v);
  if (v instanceof Interval) return `${v.months ? `${v.months} mons ` : ''}${v.days ? `${v.days} days ` : ''}${v.ms ? `${v.ms / 1000} secs` : ''}`.trim() || '00:00:00';
  if (isBytes(v)) return `\\x${Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  return JSON.stringify(v);
}

// ── приведення типів ────────────────────────────────────────────────────────
function toNumber(v: unknown, type: string): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean' && type === 'int') return v ? 1 : 0;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
  throw new SqlError(`invalid input syntax for type ${type === 'int' ? 'integer' : type}: "${String(v)}"`, '22P02');
}

export function castValue(v: unknown, t: TypeRef | string): unknown {
  const type = typeof t === 'string' ? { name: t, array: false } : t;
  if (v === null || v === undefined) return null;
  if (type.array) {
    let arr: unknown[];
    if (Array.isArray(v)) arr = v;
    else if (typeof v === 'string') arr = parseArrayLiteral(v);
    else throw new SqlError(`malformed array literal: "${String(v)}"`, '22P02');
    return arr.map((x) => castValue(x, { name: type.name, array: false }));
  }
  switch (type.name) {
    case 'text':
      return textOf(v);
    case 'uuid': {
      const s = String(v);
      if (!UUID_RE.test(s)) throw new SqlError(`invalid input syntax for type uuid: "${s}"`, '22P02');
      return s.toLowerCase();
    }
    case 'int': {
      const n = toNumber(v, 'int');
      if (!Number.isFinite(n)) throw new SqlError('integer out of range', '22003');
      return Math.round(n);
    }
    case 'numeric': {
      const n = toNumber(v, 'numeric');
      const scale = (type as TypeRef).args?.[1];
      return scale !== undefined ? Number(n.toFixed(scale)) : n;
    }
    case 'float8':
      return toNumber(v, 'double precision');
    case 'bool':
      if (typeof v === 'boolean') return v;
      if (typeof v === 'number') return v !== 0;
      if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (['t', 'true', 'yes', 'y', 'on', '1'].includes(s)) return true;
        if (['f', 'false', 'no', 'n', 'off', '0'].includes(s)) return false;
      }
      throw new SqlError(`invalid input syntax for type boolean: "${String(v)}"`, '22P02');
    case 'date':
      return dateString(v);
    case 'timestamptz':
      return new Date(toDate(v).getTime());
    case 'json':
    case 'jsonb':
      if (typeof v === 'string') {
        try {
          return JSON.parse(v);
        } catch {
          throw new SqlError(`invalid input syntax for type json`, '22P02');
        }
      }
      if (v instanceof Date) return v.toISOString();
      return cloneValue(v);
    case 'bytea':
      if (isBytes(v)) return v;
      throw new SqlError('invalid input for type bytea', '22P02');
    case 'interval':
      if (v instanceof Interval) return v;
      return parseInterval(String(v));
    case 'record':
      return v;
    case 'geometry':
      throw new SqlError('PostGIS недоступний у вбудованій базі', '42704');
    default:
      return v;
  }
}

export function parseArrayLiteral(s: string): unknown[] {
  const t = s.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) throw new SqlError(`malformed array literal: "${s}"`, '22P02');
  const body = t.slice(1, -1);
  if (!body) return [];
  const out: unknown[] = [];
  let cur = '';
  let quoted = false;
  let wasQuoted = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted) {
      if (c === '\\') cur += body[++i];
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') {
      quoted = true;
      wasQuoted = true;
    } else if (c === ',') {
      out.push(!wasQuoted && cur.trim().toUpperCase() === 'NULL' ? null : wasQuoted ? cur : cur.trim());
      cur = '';
      wasQuoted = false;
    } else cur += c;
  }
  out.push(!wasQuoted && cur.trim().toUpperCase() === 'NULL' ? null : wasQuoted ? cur : cur.trim());
  return out;
}

// ── порівняння ──────────────────────────────────────────────────────────────
function looksNumeric(s: string): boolean {
  return s.trim() !== '' && !Number.isNaN(Number(s));
}

export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  if (typeof a === 'object') {
    if (Array.isArray(b)) return false;
    const ka = Object.keys(a as object).filter((k) => (a as any)[k] !== undefined);
    const kb = Object.keys(b as object).filter((k) => (b as any)[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => jsonEqual((a as any)[k], (b as any)[k]));
  }
  return false;
}

/** Порівняння двох не-NULL значень: <0, 0, >0. Типи узгоджуються, як це робив би PostgreSQL з параметрами. */
export function compare(a: unknown, b: unknown): number {
  if (a instanceof Date || b instanceof Date) {
    const x = toDate(a).getTime();
    const y = toDate(b).getTime();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'number' || typeof b === 'number') {
    const x = typeof a === 'number' ? a : typeof a === 'string' && looksNumeric(a) ? Number(a) : typeof a === 'boolean' ? Number(a) : NaN;
    const y = typeof b === 'number' ? b : typeof b === 'string' && looksNumeric(b) ? Number(b) : typeof b === 'boolean' ? Number(b) : NaN;
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') {
    const x = typeof a === 'boolean' ? a : castValue(a, 'bool');
    const y = typeof b === 'boolean' ? b : castValue(b, 'bool');
    return Number(x) - Number(y);
  }
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] === null || b[i] === null) {
        if (a[i] === b[i]) continue;
        return a[i] === null ? 1 : -1;
      }
      const c = compare(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  if (isBytes(a) && isBytes(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  }
  if (isPlainJson(a) || isPlainJson(b)) {
    if (jsonEqual(a, typeof b === 'string' ? safeJson(b) : b)) return 0;
    const x = JSON.stringify(a);
    const y = JSON.stringify(typeof b === 'string' ? safeJson(b) : b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (a instanceof Interval || b instanceof Interval) {
    const ia = a instanceof Interval ? a : parseInterval(String(a));
    const ib = b instanceof Interval ? b : parseInterval(String(b));
    const x = ia.months * 30 * 86400000 + ia.days * 86400000 + ia.ms;
    const y = ib.months * 30 * 86400000 + ib.days * 86400000 + ib.ms;
    return x - y;
  }
  const x = textOf(a) ?? '';
  const y = textOf(b) ?? '';
  return x < y ? -1 : x > y ? 1 : 0;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Ключ для групування/унікальності (NULL не дорівнює NULL — обробляється окремо). */
export function valueKey(v: unknown): string {
  if (v === null || v === undefined) return '\u0000null';
  if (v instanceof Date) return `d:${v.getTime()}`;
  if (typeof v === 'number') return `n:${v}`;
  if (typeof v === 'boolean') return `b:${v}`;
  if (typeof v === 'string') return `s:${v}`;
  if (isBytes(v)) return `x:${textOf(v)}`;
  return `j:${stableJson(v)}`;
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as any)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function likeToRegex(pattern: string, ci: boolean): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\' && i + 1 < pattern.length) re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (c === '%') re += '[\\s\\S]*';
    else if (c === '_') re += '[\\s\\S]';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, ci ? 'i' : '');
}

export function truthy(v: unknown): boolean {
  return v === true;
}
