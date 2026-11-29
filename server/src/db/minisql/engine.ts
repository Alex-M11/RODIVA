// MiniSQL: каталог, сховище рядків, обмеження, тригери, транзакції (відкат через журнал змін).
import type { ColumnDef, CreateTable, Delete, Expr, Insert, Select, Statement, TableConstraint, TypeRef, Update } from './ast.js';
import { evalExpr, evalReturning, framesForDml, makeRelation, runSelect, type Binding, type Ctx, type DbApi, type Relation, type Row, type Scope } from './eval.js';
import { DEFAULT_MARK, parseSql } from './parser.js';
import { castValue, cloneValue, compare, SqlError, valueKey } from './values.js';

export interface Column {
  name: string;
  type: TypeRef;
  notNull: boolean;
  default?: Expr;
  seq?: { next: number };
}

export interface UniqueDef {
  name: string;
  exprs: Expr[];
  /** прості стовпці (якщо всі вирази — стовпці) */
  cols: string[] | null;
  where?: Expr;
  primary: boolean;
  map: Map<string, Row>;
}

export interface FkDef {
  name: string;
  cols: string[];
  refTable: string;
  refCols: string[];
  onDelete: string;
}

export interface TriggerDef {
  name: string;
  timing: 'before' | 'after';
  events: Array<{ ev: 'insert' | 'update' | 'delete'; cols?: string[] }>;
  fn: string;
}

export interface Table {
  name: string;
  cols: Column[];
  colMap: Map<string, Column>;
  rows: Set<Row>;
  uniques: UniqueDef[];
  checks: Array<{ name: string; e: Expr }>;
  fks: FkDef[];
  triggers: TriggerDef[];
}

export interface TriggerCall {
  op: 'INSERT' | 'UPDATE' | 'DELETE';
  table: string;
  NEW: Row | null;
  OLD: Row | null;
  /** виконати SQL у тій самій сесії/транзакції */
  exec: (sql: string, params?: unknown[]) => Row[];
}

/** Реалізація функції-тригера: повертає NEW (можна змінений), null — пропустити рядок (для BEFORE). */
export type TriggerFn = (call: TriggerCall) => Row | null | void;

type Undo =
  | { k: 'insert'; t: Table; row: Row }
  | { k: 'delete'; t: Table; row: Row }
  | { k: 'update'; t: Table; row: Row; old: Row }
  | { k: 'ddl'; restore: () => void };

export interface Session {
  inTx: boolean;
  undo: Undo[];
  txNow: Date | null;
}

export interface ExecResult {
  command: string;
  rows: Row[];
  fields: string[];
  rowCount: number;
}

const VIRTUAL_TABLES = new Set(['information_schema.columns', 'pg_available_extensions', 'information_schema.tables', 'pg_extension']);

export class Database implements DbApi {
  tables = new Map<string, Table>();
  views = new Map<string, Select>();
  functions = new Set<string>();
  /** сесія, у якій виконується поточна інструкція (для журналу змін) */
  private cur: Session | null = null;
  private stmtUndo: Undo[] | null = null;
  private now: Date = new Date();
  changeListener: (() => void) | null = null;

  constructor(public triggerFns: Record<string, TriggerFn>, private uuidFn: () => string) {}

  newSession(): Session {
    return { inTx: false, undo: [], txNow: null };
  }

  // ── DbApi ──────────────────────────────────────────────────────────────────
  tableCols(name: string): string[] | null {
    const t = this.tables.get(name);
    return t ? t.cols.map((c) => c.name) : null;
  }

  relation(name: string, ctx: Ctx): Relation | null {
    const t = this.tables.get(name);
    if (t) return makeRelation(t.cols.map((c) => c.name), [...t.rows]);
    const v = this.views.get(name);
    if (v) {
      const r = runSelect(v, null, { ...ctx, ctes: null, group: null });
      return makeRelation(
        r.cols,
        r.rows.map((vals) => Object.fromEntries(r.cols.map((c, i) => [c, vals[i]])))
      );
    }
    if (VIRTUAL_TABLES.has(name)) return this.virtual(name);
    return null;
  }

  probe(name: string, col: string, value: unknown): Row[] | null {
    const t = this.tables.get(name);
    if (!t) return null;
    const u = t.uniques.find((x) => x.cols && x.cols.length === 1 && x.cols[0] === col && !x.where);
    if (!u) return null;
    if (value === null || value === undefined) return [];
    let key: string;
    try {
      key = valueKey(castValue(value, t.colMap.get(col)!.type));
    } catch {
      return null;
    }
    const row = u.map.get(key);
    return row ? [row] : [];
  }

  private virtual(name: string): Relation {
    if (name === 'information_schema.columns') {
      const rows: Row[] = [];
      for (const t of this.tables.values()) for (const c of t.cols) rows.push({ table_schema: 'public', table_name: t.name, column_name: c.name, data_type: c.type.name, is_nullable: c.notNull ? 'NO' : 'YES' });
      return makeRelation(['table_schema', 'table_name', 'column_name', 'data_type', 'is_nullable'], rows);
    }
    if (name === 'information_schema.tables') {
      return makeRelation(['table_schema', 'table_name'], [...this.tables.keys()].map((n) => ({ table_schema: 'public', table_name: n })));
    }
    return makeRelation(['name', 'default_version', 'installed_version', 'extname'], []);
  }

  // ── виконання ──────────────────────────────────────────────────────────────
  exec(sql: string, params: unknown[], sess: Session): ExecResult {
    const stmts = parseSql(sql);
    if (params.length && stmts.length > 1) throw new SqlError('cannot insert multiple commands into a prepared statement', '42601');
    let last: ExecResult = { command: 'EMPTY', rows: [], fields: [], rowCount: 0 };
    for (const st of stmts) last = this.execOne(st, params, sess);
    return last;
  }

  private ctx(params: unknown[]): Ctx {
    return { db: this, params, now: () => this.now, uuid: this.uuidFn, ctes: null, group: null };
  }

  private execOne(st: Statement, params: unknown[], sess: Session): ExecResult {
    switch (st.k) {
      case 'begin':
        if (!sess.inTx) {
          sess.inTx = true;
          sess.undo = [];
          sess.txNow = new Date();
        }
        return { command: 'BEGIN', rows: [], fields: [], rowCount: 0 };
      case 'commit':
        sess.inTx = false;
        sess.undo = [];
        sess.txNow = null;
        this.changeListener?.();
        return { command: 'COMMIT', rows: [], fields: [], rowCount: 0 };
      case 'rollback':
        this.rollback(sess.undo);
        sess.inTx = false;
        sess.undo = [];
        sess.txNow = null;
        return { command: 'ROLLBACK', rows: [], fields: [], rowCount: 0 };
    }
    const prevCur = this.cur;
    const prevStmt = this.stmtUndo;
    const prevNow = this.now;
    this.cur = sess;
    this.stmtUndo = [];
    this.now = sess.txNow ?? new Date();
    const ownUndo = this.stmtUndo;
    try {
      const r = this.run(st, params);
      if (sess.inTx) sess.undo.push(...ownUndo);
      else if (ownUndo.length) this.changeListener?.();
      return r;
    } catch (e) {
      this.rollback(ownUndo);
      throw e;
    } finally {
      this.cur = prevCur;
      this.stmtUndo = prevStmt;
      this.now = prevNow;
    }
  }

  private rollback(undo: Undo[]): void {
    for (let i = undo.length - 1; i >= 0; i--) {
      const u = undo[i];
      if (u.k === 'insert') {
        this.unindex(u.t, u.row);
        u.t.rows.delete(u.row);
      } else if (u.k === 'delete') {
        u.t.rows.add(u.row);
        this.index(u.t, u.row);
      } else if (u.k === 'update') {
        this.unindex(u.t, u.row);
        for (const k of Object.keys(u.row)) delete u.row[k];
        Object.assign(u.row, u.old);
        this.index(u.t, u.row);
      } else u.restore();
    }
    undo.length = 0;
  }

  private log(u: Undo): void {
    this.stmtUndo?.push(u);
  }

  private run(st: Statement, params: unknown[]): ExecResult {
    const ctx = this.ctx(params);
    switch (st.k) {
      case 'select': {
        const r = runSelect(st, null, ctx);
        return { command: 'SELECT', rows: toObjects(r.cols, r.rows), fields: r.cols, rowCount: r.rows.length };
      }
      case 'insert':
        return this.insert(st, ctx);
      case 'update':
        return this.update(st, ctx);
      case 'delete':
        return this.delete(st, ctx);
      case 'create_table':
        this.createTable(st);
        return { command: 'CREATE TABLE', rows: [], fields: [], rowCount: 0 };
      case 'create_index':
        this.createIndex(st.name, st.table, st.unique, st.exprs, st.where, st.ifNotExists);
        return { command: 'CREATE INDEX', rows: [], fields: [], rowCount: 0 };
      case 'alter_table':
        this.alterTable(st.name, st.actions);
        return { command: 'ALTER TABLE', rows: [], fields: [], rowCount: 0 };
      case 'create_view': {
        const prev = this.views.get(st.name);
        this.views.set(st.name, st.q);
        this.log({ k: 'ddl', restore: () => (prev ? this.views.set(st.name, prev) : this.views.delete(st.name)) });
        return { command: 'CREATE VIEW', rows: [], fields: [], rowCount: 0 };
      }
      case 'create_function':
        if (!this.triggerFns[st.name] && !st.body.toLowerCase().includes('postgis')) {
          throw new SqlError(`Функція ${st.name} не має реалізації у вбудованій базі`, '0A000');
        }
        this.functions.add(st.name);
        this.log({ k: 'ddl', restore: () => this.functions.delete(st.name) });
        return { command: 'CREATE FUNCTION', rows: [], fields: [], rowCount: 0 };
      case 'create_trigger': {
        const t = this.table(st.table);
        if (!this.triggerFns[st.fn]) throw new SqlError(`function ${st.fn}() does not exist`, '42883');
        const def: TriggerDef = { name: st.name, timing: st.timing, events: st.events, fn: st.fn };
        t.triggers.push(def);
        this.log({ k: 'ddl', restore: () => (t.triggers = t.triggers.filter((x) => x !== def)) });
        return { command: 'CREATE TRIGGER', rows: [], fields: [], rowCount: 0 };
      }
      case 'drop_schema':
        this.tables.clear();
        this.views.clear();
        this.functions.clear();
        return { command: 'DROP SCHEMA', rows: [], fields: [], rowCount: 0 };
      case 'drop_table':
        if (!this.tables.has(st.name) && !st.ifExists) throw new SqlError(`table "${st.name}" does not exist`, '42P01');
        this.tables.delete(st.name);
        return { command: 'DROP TABLE', rows: [], fields: [], rowCount: 0 };
      case 'create_schema':
      case 'noop':
        return { command: 'NOOP', rows: [], fields: [], rowCount: 0 };
      case 'do':
        // єдиний блок DO у міграціях — необов’язковий PostGIS; у вбудованій базі його немає
        if (!st.body.toLowerCase().includes('postgis')) throw new SqlError('DO-блоки не підтримуються вбудованою базою', '0A000');
        return { command: 'DO', rows: [], fields: [], rowCount: 0 };
      default:
        throw new SqlError(`Непідтримувана інструкція ${(st as Statement).k}`, '0A000');
    }
  }

  table(name: string): Table {
    const t = this.tables.get(name);
    if (!t) throw new SqlError(`relation "${name}" does not exist`, '42P01');
    return t;
  }

  // ── DDL ────────────────────────────────────────────────────────────────────
  private createTable(st: CreateTable): void {
    if (this.tables.has(st.name)) {
      if (st.ifNotExists) return;
      throw new SqlError(`relation "${st.name}" already exists`, '42P07');
    }
    const t: Table = { name: st.name, cols: [], colMap: new Map(), rows: new Set(), uniques: [], checks: [], fks: [], triggers: [] };
    this.tables.set(st.name, t);
    this.log({ k: 'ddl', restore: () => this.tables.delete(st.name) });
    for (const c of st.cols) this.addColumn(t, c, false);
    for (const c of st.constraints) this.addConstraint(t, c);
  }

  private addColumn(t: Table, c: ColumnDef, fill: boolean): void {
    if (t.colMap.has(c.name)) throw new SqlError(`column "${c.name}" of relation "${t.name}" already exists`, '42701');
    const col: Column = { name: c.name, type: c.type, notNull: c.notNull, default: c.default };
    if (c.type.serial) col.seq = { next: 1 };
    t.cols.push(col);
    t.colMap.set(c.name, col);
    if (fill) {
      const ctx = this.ctx([]);
      for (const row of t.rows) {
        const v = c.default ? castValue(evalExpr(c.default, null, ctx), c.type) : null;
        if (v === null && c.notNull) throw new SqlError(`column "${c.name}" of relation "${t.name}" contains null values`, '23502');
        row[c.name] = v;
      }
    }
    if (c.primaryKey) this.addUnique(t, `${t.name}_pkey`, [{ k: 'col', c: c.name }], undefined, true);
    if (c.unique) this.addUnique(t, `${t.name}_${c.name}_key`, [{ k: 'col', c: c.name }], undefined, false);
    if (c.check) t.checks.push({ name: `${t.name}_${c.name}_check`, e: c.check });
    if (c.references) {
      const ref = this.table(c.references.table);
      const refCols = c.references.col ? [c.references.col] : this.pkCols(ref);
      t.fks.push({ name: `${t.name}_${c.name}_fkey`, cols: [c.name], refTable: ref.name, refCols, onDelete: c.references.onDelete ?? 'no action' });
    }
  }

  private pkCols(t: Table): string[] {
    const pk = t.uniques.find((u) => u.primary);
    if (!pk?.cols) throw new SqlError(`таблиця ${t.name} не має первинного ключа`, '42830');
    return pk.cols;
  }

  private addConstraint(t: Table, c: TableConstraint): void {
    switch (c.k) {
      case 'pk':
        for (const col of c.cols) t.colMap.get(col)!.notNull = true;
        this.addUnique(t, c.name ?? `${t.name}_pkey`, c.cols.map((x) => ({ k: 'col', c: x })), undefined, true);
        break;
      case 'unique':
        this.addUnique(t, c.name ?? `${t.name}_${c.cols.join('_')}_key`, c.cols.map((x) => ({ k: 'col', c: x })), undefined, false);
        break;
      case 'check': {
        const name = c.name ?? `${t.name}_check${t.checks.filter((x) => x.name.startsWith(`${t.name}_check`)).length || ''}`;
        t.checks.push({ name, e: c.e });
        const ctx = this.ctx([]);
        for (const row of t.rows) this.checkOne(t, row, { name, e: c.e }, ctx);
        break;
      }
      case 'fk': {
        const ref = this.table(c.table);
        t.fks.push({ name: c.name ?? `${t.name}_${c.cols.join('_')}_fkey`, cols: c.cols, refTable: ref.name, refCols: c.refCols ?? this.pkCols(ref), onDelete: c.onDelete ?? 'no action' });
        break;
      }
    }
  }

  private addUnique(t: Table, name: string, exprs: Expr[], where: Expr | undefined, primary: boolean): void {
    const cols = exprs.every((e) => e.k === 'col') ? exprs.map((e) => (e as { c: string }).c) : null;
    const u: UniqueDef = { name, exprs, cols, where, primary, map: new Map() };
    const ctx = this.ctx([]);
    for (const row of t.rows) {
      const k = this.uniqueKey(t, u, row, ctx);
      if (k === null) continue;
      if (u.map.has(k)) throw new SqlError(`could not create unique index "${name}"`, '23505', name);
      u.map.set(k, row);
    }
    t.uniques.push(u);
    this.log({ k: 'ddl', restore: () => (t.uniques = t.uniques.filter((x) => x !== u)) });
  }

  private createIndex(name: string, table: string, unique: boolean, exprs: Expr[], where: Expr | undefined, ifNotExists: boolean): void {
    const t = this.table(table);
    if (!unique) return; // звичайні індекси не потрібні для коректності
    if (t.uniques.some((u) => u.name === name)) {
      if (ifNotExists) return;
      throw new SqlError(`relation "${name}" already exists`, '42P07');
    }
    this.addUnique(t, name, exprs, where, false);
  }

  private alterTable(name: string, actions: import('./ast.js').AlterAction[]): void {
    const t = this.table(name);
    for (const a of actions) {
      switch (a.k) {
        case 'add_column':
          if (t.colMap.has(a.col.name) && a.ifNotExists) break;
          {
            const before = new Map([...t.rows].map((r) => [r, r[a.col.name]]));
            this.addColumn(t, a.col, true);
            this.log({
              k: 'ddl',
              restore: () => {
                t.cols = t.cols.filter((c) => c.name !== a.col.name);
                t.colMap.delete(a.col.name);
                for (const [r] of before) delete r[a.col.name];
              }
            });
          }
          break;
        case 'set_not_null': {
          const col = t.colMap.get(a.col);
          if (!col) throw new SqlError(`column "${a.col}" does not exist`, '42703');
          for (const r of t.rows) if (r[a.col] === null || r[a.col] === undefined) throw new SqlError(`column "${a.col}" of relation "${t.name}" contains null values`, '23502');
          col.notNull = true;
          break;
        }
        case 'drop_not_null':
          t.colMap.get(a.col)!.notNull = false;
          break;
        case 'set_default':
          t.colMap.get(a.col)!.default = a.e;
          break;
        case 'add_constraint':
          this.addConstraint(t, a.c);
          break;
        case 'drop_constraint': {
          // лише CHECK (міграціям RODIVA більше не потрібно); імена — як у PostgreSQL: таблиця_стовпець_check
          const prev = t.checks;
          if (!prev.some((c) => c.name === a.name)) {
            if (a.ifExists) break;
            throw new SqlError(`constraint "${a.name}" of relation "${t.name}" does not exist`, '42704');
          }
          t.checks = prev.filter((c) => c.name !== a.name);
          this.log({ k: 'ddl', restore: () => { t.checks = prev; } });
          break;
        }
        case 'drop_column': {
          if (!t.colMap.has(a.col)) break;
          // як у PostgreSQL: разом зі стовпцем зникають обмеження, що на нього посилаються (CHECK, FK, UNIQUE)
          const refs = (e: unknown) => JSON.stringify(e).includes(`"c":${JSON.stringify(a.col)}`);
          const prev = { cols: t.cols, checks: t.checks, fks: t.fks, uniques: t.uniques, col: t.colMap.get(a.col)! };
          const values = new Map([...t.rows].map((r) => [r, r[a.col]]));
          t.cols = t.cols.filter((c) => c.name !== a.col);
          t.colMap.delete(a.col);
          t.checks = t.checks.filter((c) => !refs(c.e));
          t.fks = t.fks.filter((f) => !f.cols.includes(a.col));
          t.uniques = t.uniques.filter((u) => !(u.cols ? u.cols.includes(a.col) : refs(u.exprs)) && !(u.where && refs(u.where)));
          for (const r of t.rows) delete r[a.col];
          this.log({
            k: 'ddl',
            restore: () => {
              t.cols = prev.cols;
              t.colMap.set(a.col, prev.col);
              t.checks = prev.checks;
              t.fks = prev.fks;
              t.uniques = prev.uniques;
              for (const [r, v] of values) r[a.col] = v;
            }
          });
          break;
        }
      }
    }
  }

  // ── індекси й обмеження ────────────────────────────────────────────────────
  private uniqueKey(t: Table, u: UniqueDef, row: Row, ctx: Ctx): string | null {
    const scope: Scope = { b: [this.binding(t, t.name, row)], parent: null };
    if (u.where && evalExpr(u.where, scope, ctx) !== true) return null;
    const parts: string[] = [];
    for (const e of u.exprs) {
      const v = e.k === 'col' ? row[e.c] : evalExpr(e, scope, ctx);
      if (v === null || v === undefined) return null; // NULL не порушує унікальність
      parts.push(valueKey(v));
    }
    return parts.join('\u0001');
  }

  private index(t: Table, row: Row): void {
    const ctx = this.ctx([]);
    for (const u of t.uniques) {
      const k = this.uniqueKey(t, u, row, ctx);
      if (k !== null) u.map.set(k, row);
    }
  }

  private unindex(t: Table, row: Row): void {
    const ctx = this.ctx([]);
    for (const u of t.uniques) {
      const k = this.uniqueKey(t, u, row, ctx);
      if (k !== null && u.map.get(k) === row) u.map.delete(k);
    }
  }

  private binding(t: Table, alias: string, row: Row | null): Binding {
    return { alias, rel: { cols: t.cols.map((c) => c.name), colSet: new Set(t.colMap.keys()) }, row };
  }

  private checkOne(t: Table, row: Row, c: { name: string; e: Expr }, ctx: Ctx): void {
    const v = evalExpr(c.e, { b: [this.binding(t, t.name, row)], parent: null }, ctx);
    if (v === false) throw new SqlError(`new row for relation "${t.name}" violates check constraint "${c.name}"`, '23514', c.name);
  }

  private validate(t: Table, row: Row, ctx: Ctx, changed: Set<string> | null): void {
    for (const c of t.cols) {
      if (c.notNull && (row[c.name] === null || row[c.name] === undefined)) {
        throw new SqlError(`null value in column "${c.name}" of relation "${t.name}" violates not-null constraint`, '23502', undefined, c.name);
      }
    }
    for (const c of t.checks) this.checkOne(t, row, c, ctx);
    for (const fk of t.fks) {
      if (changed && !fk.cols.some((c) => changed.has(c))) continue;
      const vals = fk.cols.map((c) => row[c]);
      if (vals.some((v) => v === null || v === undefined)) continue;
      const ref = this.table(fk.refTable);
      if (!this.findRef(ref, fk.refCols, vals)) {
        throw new SqlError(`insert or update on table "${t.name}" violates foreign key constraint "${fk.name}"`, '23503', fk.name, `Key (${fk.cols.join(', ')})=(${vals.join(', ')}) is not present in table "${ref.name}".`);
      }
    }
  }

  private findRef(ref: Table, cols: string[], vals: unknown[]): Row | null {
    const u = ref.uniques.find((x) => x.cols && x.cols.length === cols.length && x.cols.every((c, i) => c === cols[i]) && !x.where);
    if (u) {
      const key = vals.map((v, i) => valueKey(castValue(v, ref.colMap.get(cols[i])!.type))).join('\u0001');
      return u.map.get(key) ?? null;
    }
    for (const r of ref.rows) if (cols.every((c, i) => r[c] !== null && compare(r[c], vals[i]) === 0)) return r;
    return null;
  }

  /** Конфлікт за унікальними обмеженнями (крім самого рядка). */
  private conflictOf(t: Table, row: Row, ctx: Ctx, self: Row | null): { u: UniqueDef; other: Row } | null {
    for (const u of t.uniques) {
      const k = this.uniqueKey(t, u, row, ctx);
      if (k === null) continue;
      const other = u.map.get(k);
      if (other && other !== self) return { u, other };
    }
    return null;
  }

  private uniqueError(t: Table, u: UniqueDef): SqlError {
    return new SqlError(`duplicate key value violates unique constraint "${u.name}"`, '23505', u.name);
  }

  // ── тригери ────────────────────────────────────────────────────────────────
  private fire(t: Table, timing: 'before' | 'after', op: 'insert' | 'update' | 'delete', NEW: Row | null, OLD: Row | null, setCols: Set<string> | null): Row | null {
    let cur = NEW;
    for (const tr of t.triggers) {
      if (tr.timing !== timing) continue;
      const ev = tr.events.find((e) => e.ev === op);
      if (!ev) continue;
      if (ev.cols && setCols && !ev.cols.some((c) => setCols.has(c))) continue;
      const fn = this.triggerFns[tr.fn];
      const sess = this.cur!;
      const res = fn({
        op: op.toUpperCase() as TriggerCall['op'],
        table: t.name,
        NEW: cur,
        OLD,
        exec: (sql, params = []) => this.nested(sql, params, sess)
      });
      if (timing === 'before') {
        if (res === null) return null;
        if (res) cur = res;
      }
    }
    return cur;
  }

  /** SQL з тригера — у тій самій інструкції (відкат разом із нею). */
  private nested(sql: string, params: unknown[], sess: Session): Row[] {
    const stmts = parseSql(sql);
    let rows: Row[] = [];
    for (const st of stmts) rows = this.run(st, params).rows;
    void sess;
    return rows;
  }

  // ── DML ────────────────────────────────────────────────────────────────────
  private withCtes(st: Insert | Update | Delete, ctx: Ctx): Ctx {
    if (!st.with) return ctx;
    const ctes = new Map(ctx.ctes ?? []);
    for (const c of st.with.ctes) {
      if (c.q.k !== 'select') throw new SqlError('CTE зі зміною даних не підтримується', '0A000');
      const r = runSelect(c.q, null, { ...ctx, ctes });
      const cols = c.cols ?? r.cols;
      ctes.set(c.name, makeRelation(cols, r.rows.map((vals) => Object.fromEntries(cols.map((n, i) => [n, vals[i]])))));
    }
    return { ...ctx, ctes };
  }

  private coerce(t: Table, col: Column, v: unknown): unknown {
    if (v === null || v === undefined) return null;
    try {
      return castValue(v, col.type);
    } catch (e) {
      if (e instanceof SqlError) {
        e.message = `${e.message} (column ${t.name}.${col.name})`;
        throw e;
      }
      throw e;
    }
  }

  private defaultFor(col: Column, ctx: Ctx, t: Table): unknown {
    if (col.seq) return col.seq.next++;
    if (!col.default) return null;
    return this.coerce(t, col, evalExpr(col.default, null, ctx));
  }

  private insert(st: Insert, ctx0: Ctx): ExecResult {
    const ctx = this.withCtes(st, ctx0);
    const t = this.table(st.table);
    const target = st.cols ?? t.cols.map((c) => c.name);
    for (const c of target) if (!t.colMap.has(c)) throw new SqlError(`column "${c}" of relation "${t.name}" does not exist`, '42703');
    let source: unknown[][];
    if (st.defaultValues) source = [[]];
    else if (st.values) source = st.values.map((r) => r.map((e) => evalExpr(e, null, ctx)));
    else source = runSelect(st.select!, null, ctx).rows;
    const alias = st.alias ?? t.name;
    const out: Row[] = [];
    let fields: string[] = [];
    let count = 0;
    for (const vals of source) {
      if (!st.defaultValues && vals.length !== target.length) throw new SqlError('INSERT has more expressions than target columns', '42601');
      let row: Row = {};
      for (const col of t.cols) {
        const i = target.indexOf(col.name);
        const v = i >= 0 && !st.defaultValues ? vals[i] : DEFAULT_MARK;
        row[col.name] = v === DEFAULT_MARK ? this.defaultFor(col, ctx, t) : this.coerce(t, col, v);
      }
      const before = this.fire(t, 'before', 'insert', row, null, null);
      if (!before) continue;
      row = before;
      for (const col of t.cols) row[col.name] = this.coerce(t, col, row[col.name]);
      // ON CONFLICT
      const conflict = this.conflictOf(t, row, ctx, null);
      if (conflict) {
        const c = st.conflict;
        const matches =
          c &&
          (!c.target && !c.constraint
            ? true
            : c.constraint
              ? conflict.u.name === c.constraint
              : this.targetMatches(conflict.u, c.target!));
        if (!c || !matches) throw this.uniqueError(t, conflict.u);
        if (c.action === 'nothing') continue;
        const existing = conflict.other;
        const scope: Scope = { b: [this.binding(t, alias, existing), this.binding(t, 'excluded', row)], parent: null };
        if (alias !== t.name) scope.b.push(this.binding(t, t.name, existing));
        if (c.where && evalExpr(c.where, scope, ctx) !== true) continue;
        const updated = this.applyUpdate(t, existing, c.set!, scope, ctx);
        if (updated && st.returning) {
          const r = evalReturning(st.returning, { b: [this.binding(t, alias, updated)], parent: null }, ctx);
          fields = r.names;
          out.push(Object.fromEntries(r.names.map((n, i) => [n, r.vals[i]])));
        }
        if (updated) count++;
        continue;
      }
      this.validate(t, row, ctx, null);
      t.rows.add(row);
      this.index(t, row);
      this.log({ k: 'insert', t, row });
      count++;
      this.fire(t, 'after', 'insert', row, null, null);
      if (st.returning) {
        const r = evalReturning(st.returning, { b: [this.binding(t, alias, row)], parent: null }, ctx);
        fields = r.names;
        out.push(Object.fromEntries(r.names.map((n, i) => [n, r.vals[i]])));
      }
    }
    return { command: 'INSERT', rows: out, fields, rowCount: count };
  }

  private targetMatches(u: UniqueDef, target: string[]): boolean {
    if (u.cols) return u.cols.length === target.length && u.cols.every((c) => target.includes(c));
    const keys = u.exprs.map((e) => (e.k === 'col' ? e.c : JSON.stringify(e)));
    return keys.length === target.length && keys.every((k) => target.includes(k));
  }

  /** Оновити рядок: SET обчислюється щодо старих значень; тригери, обмеження, журнал. */
  private applyUpdate(t: Table, row: Row, set: Array<{ c: string; e: Expr }>, scope: Scope, ctx: Ctx): Row | null {
    let next: Row = { ...row };
    const setCols = new Set<string>();
    for (const s of set) {
      const col = t.colMap.get(s.c);
      if (!col) throw new SqlError(`column "${s.c}" of relation "${t.name}" does not exist`, '42703');
      const v = evalExpr(s.e, scope, ctx);
      next[s.c] = v === DEFAULT_MARK ? this.defaultFor(col, ctx, t) : this.coerce(t, col, v);
      setCols.add(s.c);
    }
    const res = this.fire(t, 'before', 'update', next, cloneRow(row), setCols);
    if (!res) return null;
    next = res;
    for (const col of t.cols) next[col.name] = this.coerce(t, col, next[col.name]);
    const changed = new Set(t.cols.map((c) => c.name).filter((c) => !sameValue(row[c], next[c])));
    this.validate(t, next, ctx, changed);
    const conflict = this.conflictOf(t, next, ctx, row);
    if (conflict) throw this.uniqueError(t, conflict.u);
    // посилання на змінений ключ
    if (changed.size) this.checkReferencedKeyChange(t, row, next, changed);
    const old = cloneRow(row);
    this.unindex(t, row);
    Object.assign(row, next);
    this.index(t, row);
    this.log({ k: 'update', t, row, old });
    this.fire(t, 'after', 'update', row, old, setCols);
    return row;
  }

  private checkReferencedKeyChange(t: Table, row: Row, next: Row, changed: Set<string>): void {
    for (const other of this.tables.values()) {
      for (const fk of other.fks) {
        if (fk.refTable !== t.name || !fk.refCols.some((c) => changed.has(c))) continue;
        const vals = fk.refCols.map((c) => row[c]);
        for (const r of other.rows) {
          if (fk.cols.every((c, i) => r[c] !== null && r[c] !== undefined && compare(r[c], vals[i]) === 0)) {
            throw new SqlError(`update or delete on table "${t.name}" violates foreign key constraint "${fk.name}" on table "${other.name}"`, '23503', fk.name);
          }
        }
      }
    }
    void next;
  }

  private targetRows(t: Table, alias: string, from: import('./ast.js').FromItem[] | undefined, where: Expr | undefined, ctx: Ctx): Array<{ row: Row; scope: Scope }> {
    // цільова таблиця як перший елемент FROM, далі — FROM/USING
    const sel: Select = {
      k: 'select',
      distinct: false,
      cols: [{ e: { k: 'star' } }],
      from: [{ k: 'table', name: t.name, alias }, ...(from ?? [])],
      where
    };
    // використовуємо механізм SELECT, але потрібні самі об’єкти рядків — тому окремий прохід
    const found: Array<{ row: Row; scope: Scope }> = [];
    const seen = new Set<Row>();
    const frames = selectFrames(sel, ctx);
    for (const f of frames) {
      const b = f.find((x) => x.alias === alias)!;
      if (!b.row || seen.has(b.row)) continue;
      seen.add(b.row);
      found.push({ row: b.row, scope: { b: f, parent: null } });
    }
    return found;
  }

  private update(st: Update, ctx0: Ctx): ExecResult {
    const ctx = this.withCtes(st, ctx0);
    const t = this.table(st.table);
    const alias = st.alias ?? t.name;
    const targets = this.targetRows(t, alias, st.from, st.where, ctx);
    const out: Row[] = [];
    let fields: string[] = [];
    let count = 0;
    for (const { row, scope } of targets) {
      const s: Scope = alias !== t.name ? { b: [...scope.b, this.binding(t, t.name, row)], parent: null } : scope;
      const updated = this.applyUpdate(t, row, st.set, s, ctx);
      if (!updated) continue;
      count++;
      if (st.returning) {
        const rs: Scope = { b: scope.b.map((b) => (b.alias === alias ? this.binding(t, alias, updated) : b)), parent: null };
        const r = evalReturning(st.returning, rs, ctx);
        fields = r.names;
        out.push(Object.fromEntries(r.names.map((n, i) => [n, r.vals[i]])));
      }
    }
    return { command: 'UPDATE', rows: out, fields, rowCount: count };
  }

  private delete(st: Delete, ctx0: Ctx): ExecResult {
    const ctx = this.withCtes(st, ctx0);
    const t = this.table(st.table);
    const alias = st.alias ?? t.name;
    const targets = this.targetRows(t, alias, st.using, st.where, ctx);
    const out: Row[] = [];
    let fields: string[] = [];
    let count = 0;
    for (const { row, scope } of targets) {
      if (!t.rows.has(row)) continue;
      const before = this.fire(t, 'before', 'delete', null, cloneRow(row), null);
      void before;
      if (st.returning) {
        const r = evalReturning(st.returning, scope, ctx);
        fields = r.names;
        out.push(Object.fromEntries(r.names.map((n, i) => [n, r.vals[i]])));
      }
      this.removeRow(t, row, ctx);
      count++;
    }
    return { command: 'DELETE', rows: out, fields, rowCount: count };
  }

  private removeRow(t: Table, row: Row, ctx: Ctx): void {
    // зовнішні ключі, що посилаються на цей рядок
    for (const other of this.tables.values()) {
      for (const fk of other.fks) {
        if (fk.refTable !== t.name) continue;
        const vals = fk.refCols.map((c) => row[c]);
        const refs = [...other.rows].filter((r) => fk.cols.every((c, i) => r[c] !== null && r[c] !== undefined && compare(r[c], vals[i]) === 0));
        if (!refs.length) continue;
        if (fk.onDelete === 'cascade') {
          for (const r of refs) {
            if (!other.rows.has(r)) continue;
            this.fire(other, 'before', 'delete', null, cloneRow(r), null);
            this.removeRow(other, r, ctx);
          }
        } else if (fk.onDelete === 'set null') {
          for (const r of refs) this.applyUpdate(other, r, fk.cols.map((c) => ({ c, e: { k: 'lit', v: null } as Expr })), { b: [this.binding(other, other.name, r)], parent: null }, ctx);
        } else {
          throw new SqlError(`update or delete on table "${t.name}" violates foreign key constraint "${fk.name}" on table "${other.name}"`, '23503', fk.name);
        }
      }
    }
    this.unindex(t, row);
    t.rows.delete(row);
    this.log({ k: 'delete', t, row });
    this.fire(t, 'after', 'delete', null, row, null);
  }

  // ── знімок для збереження ──────────────────────────────────────────────────
  snapshot(): SnapshotData {
    const tables: SnapshotData['tables'] = {};
    for (const t of this.tables.values()) {
      tables[t.name] = { seq: Object.fromEntries(t.cols.filter((c) => c.seq).map((c) => [c.name, c.seq!.next])), rows: [...t.rows].map((r) => t.cols.map((c) => r[c.name] ?? null)), cols: t.cols.map((c) => c.name) };
    }
    return { tables };
  }

  /** Відновити рядки (схема вже створена міграціями). */
  restore(data: SnapshotData): void {
    for (const [name, td] of Object.entries(data.tables)) {
      const t = this.tables.get(name);
      if (!t) continue;
      t.rows.clear();
      for (const u of t.uniques) u.map.clear();
      for (const vals of td.rows) {
        const row: Row = {};
        for (const col of t.cols) {
          const i = td.cols.indexOf(col.name);
          row[col.name] = i >= 0 ? vals[i] : col.default ? this.defaultFor(col, this.ctx([]), t) : null;
        }
        t.rows.add(row);
        this.index(t, row);
      }
      for (const [c, next] of Object.entries(td.seq)) {
        const col = t.colMap.get(c);
        if (col?.seq) col.seq.next = next;
      }
    }
  }
}

export interface SnapshotData {
  tables: Record<string, { cols: string[]; rows: unknown[][]; seq: Record<string, number> }>;
}

function cloneRow(r: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) out[k] = cloneValue(v);
  return out;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return compare(a, b) === 0;
}

function toObjects(cols: string[], rows: unknown[][]): Row[] {
  return rows.map((vals) => {
    const o: Row = {};
    cols.forEach((c, i) => (o[c] = vals[i]));
    return o;
  });
}

/** Рамки (зв’язки) для UPDATE/DELETE — без проєкції. */
function selectFrames(sel: Select, ctx: Ctx): Binding[][] {
  return framesForDml(sel, ctx);
}
