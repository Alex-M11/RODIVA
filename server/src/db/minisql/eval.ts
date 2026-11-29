// MiniSQL: обчислення виразів і SELECT (з’єднання, групування, агрегати, підзапити, CTE, UNION).
import type { Expr, FromItem, OrderItem, Select, SelectCol } from './ast.js';
import { AGGREGATES, callAggregate, callScalar, toJson, type AggItem } from './functions.js';
import { DEFAULT_MARK } from './parser.js';
import {
  addDays, addInterval, castValue, cloneValue, compare, dateString, Interval, isPlainJson, jsonEqual, likeToRegex, SqlError, textOf, toDate, valueKey
} from './values.js';

export type Row = Record<string, unknown>;

export interface Relation {
  cols: string[];
  colSet: Set<string>;
  rows: Row[];
}

export interface Binding {
  alias: string;
  rel: { cols: string[]; colSet: Set<string> };
  row: Row | null;
}

export interface Scope {
  b: Binding[];
  parent: Scope | null;
}

/** Що потрібно від бази під час обчислень. */
export interface DbApi {
  relation(name: string, ctx: Ctx): Relation | null;
  /** Швидкий пошук рядків таблиці за рівністю стовпця (унікальний індекс) — або null, якщо індексу немає. */
  probe(name: string, col: string, value: unknown): Row[] | null;
  tableCols(name: string): string[] | null;
}

export interface Ctx {
  db: DbApi;
  params: unknown[];
  now: () => Date;
  uuid: () => string;
  ctes: Map<string, Relation> | null;
  /** групування: усі рядки групи (для агрегатів) */
  group?: Scope[] | null;
  /** NEW/EXCLUDED тощо для DML */
  extra?: Binding[];
}

export interface SelectResult {
  cols: string[];
  rows: unknown[][];
}

const EMPTY_SCOPE: Scope = { b: [], parent: null };

// ── допоміжне ────────────────────────────────────────────────────────────────
function relOf(cols: string[]): { cols: string[]; colSet: Set<string> } {
  return { cols, colSet: new Set(cols) };
}

export function makeRelation(cols: string[], rows: Row[]): Relation {
  return { cols, colSet: new Set(cols), rows };
}

function lookupColumn(scope: Scope | null, t: string | undefined, c: string, ctx: Ctx): unknown {
  for (let s = scope; s; s = s.parent) {
    for (const b of s.b) {
      if (t !== undefined && b.alias !== t) continue;
      if (b.rel.colSet.has(c)) return b.row ? b.row[c] ?? null : null;
      if (t !== undefined) throw new SqlError(`column ${t}.${c} does not exist`, '42703');
    }
  }
  if (ctx.extra) {
    for (const b of ctx.extra) {
      if (t !== undefined && b.alias !== t) continue;
      if (b.rel.colSet.has(c)) return b.row ? b.row[c] ?? null : null;
    }
  }
  // запис цілком: row_to_json(x)
  if (t === undefined) {
    for (let s = scope; s; s = s.parent) {
      for (const b of s.b) {
        if (b.alias === c) {
          if (!b.row) return null;
          const out: Row = {};
          for (const col of b.rel.cols) out[col] = b.row[col] ?? null;
          return out;
        }
      }
    }
  }
  throw new SqlError(`column ${t ? `${t}.` : ''}${c} does not exist`, '42703');
}

const isDateStr = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

function arith(op: string, a: unknown, b: unknown): unknown {
  if (a === null || b === null || a === undefined || b === undefined) return null;
  if (op === '+') {
    if (a instanceof Date && b instanceof Interval) return addInterval(a, b);
    if (a instanceof Interval && b instanceof Date) return addInterval(b, a);
    if (a instanceof Interval && b instanceof Interval) return new Interval(a.months + b.months, a.days + b.days, a.ms + b.ms);
    if (isDateStr(a) && typeof b === 'number') return addDays(a, b);
    if (isDateStr(a) && b instanceof Interval) return addInterval(toDate(a), b);
    if (typeof a === 'string' && b instanceof Interval) return addInterval(toDate(a), b);
  }
  if (op === '-') {
    if (a instanceof Date && b instanceof Interval) return addInterval(a, b, -1);
    if (a instanceof Date && (b instanceof Date || (typeof b === 'string' && !Number.isFinite(Number(b))))) return new Interval(0, 0, a.getTime() - toDate(b).getTime());
    if (isDateStr(a) && isDateStr(b)) return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
    if (isDateStr(a) && typeof b === 'number') return addDays(a, -b);
    if (typeof a === 'string' && b instanceof Interval) return addInterval(toDate(a), b, -1);
    if (isPlainJson(a) && typeof b === 'string') {
      if (Array.isArray(a)) return a.filter((x) => x !== b);
      const out = { ...(a as Row) };
      delete out[b];
      return out;
    }
  }
  const x = typeof a === 'number' ? a : (castValue(a, 'float8') as number);
  const y = typeof b === 'number' ? b : (castValue(b, 'float8') as number);
  switch (op) {
    case '+':
      return x + y;
    case '-':
      return x - y;
    case '*':
      return x * y;
    case '/':
      if (y === 0) throw new SqlError('division by zero', '22012');
      return Number.isInteger(x) && Number.isInteger(y) && typeof a === 'number' && typeof b === 'number' ? Math.trunc(x / y) : x / y;
    case '%':
      if (y === 0) throw new SqlError('division by zero', '22012');
      return x % y;
  }
  throw new SqlError(`operator ${op} not supported`, '42883');
}

function jsonGet(a: unknown, k: unknown): unknown {
  if (a === null || a === undefined || k === null) return null;
  const obj = typeof a === 'string' ? safeParse(a) : a;
  if (Array.isArray(obj)) {
    const i = typeof k === 'number' ? k : Number(k);
    if (!Number.isInteger(i)) return null;
    const v = obj[i < 0 ? obj.length + i : i];
    return v === undefined ? null : v;
  }
  if (obj && typeof obj === 'object') {
    const v = (obj as Row)[String(k)];
    return v === undefined ? null : v;
  }
  return null;
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function jsonText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function contains(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) {
    const bs = Array.isArray(b) ? b : [b];
    return bs.every((x) => a.some((y) => (isPlainJson(x) ? contains(y, x) : x !== null && y !== null && compare(y, x) === 0)));
  }
  if (a && typeof a === 'object' && b && typeof b === 'object' && !Array.isArray(b)) {
    return Object.entries(b as Row).every(([k, v]) => k in (a as Row) && (isPlainJson(v) ? contains((a as Row)[k], v) : jsonEqual((a as Row)[k], v)));
  }
  return jsonEqual(a, b);
}

function concatOp(a: unknown, b: unknown): unknown {
  if (a === null || b === null || a === undefined || b === undefined) return null;
  if (Array.isArray(a) || Array.isArray(b)) return [...(Array.isArray(a) ? a : [a]), ...(Array.isArray(b) ? b : [b])];
  if (isPlainJson(a) && isPlainJson(b)) return { ...(a as Row), ...(b as Row) };
  return `${textOf(a)}${textOf(b)}`;
}

const regexCache = new Map<string, RegExp>();
function regex(p: string, flags: string): RegExp {
  const key = `${flags}/${p}`;
  let r = regexCache.get(key);
  if (!r) {
    r = new RegExp(p, flags);
    regexCache.set(key, r);
  }
  return r;
}

// ── вирази ───────────────────────────────────────────────────────────────────
export function evalExpr(e: Expr, scope: Scope | null, ctx: Ctx): unknown {
  switch (e.k) {
    case 'lit':
      return e.v === DEFAULT_MARK ? DEFAULT_MARK : e.v;
    case 'param': {
      if (e.i < 1 || e.i > ctx.params.length) throw new SqlError(`there is no parameter $${e.i}`, '42P02');
      const v = ctx.params[e.i - 1];
      return v === undefined ? null : v;
    }
    case 'col':
      return lookupColumn(scope, e.t, e.c, ctx);
    case 'star': {
      // t.* як значення-запис (наприклад, count(s.*) не рахує NULL-рядки LEFT JOIN)
      if (e.t === undefined) throw new SqlError('* тут не допускається', '42601');
      for (let s = scope; s; s = s.parent) {
        for (const b of s.b) {
          if (b.alias !== e.t) continue;
          if (!b.row) return null;
          const out: Row = {};
          for (const c of b.rel.cols) out[c] = b.row[c] ?? null;
          return out;
        }
      }
      throw new SqlError(`missing FROM-clause entry for table "${e.t}"`, '42P01');
    }
    case 'bin': {
      if (e.op === 'and') {
        const l = evalExpr(e.l, scope, ctx);
        if (l === false) return false;
        const r = evalExpr(e.r, scope, ctx);
        if (r === false) return false;
        return l === null || r === null ? null : true;
      }
      if (e.op === 'or') {
        const l = evalExpr(e.l, scope, ctx);
        if (l === true) return true;
        const r = evalExpr(e.r, scope, ctx);
        if (r === true) return true;
        return l === null || r === null ? null : false;
      }
      const l = evalExpr(e.l, scope, ctx);
      const r = evalExpr(e.r, scope, ctx);
      switch (e.op) {
        case '=':
        case '<>':
        case '<':
        case '>':
        case '<=':
        case '>=': {
          if (l === null || r === null) return null;
          const c = compare(l, r);
          return e.op === '=' ? c === 0 : e.op === '<>' ? c !== 0 : e.op === '<' ? c < 0 : e.op === '>' ? c > 0 : e.op === '<=' ? c <= 0 : c >= 0;
        }
        case '+':
        case '-':
        case '*':
        case '/':
        case '%':
          return arith(e.op, l, r);
        case '||':
          return concatOp(l, r);
        case '->':
          return jsonGet(l, r);
        case '->>':
          return jsonText(jsonGet(l, r));
        case '#>':
        case '#>>': {
          let v: unknown = l;
          for (const k of (Array.isArray(r) ? r : castValue(r, { name: 'text', array: true })) as unknown[]) v = jsonGet(v, k);
          return e.op === '#>' ? v : jsonText(v);
        }
        case '@>':
          return l === null || r === null ? null : contains(typeof l === 'string' ? safeParse(l) : l, typeof r === 'string' ? safeParse(r) : r);
        case '<@':
          return l === null || r === null ? null : contains(typeof r === 'string' ? safeParse(r) : r, typeof l === 'string' ? safeParse(l) : l);
        case '?':
          return l === null || r === null ? null : Array.isArray(l) ? l.includes(r) : typeof l === 'object' && String(r) in (l as Row);
        case '~':
        case '~*':
        case '!~':
        case '!~*': {
          if (l === null || r === null) return null;
          const m = regex(String(r), e.op.includes('*') ? 'i' : '').test(String(textOf(l)));
          return e.op.startsWith('!') ? !m : m;
        }
        case '&&':
          return l === null || r === null ? null : (l as unknown[]).some((x) => (r as unknown[]).some((y) => compare(x, y) === 0));
      }
      throw new SqlError(`operator ${e.op} not supported`, '42883');
    }
    case 'un': {
      const v = evalExpr(e.e, scope, ctx);
      if (e.op === 'not') return v === null ? null : !v;
      if (e.op === '-') {
        if (v === null) return null;
        if (v instanceof Interval) return new Interval(-v.months, -v.days, -v.ms);
        return -(typeof v === 'number' ? v : (castValue(v, 'float8') as number));
      }
      throw new SqlError(`unary ${e.op} not supported`, '42883');
    }
    case 'isnull': {
      const v = evalExpr(e.e, scope, ctx);
      const isNull = v === null || v === undefined;
      return e.not ? !isNull : isNull;
    }
    case 'isbool': {
      const v = evalExpr(e.e, scope, ctx);
      const r = v === e.v;
      return e.not ? !r : r;
    }
    case 'distinct': {
      const l = evalExpr(e.l, scope, ctx);
      const r = evalExpr(e.r, scope, ctx);
      const same = l === null || r === null ? l === r : compare(l, r) === 0;
      return e.not ? same : !same;
    }
    case 'between': {
      const v = evalExpr(e.e, scope, ctx);
      const lo = evalExpr(e.lo, scope, ctx);
      const hi = evalExpr(e.hi, scope, ctx);
      if (v === null || lo === null || hi === null) return null;
      const r = compare(v, lo) >= 0 && compare(v, hi) <= 0;
      return e.not ? !r : r;
    }
    case 'in': {
      const v = evalExpr(e.e, scope, ctx);
      if (v === null) return null;
      const items = e.sub ? runSelect(e.sub, scope, ctx).rows.map((r) => r[0]) : e.list!.map((x) => evalExpr(x, scope, ctx));
      let sawNull = false;
      for (const it of items) {
        if (it === null) {
          sawNull = true;
          continue;
        }
        if (compare(v, it) === 0) return !e.not;
      }
      return sawNull ? null : e.not;
    }
    case 'like': {
      const v = evalExpr(e.e, scope, ctx);
      const p = evalExpr(e.p, scope, ctx);
      if (v === null || p === null) return null;
      const r = likeToRegex(String(textOf(p)), e.ci).test(String(textOf(v)));
      return e.not ? !r : r;
    }
    case 'case': {
      if (e.base) {
        const b = evalExpr(e.base, scope, ctx);
        for (const w of e.whens) {
          const x = evalExpr(w.w, scope, ctx);
          if (b !== null && x !== null && compare(b, x) === 0) return evalExpr(w.t, scope, ctx);
        }
      } else {
        for (const w of e.whens) if (evalExpr(w.w, scope, ctx) === true) return evalExpr(w.t, scope, ctx);
      }
      return e.els ? evalExpr(e.els, scope, ctx) : null;
    }
    case 'cast':
      return castValue(evalExpr(e.e, scope, ctx), e.t);
    case 'typed':
      return castValue(e.v, e.t);
    case 'func':
      return evalFunc(e, scope, ctx);
    case 'exists':
      return runSelect(e.q, scope, ctx, 1).rows.length > 0;
    case 'subq': {
      const r = runSelect(e.q, scope, ctx, 2);
      if (r.rows.length > 1) throw new SqlError('more than one row returned by a subquery used as an expression', '21000');
      return r.rows.length ? r.rows[0][0] : null;
    }
    case 'quant': {
      const l = evalExpr(e.l, scope, ctx);
      let items: unknown[];
      if (e.q) items = runSelect(e.q, scope, ctx).rows.map((r) => r[0]);
      else {
        const arr = evalExpr(e.r!, scope, ctx);
        if (arr === null) return null;
        items = Array.isArray(arr) ? arr : (castValue(arr, { name: 'text', array: true }) as unknown[]);
      }
      if (l === null) return items.length ? null : e.all;
      let sawNull = false;
      for (const it of items) {
        if (it === null) {
          sawNull = true;
          continue;
        }
        const c = compare(l, it);
        const ok = e.op === '=' ? c === 0 : e.op === '<>' ? c !== 0 : e.op === '<' ? c < 0 : e.op === '>' ? c > 0 : e.op === '<=' ? c <= 0 : c >= 0;
        if (e.all && !ok) return false;
        if (!e.all && ok) return true;
      }
      if (sawNull) return null;
      return e.all;
    }
    case 'array':
      return e.items.map((x) => evalExpr(x, scope, ctx));
    case 'arrsub':
      return runSelect(e.q, scope, ctx).rows.map((r) => r[0]);
    case 'idx': {
      const a = evalExpr(e.e, scope, ctx);
      const i = evalExpr(e.i, scope, ctx);
      if (a === null || i === null) return null;
      if (Array.isArray(a)) return a[Number(i) - 1] ?? null;
      return jsonGet(a, i);
    }
  }
}

function evalFunc(e: Extract<Expr, { k: 'func' }>, scope: Scope | null, ctx: Ctx): unknown {
  if (AGGREGATES.has(e.name)) {
    if (!ctx.group) throw new SqlError(`aggregate function ${e.name} called outside of a grouped query`, '42803');
    const items: AggItem[] = [];
    for (const s of ctx.group) {
      const inner: Ctx = { ...ctx, group: null };
      if (e.filter && evalExpr(e.filter, s, inner) !== true) continue;
      const args = e.star ? [] : e.args.map((a) => evalExpr(a, s, inner));
      const order = e.order ? e.order.map((o) => evalExpr(o.e, s, inner)) : [];
      items.push({ args, order });
    }
    return callAggregate(e.name, items, Boolean(e.distinct), e.order ? e.order.map((o) => o.desc) : null, Boolean(e.star));
  }
  if (e.name === 'coalesce') {
    for (const a of e.args) {
      const v = evalExpr(a, scope, ctx);
      if (v !== null && v !== undefined) return v;
    }
    return null;
  }
  const args = e.args.map((a) => evalExpr(a, scope, ctx));
  let named: Record<string, unknown> | undefined;
  if (e.named) {
    named = {};
    for (const [k, v] of Object.entries(e.named)) named[k] = evalExpr(v, scope, ctx);
  }
  return callScalar(e.name, args, named, ctx.now, ctx.uuid);
}

// ── аналіз виразів ─────────────────────────────────────────────────────────
const aggCache = new WeakMap<object, boolean>();

export function hasAggregate(e: Expr | undefined | null): boolean {
  if (!e) return false;
  const cached = aggCache.get(e);
  if (cached !== undefined) return cached;
  let r = false;
  switch (e.k) {
    case 'func':
      r = AGGREGATES.has(e.name) || e.args.some(hasAggregate) || Object.values(e.named ?? {}).some(hasAggregate);
      break;
    case 'bin':
      r = hasAggregate(e.l) || hasAggregate(e.r);
      break;
    case 'un':
    case 'isnull':
    case 'isbool':
    case 'cast':
      r = hasAggregate(e.e);
      break;
    case 'distinct':
      r = hasAggregate(e.l) || hasAggregate(e.r);
      break;
    case 'between':
      r = hasAggregate(e.e) || hasAggregate(e.lo) || hasAggregate(e.hi);
      break;
    case 'in':
      r = hasAggregate(e.e) || (e.list ?? []).some(hasAggregate);
      break;
    case 'like':
      r = hasAggregate(e.e) || hasAggregate(e.p);
      break;
    case 'case':
      r = hasAggregate(e.base) || e.whens.some((w) => hasAggregate(w.w) || hasAggregate(w.t)) || hasAggregate(e.els);
      break;
    case 'quant':
      r = hasAggregate(e.l) || hasAggregate(e.r);
      break;
    case 'array':
      r = e.items.some(hasAggregate);
      break;
    case 'idx':
      r = hasAggregate(e.e) || hasAggregate(e.i);
      break;
    default:
      r = false;
  }
  aggCache.set(e, r);
  return r;
}

/** Чи посилається вираз на стовпці певного псевдоніма (для проштовхування умов у з’єднання). */
function refsAlias(e: Expr, aliases: Set<string>, cols: Set<string> | null): boolean {
  switch (e.k) {
    case 'col':
      return e.t !== undefined ? aliases.has(e.t) : cols ? cols.has(e.c) || aliases.has(e.c) : true;
    case 'star':
      return true;
    case 'bin':
      return refsAlias(e.l, aliases, cols) || refsAlias(e.r, aliases, cols);
    case 'un':
    case 'isnull':
    case 'isbool':
    case 'cast':
      return refsAlias(e.e, aliases, cols);
    case 'distinct':
      return refsAlias(e.l, aliases, cols) || refsAlias(e.r, aliases, cols);
    case 'func':
      return AGGREGATES.has(e.name) || e.args.some((a) => refsAlias(a, aliases, cols)) || Object.values(e.named ?? {}).some((a) => refsAlias(a, aliases, cols));
    case 'lit':
    case 'param':
    case 'typed':
      return false;
    case 'between':
      return refsAlias(e.e, aliases, cols) || refsAlias(e.lo, aliases, cols) || refsAlias(e.hi, aliases, cols);
    case 'in':
      return refsAlias(e.e, aliases, cols) || Boolean(e.sub) || (e.list ?? []).some((x) => refsAlias(x, aliases, cols));
    case 'like':
      return refsAlias(e.e, aliases, cols) || refsAlias(e.p, aliases, cols);
    case 'case':
      return Boolean(e.base && refsAlias(e.base, aliases, cols)) || e.whens.some((w) => refsAlias(w.w, aliases, cols) || refsAlias(w.t, aliases, cols)) || Boolean(e.els && refsAlias(e.els, aliases, cols));
    case 'array':
      return e.items.some((x) => refsAlias(x, aliases, cols));
    default:
      return true; // підзапити — обережно вважаємо, що посилаються
  }
}

function conjuncts(e: Expr | undefined): Expr[] {
  if (!e) return [];
  if (e.k === 'bin' && e.op === 'and') return [...conjuncts(e.l), ...conjuncts(e.r)];
  return [e];
}

// ── FROM ────────────────────────────────────────────────────────────────────
type Frame = Binding[];

interface HintCtx {
  hints: Expr[];
  /** усі псевдоніми цього FROM */
  from: Set<string>;
  /** уже зв’язані (ліва частина з’єднання) */
  bound: Set<string>;
}

/** Чи можна обчислити вираз до сканування таблиці: лише параметри, константи й уже зв’язані/зовнішні стовпці з префіксом. */
function hintUsable(e: Expr, self: string, h: HintCtx): boolean {
  switch (e.k) {
    case 'lit':
    case 'param':
    case 'typed':
      return true;
    case 'col':
      return e.t !== undefined && e.t !== self && (!h.from.has(e.t) || h.bound.has(e.t));
    case 'cast':
    case 'un':
      return hintUsable(e.e, self, h);
    case 'bin':
      return hintUsable(e.l, self, h) && hintUsable(e.r, self, h);
    case 'func':
      return !AGGREGATES.has(e.name) && e.args.every((a) => hintUsable(a, self, h)) && Object.values(e.named ?? {}).every((a) => hintUsable(a, self, h));
    default:
      return false;
  }
}

function tableFrames(item: Extract<FromItem, { k: 'table' }>, scope: Scope | null, ctx: Ctx, h: HintCtx | null): Frame[] {
  const alias = item.alias ?? item.name.split('.').pop()!;
  const cte = ctx.ctes?.get(item.name);
  if (!cte && h) {
    // пошук за унікальним індексом: col = значення, що не залежить від цієї таблиці
    const cols = ctx.db.tableCols(item.name);
    if (cols) {
      const colSet = new Set(cols);
      for (const hint of h.hints) {
        if (hint.k !== 'bin' || hint.op !== '=') continue;
        for (const [a, b] of [[hint.l, hint.r], [hint.r, hint.l]] as const) {
          if (a.k !== 'col' || !colSet.has(a.c)) continue;
          if (a.t !== undefined ? a.t !== alias : h.from.size !== 1) continue;
          if (!hintUsable(b, alias, h)) continue;
          let v: unknown;
          try {
            v = evalExpr(b, scope, ctx);
          } catch {
            continue;
          }
          const rows = ctx.db.probe(item.name, a.c, v);
          if (rows) {
            const rel = relOf(cols);
            return rows.map((row) => [{ alias, rel, row }]);
          }
        }
      }
    }
  }
  const rel = cte ?? ctx.db.relation(item.name, ctx);
  if (!rel) throw new SqlError(`relation "${item.name}" does not exist`, '42P01');
  const r = relOf(rel.cols);
  return rel.rows.map((row) => [{ alias, rel: r, row }]);
}

function itemAliases(item: FromItem): string[] {
  switch (item.k) {
    case 'table':
      return [item.alias ?? item.name.split('.').pop()!];
    case 'sub':
    case 'values':
      return [item.alias];
    case 'join':
      return [...itemAliases(item.l), ...itemAliases(item.r)];
  }
}

function itemFrames(item: FromItem, scope: Scope | null, ctx: Ctx, h: HintCtx | null): Frame[] {
  switch (item.k) {
    case 'table':
      return tableFrames(item, scope, ctx, h);
    case 'sub': {
      const res = runSelect(item.q, scope, ctx);
      const cols = item.cols ?? res.cols;
      const rel = relOf(cols);
      return res.rows.map((vals) => {
        const row: Row = {};
        cols.forEach((c, i) => (row[c] = vals[i]));
        return [{ alias: item.alias, rel, row }];
      });
    }
    case 'values': {
      const cols = item.cols ?? item.rows[0].map((_, i) => `column${i + 1}`);
      const rel = relOf(cols);
      return item.rows.map((exprs) => {
        const row: Row = {};
        exprs.forEach((x, i) => (row[cols[i]] = evalExpr(x, scope, ctx)));
        return [{ alias: item.alias, rel, row }];
      });
    }
    case 'join':
      return joinFrames(item, scope, ctx, h);
  }
}

function nullFrame(item: FromItem, ctx: Ctx): Frame {
  switch (item.k) {
    case 'table': {
      const cte = ctx.ctes?.get(item.name);
      const cols = cte?.cols ?? ctx.db.tableCols(item.name) ?? ctx.db.relation(item.name, ctx)?.cols ?? [];
      return [{ alias: item.alias ?? item.name.split('.').pop()!, rel: relOf(cols), row: null }];
    }
    case 'sub':
      return [{ alias: item.alias, rel: relOf(item.cols ?? selectColNames(item.q, ctx)), row: null }];
    case 'values':
      return [{ alias: item.alias, rel: relOf(item.cols ?? item.rows[0].map((_, i) => `column${i + 1}`)), row: null }];
    case 'join':
      return [...nullFrame(item.l, ctx), ...nullFrame(item.r, ctx)];
  }
}

function joinFrames(j: Extract<FromItem, { k: 'join' }>, scope: Scope | null, ctx: Ctx, h: HintCtx | null): Frame[] {
  const left = itemFrames(j.l, scope, ctx, h);
  const out: Frame[] = [];
  const lateral = j.r.k === 'sub' && j.r.lateral;
  let rightStatic: Frame[] | null = null;
  const from = h?.from ?? new Set(itemAliases(j));
  const bound = new Set([...(h?.bound ?? []), ...itemAliases(j.l)]);
  const rightHints: HintCtx = { hints: [...conjuncts(j.on), ...(j.type === 'inner' && h ? h.hints : [])], from, bound };
  const usingCond = (lf: Frame, rf: Frame): boolean => {
    if (!j.using) return true;
    const ls: Scope = { b: lf, parent: scope };
    const rs: Scope = { b: rf, parent: scope };
    return j.using.every((c) => {
      const a = lookupColumn(ls, undefined, c, ctx);
      const b = lookupColumn(rs, undefined, c, ctx);
      return a !== null && b !== null && compare(a, b) === 0;
    });
  };
  const rightMatched = j.type === 'right' || j.type === 'full' ? new Set<Row | null>() : null;
  for (const lf of left) {
    const lscope: Scope = { b: lf, parent: scope };
    let right: Frame[];
    if (lateral || j.r.k === 'table') right = itemFrames(j.r, lscope, ctx, j.r.k === 'table' && j.type !== 'right' && j.type !== 'full' ? rightHints : null);
    else {
      rightStatic = rightStatic ?? itemFrames(j.r, scope, ctx, null);
      right = rightStatic;
    }
    let matched = false;
    for (const rf of right) {
      const frame = [...lf, ...rf];
      const s: Scope = { b: frame, parent: scope };
      if (j.on && evalExpr(j.on, s, ctx) !== true) continue;
      if (!usingCond(lf, rf)) continue;
      matched = true;
      if (rightMatched) for (const b of rf) rightMatched.add(b.row);
      out.push(frame);
    }
    if (!matched && (j.type === 'left' || j.type === 'full')) out.push([...lf, ...nullFrame(j.r, ctx)]);
  }
  if (rightMatched) {
    const all = rightStatic ?? itemFrames(j.r, scope, ctx, null);
    for (const rf of all) if (!rf.some((b) => rightMatched.has(b.row))) out.push([...nullFrame(j.l, ctx), ...rf]);
  }
  return out;
}

function fromFrames(items: FromItem[], scope: Scope | null, ctx: Ctx, where: Expr | undefined): Frame[] {
  if (!items.length) return [[]];
  const hints = conjuncts(where);
  const from = new Set(items.flatMap(itemAliases));
  let frames = itemFrames(items[0], scope, ctx, { hints, from, bound: new Set() });
  const bound = new Set(itemAliases(items[0]));
  for (let i = 1; i < items.length; i++) {
    const item = items[i];
    const next: Frame[] = [];
    const lateral = item.k === 'sub' && item.lateral;
    const stat = lateral || item.k === 'table' ? null : itemFrames(item, scope, ctx, null);
    const h: HintCtx = { hints, from, bound: new Set(bound) };
    for (const f of frames) {
      const s: Scope = { b: f, parent: scope };
      const right = stat ?? itemFrames(item, s, ctx, item.k === 'table' ? h : null);
      for (const rf of right) next.push([...f, ...rf]);
    }
    for (const a of itemAliases(item)) bound.add(a);
    frames = next;
  }
  return frames;
}

/** Рамки після FROM і WHERE — для UPDATE/DELETE (потрібні самі об’єкти рядків). */
export function framesForDml(q: Select, ctx: Ctx): Binding[][] {
  let frames = fromFrames(q.from, null, ctx, q.where);
  if (q.where) frames = frames.filter((f) => evalExpr(q.where!, { b: f, parent: null }, ctx) === true);
  return frames;
}

// ── назви стовпців ─────────────────────────────────────────────────────────
export function defaultName(e: Expr): string {
  switch (e.k) {
    case 'col':
      return e.c;
    case 'func':
      return e.name === 'row' ? 'row' : e.name;
    case 'cast':
      return e.e.k === 'lit' || e.e.k === 'param' ? castTypeName(e.t.name) : defaultName(e.e);
    case 'case':
      return 'case';
    case 'exists':
      return 'exists';
    case 'array':
    case 'arrsub':
      return 'array';
    case 'subq':
      return e.q.cols.length === 1 && e.q.cols[0].alias ? e.q.cols[0].alias : e.q.cols.length === 1 ? defaultName(e.q.cols[0].e) : '?column?';
    default:
      return '?column?';
  }
}

function castTypeName(t: string): string {
  return t === 'int' ? 'int4' : t === 'bool' ? 'bool' : t === 'float8' ? 'float8' : t;
}

function selectColNames(q: Select, ctx: Ctx): string[] {
  if (q.values) return q.values[0].map((_, i) => `column${i + 1}`);
  const out: string[] = [];
  for (const c of q.cols) {
    if (c.e.k === 'star') {
      for (const item of q.from) for (const b of nullFrame(item, ctx)) if (!c.e.t || b.alias === c.e.t) out.push(...b.rel.cols);
    } else out.push(c.alias ?? defaultName(c.e));
  }
  return out;
}

// ── SELECT ─────────────────────────────────────────────────────────────────
interface OutRow {
  vals: unknown[];
  scope: Scope;
  group: Scope[] | null;
}

function nullsOrder(o: OrderItem): boolean {
  // true — NULL першими
  return o.nulls ? o.nulls === 'first' : o.desc;
}

export function runSelect(q: Select, scope: Scope | null, ctx0: Ctx, limitHint?: number): SelectResult {
  let ctx = ctx0;
  if (q.with) {
    const ctes = new Map(ctx.ctes ?? []);
    ctx = { ...ctx, ctes };
    for (const cte of q.with.ctes) {
      if (cte.q.k !== 'select') throw new SqlError('CTE зі зміною даних не підтримується', '0A000');
      const rel = q.with.recursive ? recursiveCte(cte.name, cte.q, cte.cols, scope, ctx) : resultToRelation(runSelect(cte.q, scope, ctx), cte.cols);
      ctes.set(cte.name, rel);
    }
  }
  if (q.setOps && q.setOps.length) {
    const base = runSelect({ ...q, setOps: undefined, with: undefined, orderBy: undefined, limit: undefined, offset: undefined }, scope, ctx);
    let rows = base.rows;
    for (const part of q.setOps) {
      const r = runSelect(part.q, scope, ctx);
      if (part.op === 'union all') rows = [...rows, ...r.rows];
      else if (part.op === 'union') rows = dedupe([...rows, ...r.rows]);
      else if (part.op === 'except') {
        const keys = new Set(r.rows.map(rowKey));
        rows = dedupe(rows.filter((x) => !keys.has(rowKey(x))));
      } else {
        const keys = new Set(r.rows.map(rowKey));
        rows = dedupe(rows.filter((x) => keys.has(rowKey(x))));
      }
    }
    return { cols: base.cols, rows };
  }
  if (q.values) {
    const rows = q.values.map((r) => r.map((x) => evalExpr(x, scope, ctx)));
    return { cols: q.values[0].map((_, i) => `column${i + 1}`), rows };
  }

  // FROM + WHERE
  let frames = fromFrames(q.from, scope, ctx, q.where);
  if (q.where) frames = frames.filter((f) => evalExpr(q.where!, { b: f, parent: scope }, ctx) === true);

  const grouped = Boolean(q.groupBy?.length) || q.cols.some((c) => hasAggregate(c.e)) || hasAggregate(q.having) || (q.orderBy ?? []).some((o) => hasAggregate(o.e));

  // назви стовпців
  const colsOut: string[] = [];
  const starExp: Array<{ idx: number; aliases: string | undefined }> = [];
  const sample = frames[0] ?? q.from.flatMap((item) => nullFrame(item, ctx));
  q.cols.forEach((c, i) => {
    if (c.e.k === 'star') {
      starExp.push({ idx: i, aliases: c.e.t });
      for (const b of sample) if (!c.e.t || b.alias === c.e.t) colsOut.push(...b.rel.cols);
    } else colsOut.push(c.alias ?? defaultName(c.e));
  });

  const project = (s: Scope, gctx: Ctx): unknown[] => {
    const vals: unknown[] = [];
    for (const c of q.cols) {
      if (c.e.k === 'star') {
        for (const b of s.b) if (!c.e.t || b.alias === c.e.t) for (const col of b.rel.cols) vals.push(b.row ? cloneValue(b.row[col] ?? null) : null);
      } else vals.push(evalExpr(c.e, s, gctx));
    }
    return vals;
  };

  let out: OutRow[] = [];
  if (grouped) {
    const groups = new Map<string, Scope[]>();
    if (q.groupBy?.length) {
      for (const f of frames) {
        const s: Scope = { b: f, parent: scope };
        const key = q.groupBy
          .map((g) => {
            // GROUP BY 1 — порядковий номер стовпця
            if (g.k === 'lit' && typeof g.v === 'number') return valueKey(evalExpr(q.cols[g.v - 1].e, s, ctx));
            if (g.k === 'col' && g.t === undefined && !s.b.some((b) => b.rel.colSet.has(g.c))) {
              const sel = q.cols.find((c) => c.alias === g.c);
              if (sel) return valueKey(evalExpr(sel.e, s, ctx));
            }
            return valueKey(evalExpr(g, s, ctx));
          })
          .join('\u0001');
        const arr = groups.get(key);
        if (arr) arr.push(s);
        else groups.set(key, [s]);
      }
    } else groups.set('', frames.map((f) => ({ b: f, parent: scope })));
    for (const members of groups.values()) {
      const rep: Scope = members[0] ?? { b: q.from.flatMap((item) => nullFrame(item, ctx)), parent: scope };
      const gctx: Ctx = { ...ctx, group: members };
      if (q.having && evalExpr(q.having, rep, gctx) !== true) continue;
      out.push({ vals: project(rep, gctx), scope: rep, group: members });
    }
  } else {
    const noGroup: Ctx = ctx.group ? { ...ctx, group: null } : ctx;
    for (const f of frames) {
      const s: Scope = { b: f, parent: scope };
      out.push({ vals: project(s, noGroup), scope: s, group: null });
    }
  }

  // ORDER BY
  if (q.orderBy?.length) {
    const keyed = out.map((r) => ({
      r,
      keys: q.orderBy!.map((o) => {
        if (o.e.k === 'lit' && typeof o.e.v === 'number') return r.vals[o.e.v - 1];
        if (o.e.k === 'col' && o.e.t === undefined) {
          const name = o.e.c;
          const idx = colsOut.indexOf(name);
          // псевдонім виводу має пріоритет, якщо стовпця з такою назвою немає у FROM
          if (idx >= 0 && (q.cols[idx]?.alias === name || !r.scope.b.some((b) => b.rel.colSet.has(name)))) return r.vals[idx];
        }
        const gctx: Ctx = r.group ? { ...ctx, group: r.group } : ctx.group ? { ...ctx, group: null } : ctx;
        return evalExpr(o.e, r.scope, gctx);
      })
    }));
    keyed.sort((a, b) => {
      for (let i = 0; i < q.orderBy!.length; i++) {
        const o = q.orderBy![i];
        const x = a.keys[i];
        const y = b.keys[i];
        if (x === null && y === null) continue;
        if (x === null || y === null) return (x === null) === nullsOrder(o) ? -1 : 1;
        const c = compare(x, y);
        if (c) return o.desc ? -c : c;
      }
      return 0;
    });
    out = keyed.map((k) => k.r);
  }

  // DISTINCT / DISTINCT ON
  if (q.distinctOn?.length) {
    const seen = new Set<string>();
    out = out.filter((r) => {
      const gctx: Ctx = r.group ? { ...ctx, group: r.group } : ctx;
      const k = q.distinctOn!.map((e) => valueKey(evalExpr(e, r.scope, gctx))).join('\u0001');
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  } else if (q.distinct) {
    const seen = new Set<string>();
    out = out.filter((r) => {
      const k = rowKey(r.vals);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  let rows = out.map((r) => r.vals);
  const offset = q.offset ? Number(evalExpr(q.offset, scope, ctx)) || 0 : 0;
  const limit = q.limit ? evalExpr(q.limit, scope, ctx) : null;
  if (offset) rows = rows.slice(offset);
  if (limit !== null && limit !== undefined) rows = rows.slice(0, Number(limit));
  void limitHint;
  void starExp;
  return { cols: colsOut, rows };
}

function rowKey(r: unknown[]): string {
  return r.map(valueKey).join('\u0001');
}

function dedupe(rows: unknown[][]): unknown[][] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = rowKey(r);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function resultToRelation(r: SelectResult, cols?: string[]): Relation {
  const names = cols ?? r.cols;
  return makeRelation(
    names,
    r.rows.map((vals) => {
      const row: Row = {};
      names.forEach((c, i) => (row[c] = vals[i]));
      return row;
    })
  );
}

function recursiveCte(name: string, q: Select, cols: string[] | undefined, scope: Scope | null, ctx: Ctx): Relation {
  // очікувана форма: SELECT * FROM (база UNION [ALL] рекурсивна частина) __u
  const inner = q.from.length === 1 && q.from[0].k === 'sub' && q.from[0].alias === '__u' ? q.from[0].q : q;
  if (!inner.setOps?.length) return resultToRelation(runSelect(q, scope, ctx), cols);
  const base = runSelect({ ...inner, setOps: undefined }, scope, ctx);
  const names = cols ?? base.cols;
  const all: unknown[][] = [...base.rows];
  let work = base.rows;
  const unionAll = inner.setOps[0].op === 'union all';
  const seen = new Set(all.map(rowKey));
  for (let iter = 0; iter < 10000 && work.length; iter++) {
    const ctes = new Map(ctx.ctes ?? []);
    ctes.set(name, resultToRelation({ cols: names, rows: work }, names));
    const r = runSelect(inner.setOps[0].q, scope, { ...ctx, ctes });
    let fresh = r.rows;
    if (!unionAll) fresh = fresh.filter((x) => !seen.has(rowKey(x)));
    for (const x of fresh) seen.add(rowKey(x));
    all.push(...fresh);
    work = fresh;
  }
  return resultToRelation({ cols: names, rows: all }, names);
}

export function evalReturning(cols: SelectCol[], scope: Scope, ctx: Ctx): { names: string[]; vals: unknown[] } {
  const names: string[] = [];
  const vals: unknown[] = [];
  for (const c of cols) {
    if (c.e.k === 'star') {
      for (const b of scope.b) {
        if (c.e.t && b.alias !== c.e.t) continue;
        for (const col of b.rel.cols) {
          names.push(col);
          vals.push(b.row ? cloneValue(b.row[col] ?? null) : null);
        }
      }
    } else {
      names.push(c.alias ?? defaultName(c.e));
      vals.push(evalExpr(c.e, scope, ctx));
    }
  }
  return { names, vals };
}

export { EMPTY_SCOPE, toJson, dateString, conjuncts, relOf, refsAlias };
