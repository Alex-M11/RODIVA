// MiniSQL: розбір SQL (підмножина PostgreSQL, яку використовує RODIVA).
import type { AlterAction, ColumnDef, Cte, Delete, Expr, FromItem, Insert, OrderItem, Select, SelectCol, Statement, TableConstraint, TypeRef, Update } from './ast.js';
import { lex, SqlSyntaxError, type Token } from './lexer.js';

const RESERVED = new Set([
  'select', 'from', 'where', 'group', 'having', 'order', 'limit', 'offset', 'union', 'except', 'intersect', 'join', 'inner', 'left', 'right',
  'full', 'cross', 'on', 'using', 'returning', 'for', 'set', 'values', 'when', 'then', 'else', 'end', 'and', 'or', 'not', 'as', 'is', 'in',
  'like', 'ilike', 'between', 'asc', 'desc', 'nulls', 'filter', 'over', 'window', 'lateral', 'natural', 'with', 'into', 'do', 'case', 'outer',
  'similar', 'fetch', 'all', 'distinct', 'null', 'true', 'false', 'collate', 'escape', 'default', 'primary', 'references', 'check', 'unique',
  'constraint', 'array', 'skip', 'nowait', 'of'
]);

const TYPE_ALIASES: Record<string, string> = {
  int: 'int', int4: 'int', integer: 'int', smallint: 'int', int2: 'int', bigint: 'int', int8: 'int', serial: 'int', bigserial: 'int',
  numeric: 'numeric', decimal: 'numeric', real: 'float8', float4: 'float8', float8: 'float8', float: 'float8',
  text: 'text', varchar: 'text', char: 'text', character: 'text', citext: 'text', name: 'text',
  uuid: 'uuid', bool: 'bool', boolean: 'bool', date: 'date', timestamptz: 'timestamptz', timestamp: 'timestamptz',
  jsonb: 'jsonb', json: 'json', bytea: 'bytea', interval: 'interval', time: 'text', regclass: 'text', record: 'record',
  geometry: 'geometry', geography: 'geometry'
};

export class Parser {
  private t: Token[];
  private p = 0;
  constructor(private sql: string) {
    this.t = lex(sql);
  }

  // ── утиліти ────────────────────────────────────────────────────────────────
  private peek(o = 0): Token {
    return this.t[Math.min(this.p + o, this.t.length - 1)];
  }
  private next(): Token {
    return this.t[this.p++];
  }
  private err(msg: string): never {
    const tok = this.peek();
    throw new SqlSyntaxError(`${msg} (біля «${this.sql.slice(tok.pos, tok.pos + 40)}»)`);
  }
  private isKw(v: string, o = 0): boolean {
    const tok = this.peek(o);
    return tok.k === 'ident' && tok.v === v;
  }
  private isOp(v: string, o = 0): boolean {
    const tok = this.peek(o);
    return tok.k === 'op' && tok.v === v;
  }
  private acceptKw(...vs: string[]): boolean {
    for (let i = 0; i < vs.length; i++) if (!this.isKw(vs[i], i)) return false;
    this.p += vs.length;
    return true;
  }
  private expectKw(...vs: string[]): void {
    if (!this.acceptKw(...vs)) this.err(`Очікувалось ${vs.join(' ').toUpperCase()}`);
  }
  private acceptOp(v: string): boolean {
    if (this.isOp(v)) {
      this.p++;
      return true;
    }
    return false;
  }
  private expectOp(v: string): void {
    if (!this.acceptOp(v)) this.err(`Очікувалось «${v}»`);
  }
  private ident(): string {
    const tok = this.next();
    if (tok.k === 'ident' || tok.k === 'qident') return tok.v;
    this.p--;
    return this.err('Очікувався ідентифікатор');
  }
  private identList(): string[] {
    this.expectOp('(');
    const out = [this.ident()];
    while (this.acceptOp(',')) out.push(this.ident());
    this.expectOp(')');
    return out;
  }

  // ── вхід ───────────────────────────────────────────────────────────────────
  parseAll(): Statement[] {
    const out: Statement[] = [];
    while (this.peek().k !== 'eof') {
      if (this.acceptOp(';')) continue;
      out.push(this.statement());
      if (!this.acceptOp(';') && this.peek().k !== 'eof') this.err('Очікувався кінець інструкції');
    }
    return out;
  }

  private statement(): Statement {
    const tok = this.peek();
    if (tok.k === 'op' && tok.v === '(') return this.selectStmt();
    if (tok.k !== 'ident') return this.err('Очікувалась інструкція SQL');
    switch (tok.v) {
      case 'select':
      case 'values':
        return this.selectStmt();
      case 'with':
        return this.withStmt();
      case 'insert':
        return this.insertStmt();
      case 'update':
        return this.updateStmt();
      case 'delete':
        return this.deleteStmt();
      case 'begin':
      case 'start':
        this.p++;
        this.acceptKw('transaction');
        return { k: 'begin' };
      case 'commit':
      case 'end':
        this.p++;
        return { k: 'commit' };
      case 'rollback':
        this.p++;
        return { k: 'rollback' };
      case 'create':
        return this.createStmt();
      case 'alter':
        return this.alterStmt();
      case 'drop':
        return this.dropStmt();
      case 'do': {
        this.p++;
        const body = this.next();
        if (body.k !== 'str') this.err('Очікувалось тіло DO');
        if (this.acceptKw('language')) this.ident();
        return { k: 'do', body: body.v };
      }
      case 'comment':
      case 'set':
      case 'analyze':
      case 'vacuum':
      case 'grant':
      case 'revoke':
        while (this.peek().k !== 'eof' && !this.isOp(';')) this.p++;
        return { k: 'noop', what: tok.v };
      default:
        return this.err(`Непідтримувана інструкція ${tok.v.toUpperCase()}`);
    }
  }

  private withClause(): { recursive: boolean; ctes: Cte[] } {
    this.expectKw('with');
    const recursive = this.acceptKw('recursive');
    const ctes: Cte[] = [];
    do {
      const name = this.ident();
      const cols = this.isOp('(') ? this.identList() : undefined;
      this.expectKw('as');
      this.acceptKw('materialized');
      this.acceptKw('not', 'materialized');
      this.expectOp('(');
      const q = this.innerStatement();
      this.expectOp(')');
      ctes.push({ name, cols, q });
    } while (this.acceptOp(','));
    return { recursive, ctes };
  }

  private innerStatement(): Statement {
    if (this.isKw('insert')) return this.insertStmt();
    if (this.isKw('update')) return this.updateStmt();
    if (this.isKw('delete')) return this.deleteStmt();
    return this.selectStmt();
  }

  private withStmt(): Statement {
    const w = this.withClause();
    const st = this.innerStatement() as Select | Insert | Update | Delete;
    st.with = w;
    return st;
  }

  // ── SELECT ─────────────────────────────────────────────────────────────────
  selectStmt(): Select {
    if (this.isKw('with')) {
      const w = this.withClause();
      const s = this.selectStmt();
      s.with = w;
      return s;
    }
    let first = this.selectCore();
    const setOps: Select['setOps'] = [];
    for (;;) {
      let op: 'union' | 'union all' | 'except' | 'intersect' | null = null;
      if (this.acceptKw('union')) op = this.acceptKw('all') ? 'union all' : (this.acceptKw('distinct'), 'union');
      else if (this.acceptKw('except')) op = (this.acceptKw('all'), 'except');
      else if (this.acceptKw('intersect')) op = (this.acceptKw('all'), 'intersect');
      if (!op) break;
      setOps.push({ op, q: this.selectCore() });
    }
    if (setOps.length) {
      first = { k: 'select', distinct: false, cols: [{ e: { k: 'star' } }], from: [{ k: 'sub', q: { ...first, setOps }, alias: '__u', lateral: false }] };
    }
    this.tail(first);
    return first;
  }

  /** ORDER BY / LIMIT / OFFSET / FOR UPDATE */
  private tail(s: Select): void {
    if (this.acceptKw('order', 'by')) s.orderBy = this.orderList();
    for (;;) {
      if (this.acceptKw('limit')) {
        if (this.acceptKw('all')) continue;
        s.limit = this.expr();
      } else if (this.acceptKw('offset')) {
        s.offset = this.expr();
        this.acceptKw('rows') || this.acceptKw('row');
      } else break;
    }
    while (this.acceptKw('for')) {
      this.acceptKw('no', 'key');
      if (!(this.acceptKw('update') || this.acceptKw('share'))) this.err('Очікувалось FOR UPDATE');
      if (this.acceptKw('of')) {
        this.ident();
        while (this.acceptOp(',')) this.ident();
      }
      this.acceptKw('skip', 'locked') || this.acceptKw('nowait');
    }
  }

  private selectCore(): Select {
    if (this.acceptOp('(')) {
      const s = this.selectStmt();
      this.expectOp(')');
      return s;
    }
    if (this.acceptKw('values')) {
      const rows = this.valuesRows();
      return { k: 'select', distinct: false, cols: [], from: [], values: rows };
    }
    this.expectKw('select');
    const s: Select = { k: 'select', distinct: false, cols: [], from: [] };
    if (this.acceptKw('distinct')) {
      s.distinct = true;
      if (this.acceptKw('on')) {
        this.expectOp('(');
        s.distinctOn = [this.expr()];
        while (this.acceptOp(',')) s.distinctOn.push(this.expr());
        this.expectOp(')');
        s.distinct = false;
      }
    } else this.acceptKw('all');
    s.cols = this.selectList();
    if (this.acceptKw('from')) s.from = this.fromList();
    if (this.acceptKw('where')) s.where = this.expr();
    if (this.acceptKw('group', 'by')) {
      s.groupBy = [this.expr()];
      while (this.acceptOp(',')) s.groupBy.push(this.expr());
    }
    if (this.acceptKw('having')) s.having = this.expr();
    return s;
  }

  private valuesRows(): Expr[][] {
    const rows: Expr[][] = [];
    do {
      this.expectOp('(');
      const row = [this.valueExpr()];
      while (this.acceptOp(',')) row.push(this.valueExpr());
      this.expectOp(')');
      rows.push(row);
    } while (this.acceptOp(','));
    return rows;
  }

  private valueExpr(): Expr {
    if (this.acceptKw('default')) return { k: 'lit', v: DEFAULT_MARK };
    return this.expr();
  }

  private selectList(): SelectCol[] {
    const out: SelectCol[] = [];
    do {
      if (this.isOp('*')) {
        this.p++;
        out.push({ e: { k: 'star' } });
        continue;
      }
      const e = this.expr();
      let alias: string | undefined;
      if (this.acceptKw('as')) alias = this.ident();
      else if ((this.peek().k === 'ident' && !RESERVED.has(this.peek().v)) || this.peek().k === 'qident') alias = this.ident();
      out.push({ e, alias });
    } while (this.acceptOp(','));
    return out;
  }

  private orderList(): OrderItem[] {
    const out: OrderItem[] = [];
    do {
      const e = this.expr();
      let desc = false;
      if (this.acceptKw('desc')) desc = true;
      else this.acceptKw('asc');
      let nulls: 'first' | 'last' | undefined;
      if (this.acceptKw('nulls')) nulls = this.acceptKw('first') ? 'first' : (this.expectKw('last'), 'last');
      out.push({ e, desc, nulls });
    } while (this.acceptOp(','));
    return out;
  }

  private fromList(): FromItem[] {
    const out = [this.joined()];
    while (this.acceptOp(',')) out.push(this.joined());
    return out;
  }

  private joined(): FromItem {
    let left = this.fromItem();
    for (;;) {
      let type: 'inner' | 'left' | 'right' | 'full' | 'cross' | null = null;
      if (this.acceptKw('join') || this.acceptKw('inner', 'join')) type = 'inner';
      else if (this.acceptKw('left', 'join') || this.acceptKw('left', 'outer', 'join')) type = 'left';
      else if (this.acceptKw('right', 'join') || this.acceptKw('right', 'outer', 'join')) type = 'right';
      else if (this.acceptKw('full', 'join') || this.acceptKw('full', 'outer', 'join')) type = 'full';
      else if (this.acceptKw('cross', 'join')) type = 'cross';
      if (!type) break;
      const right = this.fromItem();
      const j: FromItem = { k: 'join', type, l: left, r: right };
      if (type !== 'cross') {
        if (this.acceptKw('on')) j.on = this.expr();
        else if (this.acceptKw('using')) j.using = this.identList();
        else this.err('Очікувалось ON');
      }
      left = j;
    }
    return left;
  }

  private alias(): string | undefined {
    if (this.acceptKw('as')) return this.ident();
    const tok = this.peek();
    if ((tok.k === 'ident' && !RESERVED.has(tok.v)) || tok.k === 'qident') return this.ident();
    return undefined;
  }

  private fromItem(): FromItem {
    const lateral = this.acceptKw('lateral');
    if (this.acceptOp('(')) {
      if (this.isKw('values')) {
        this.p++;
        const rows = this.valuesRows();
        this.expectOp(')');
        const alias = this.alias() ?? '__values';
        const cols = this.isOp('(') ? this.identList() : undefined;
        return { k: 'values', rows, alias, cols };
      }
      if (this.isKw('select') || this.isKw('with') || this.isOp('(')) {
        const q = this.selectStmt();
        this.expectOp(')');
        const alias = this.alias() ?? '__sub';
        const cols = this.isOp('(') ? this.identList() : undefined;
        return { k: 'sub', q, alias, lateral, cols };
      }
      const inner = this.joined();
      this.expectOp(')');
      return inner;
    }
    let name = this.ident();
    if (this.acceptOp('.')) name = `${name}.${this.ident()}`;
    if (name.startsWith('public.')) name = name.slice(7);
    return { k: 'table', name, alias: this.alias() };
  }

  // ── INSERT / UPDATE / DELETE ───────────────────────────────────────────────
  private insertStmt(): Insert {
    this.expectKw('insert');
    this.expectKw('into');
    let table = this.ident();
    if (this.acceptOp('.')) table = this.ident();
    const ins: Insert = { k: 'insert', table };
    if (this.acceptKw('as')) ins.alias = this.ident();
    if (this.isOp('(') && !(this.peek(1).k === 'ident' && (this.peek(1).v === 'select' || this.peek(1).v === 'with'))) ins.cols = this.identList();
    if (this.acceptKw('default', 'values')) ins.defaultValues = true;
    else if (this.acceptKw('values')) ins.values = this.valuesRows();
    else ins.select = this.selectStmt();
    if (this.acceptKw('on', 'conflict')) {
      const c: NonNullable<Insert['conflict']> = { action: 'nothing' };
      if (this.isOp('(')) {
        this.expectOp('(');
        c.target = [];
        do {
          const e = this.expr();
          c.target.push(e.k === 'col' ? e.c : exprKey(e));
        } while (this.acceptOp(','));
        this.expectOp(')');
        if (this.acceptKw('where')) c.targetWhere = this.expr();
      } else if (this.acceptKw('on', 'constraint')) c.constraint = this.ident();
      this.expectKw('do');
      if (this.acceptKw('nothing')) c.action = 'nothing';
      else {
        this.expectKw('update');
        this.expectKw('set');
        c.action = 'update';
        c.set = this.setList();
        if (this.acceptKw('where')) c.where = this.expr();
      }
      ins.conflict = c;
    }
    if (this.acceptKw('returning')) ins.returning = this.selectList();
    return ins;
  }

  private setList(): Array<{ c: string; e: Expr }> {
    const out: Array<{ c: string; e: Expr }> = [];
    do {
      if (this.isOp('(')) {
        const cols = this.identList();
        this.expectOp('=');
        this.expectOp('(');
        const vals = [this.valueExpr()];
        while (this.acceptOp(',')) vals.push(this.valueExpr());
        this.expectOp(')');
        cols.forEach((c, i) => out.push({ c, e: vals[i] }));
        continue;
      }
      let c = this.ident();
      if (this.acceptOp('.')) c = this.ident();
      this.expectOp('=');
      out.push({ c, e: this.valueExpr() });
    } while (this.acceptOp(','));
    return out;
  }

  private updateStmt(): Update {
    this.expectKw('update');
    this.acceptKw('only');
    let table = this.ident();
    if (this.acceptOp('.')) table = this.ident();
    const alias = this.isKw('set') ? undefined : this.alias();
    this.expectKw('set');
    const up: Update = { k: 'update', table, alias, set: this.setList() };
    if (this.acceptKw('from')) up.from = this.fromList();
    if (this.acceptKw('where')) up.where = this.expr();
    if (this.acceptKw('returning')) up.returning = this.selectList();
    return up;
  }

  private deleteStmt(): Delete {
    this.expectKw('delete');
    this.expectKw('from');
    let table = this.ident();
    if (this.acceptOp('.')) table = this.ident();
    const del: Delete = { k: 'delete', table, alias: this.isKw('where') || this.isKw('using') || this.isKw('returning') ? undefined : this.alias() };
    if (this.acceptKw('using')) del.using = this.fromList();
    if (this.acceptKw('where')) del.where = this.expr();
    if (this.acceptKw('returning')) del.returning = this.selectList();
    return del;
  }

  // ── DDL ────────────────────────────────────────────────────────────────────
  private createStmt(): Statement {
    this.expectKw('create');
    this.acceptKw('or', 'replace');
    if (this.acceptKw('schema')) {
      this.acceptKw('if', 'not', 'exists');
      this.ident();
      return { k: 'create_schema' };
    }
    if (this.acceptKw('table')) {
      const ifNotExists = this.acceptKw('if', 'not', 'exists');
      let name = this.ident();
      if (this.acceptOp('.')) name = this.ident();
      return this.tableBody(name, ifNotExists);
    }
    const unique = this.acceptKw('unique');
    if (this.acceptKw('index')) {
      this.acceptKw('concurrently');
      const ifNotExists = this.acceptKw('if', 'not', 'exists');
      const name = this.ident();
      this.expectKw('on');
      let table = this.ident();
      if (this.acceptOp('.')) table = this.ident();
      if (this.acceptKw('using')) this.ident();
      this.expectOp('(');
      const exprs: Expr[] = [];
      do {
        exprs.push(this.expr());
        this.acceptKw('desc') || this.acceptKw('asc');
        if (this.acceptKw('nulls')) this.acceptKw('first') || this.acceptKw('last');
      } while (this.acceptOp(','));
      this.expectOp(')');
      const where = this.acceptKw('where') ? this.expr() : undefined;
      return { k: 'create_index', name, table, unique, exprs, where, ifNotExists };
    }
    if (this.acceptKw('function')) {
      const name = this.ident();
      this.expectOp('(');
      while (!this.acceptOp(')')) this.p++;
      this.expectKw('returns');
      this.ident();
      let body = '';
      while (this.peek().k !== 'eof' && !this.isOp(';')) {
        const tok = this.next();
        if (tok.k === 'str' && !body) body = tok.v;
      }
      return { k: 'create_function', name, body };
    }
    const constraint = this.acceptKw('constraint');
    if (this.acceptKw('trigger')) {
      const name = this.ident();
      const timing = this.acceptKw('before') ? 'before' : (this.expectKw('after'), 'after');
      const events: Array<{ ev: 'insert' | 'update' | 'delete'; cols?: string[] }> = [];
      do {
        const ev = this.ident() as 'insert' | 'update' | 'delete';
        let cols: string[] | undefined;
        if (ev === 'update' && this.acceptKw('of')) {
          cols = [this.ident()];
          while (this.acceptOp(',')) cols.push(this.ident());
        }
        events.push({ ev, cols });
      } while (this.acceptKw('or'));
      this.expectKw('on');
      const table = this.ident();
      if (constraint) {
        this.acceptKw('deferrable') || this.acceptKw('not', 'deferrable');
        if (this.acceptKw('initially')) this.acceptKw('immediate') || this.acceptKw('deferred');
      }
      this.expectKw('for');
      this.acceptKw('each');
      this.ident();
      this.expectKw('execute');
      this.acceptKw('function') || this.acceptKw('procedure');
      const fn = this.ident();
      this.expectOp('(');
      this.expectOp(')');
      return { k: 'create_trigger', name, timing, events, table, fn };
    }
    if (this.acceptKw('view')) {
      const name = this.ident();
      this.expectKw('as');
      return { k: 'create_view', name, q: this.selectStmt() };
    }
    if (this.acceptKw('extension')) {
      while (this.peek().k !== 'eof' && !this.isOp(';')) this.p++;
      return { k: 'noop', what: 'extension' };
    }
    return this.err('Непідтримувана інструкція CREATE');
  }

  private tableBody(name: string, ifNotExists: boolean): Statement {
    this.expectOp('(');
    const cols: ColumnDef[] = [];
    const constraints: TableConstraint[] = [];
    do {
      if (this.isKw('constraint') || this.isKw('primary') || this.isKw('unique') || this.isKw('check') || this.isKw('foreign')) {
        constraints.push(this.tableConstraint());
      } else cols.push(this.columnDef());
    } while (this.acceptOp(','));
    this.expectOp(')');
    return { k: 'create_table', name, ifNotExists, cols, constraints };
  }

  private tableConstraint(): TableConstraint {
    const name = this.acceptKw('constraint') ? this.ident() : undefined;
    if (this.acceptKw('primary', 'key')) return { k: 'pk', name, cols: this.identList() };
    if (this.acceptKw('unique')) return { k: 'unique', name, cols: this.identList() };
    if (this.acceptKw('check')) {
      this.expectOp('(');
      const e = this.expr();
      this.expectOp(')');
      return { k: 'check', name, e };
    }
    if (this.acceptKw('foreign', 'key')) {
      const cols = this.identList();
      this.expectKw('references');
      const table = this.ident();
      const refCols = this.isOp('(') ? this.identList() : undefined;
      const onDelete = this.refActions();
      return { k: 'fk', name, cols, table, refCols, onDelete };
    }
    return this.err('Непідтримане обмеження таблиці');
  }

  private refActions(): string | undefined {
    let onDelete: string | undefined;
    while (this.acceptKw('on')) {
      const ev = this.ident();
      let action: string;
      if (this.acceptKw('cascade')) action = 'cascade';
      else if (this.acceptKw('set', 'null')) action = 'set null';
      else if (this.acceptKw('set', 'default')) action = 'set default';
      else if (this.acceptKw('restrict')) action = 'restrict';
      else if (this.acceptKw('no', 'action')) action = 'no action';
      else return this.err('Непідтримана дія FOREIGN KEY');
      if (ev === 'delete') onDelete = action;
    }
    this.acceptKw('deferrable');
    if (this.acceptKw('initially')) this.acceptKw('deferred') || this.acceptKw('immediate');
    return onDelete;
  }

  private columnDef(): ColumnDef {
    const name = this.ident();
    const type = this.typeRef();
    const col: ColumnDef = { name, type, notNull: false };
    for (;;) {
      if (this.acceptKw('not', 'null')) col.notNull = true;
      else if (this.acceptKw('null')) col.notNull = false;
      else if (this.acceptKw('default')) col.default = this.expr(3);
      else if (this.acceptKw('primary', 'key')) {
        col.primaryKey = true;
        col.notNull = true;
      } else if (this.acceptKw('unique')) col.unique = true;
      else if (this.acceptKw('check')) {
        this.expectOp('(');
        const e = this.expr();
        col.check = col.check ? { k: 'bin', op: 'and', l: col.check, r: e } : e;
        this.expectOp(')');
      } else if (this.acceptKw('references')) {
        const table = this.ident();
        let refCol: string | undefined;
        if (this.acceptOp('(')) {
          refCol = this.ident();
          this.expectOp(')');
        }
        col.references = { table, col: refCol, onDelete: this.refActions() };
      } else if (this.acceptKw('constraint')) this.ident();
      else if (this.acceptKw('generated')) this.err('GENERATED не підтримується');
      else break;
    }
    return col;
  }

  typeRef(): TypeRef {
    let raw = this.ident();
    if (raw === 'double') {
      this.expectKw('precision');
      raw = 'float8';
    } else if (raw === 'character' && this.acceptKw('varying')) raw = 'varchar';
    else if (raw === 'timestamp' || raw === 'time') {
      if (this.acceptOp('(')) {
        this.next();
        this.expectOp(')');
      }
      if (this.acceptKw('with', 'time', 'zone')) raw = raw === 'timestamp' ? 'timestamptz' : 'time';
      else if (this.acceptKw('without', 'time', 'zone')) raw = raw === 'timestamp' ? 'timestamptz' : 'time';
    }
    const name = TYPE_ALIASES[raw];
    if (!name) this.err(`Невідомий тип ${raw}`);
    const serial = raw === 'serial' || raw === 'bigserial';
    let args: number[] | undefined;
    if (this.isOp('(')) {
      this.p++;
      args = [];
      do {
        const tok = this.next();
        if (tok.k === 'num') args.push(Number(tok.v));
      } while (this.acceptOp(','));
      this.expectOp(')');
    }
    let array = false;
    while (this.isOp('[')) {
      this.p++;
      this.expectOp(']');
      array = true;
    }
    return serial ? { name, array, args, serial } : { name, array, args };
  }

  private alterStmt(): Statement {
    this.expectKw('alter');
    this.expectKw('table');
    this.acceptKw('if', 'exists');
    this.acceptKw('only');
    let name = this.ident();
    if (this.acceptOp('.')) name = this.ident();
    const actions: AlterAction[] = [];
    do {
      if (this.acceptKw('add')) {
        if (this.isKw('constraint') || this.isKw('primary') || this.isKw('unique') || this.isKw('check') || this.isKw('foreign')) {
          actions.push({ k: 'add_constraint', c: this.tableConstraint() });
        } else {
          this.acceptKw('column');
          const ifNotExists = this.acceptKw('if', 'not', 'exists');
          actions.push({ k: 'add_column', col: this.columnDef(), ifNotExists });
        }
      } else if (this.acceptKw('alter')) {
        this.acceptKw('column');
        const col = this.ident();
        if (this.acceptKw('set', 'not', 'null')) actions.push({ k: 'set_not_null', col });
        else if (this.acceptKw('drop', 'not', 'null')) actions.push({ k: 'drop_not_null', col });
        else if (this.acceptKw('set', 'default')) actions.push({ k: 'set_default', col, e: this.expr() });
        else if (this.acceptKw('drop', 'default')) actions.push({ k: 'set_default', col });
        else this.err('Непідтримана зміна стовпця');
      } else if (this.acceptKw('drop', 'constraint')) {
        const ifExists = this.acceptKw('if', 'exists');
        actions.push({ k: 'drop_constraint', name: this.ident(), ifExists });
      } else if (this.acceptKw('drop')) {
        this.acceptKw('column');
        this.acceptKw('if', 'exists');
        actions.push({ k: 'drop_column', col: this.ident() });
      } else this.err('Непідтримана дія ALTER TABLE');
    } while (this.acceptOp(','));
    return { k: 'alter_table', name, actions };
  }

  private dropStmt(): Statement {
    this.expectKw('drop');
    if (this.acceptKw('schema')) {
      this.acceptKw('if', 'exists');
      this.ident();
      this.acceptKw('cascade');
      return { k: 'drop_schema' };
    }
    if (this.acceptKw('table')) {
      const ifExists = this.acceptKw('if', 'exists');
      const name = this.ident();
      this.acceptKw('cascade');
      return { k: 'drop_table', name, ifExists };
    }
    while (this.peek().k !== 'eof' && !this.isOp(';')) this.p++;
    return { k: 'noop', what: 'drop' };
  }

  // ── Вирази (пріоритети PostgreSQL) ─────────────────────────────────────────
  /** level: 0 — повний вираз; 3 — без AND/OR/NOT і порівнянь (для DEFAULT) */
  expr(level = 0): Expr {
    return level >= 3 ? this.addExpr() : this.orExpr();
  }

  private orExpr(): Expr {
    let l = this.andExpr();
    while (this.acceptKw('or')) l = { k: 'bin', op: 'or', l, r: this.andExpr() };
    return l;
  }

  private andExpr(): Expr {
    let l = this.notExpr();
    while (this.acceptKw('and')) l = { k: 'bin', op: 'and', l, r: this.notExpr() };
    return l;
  }

  private notExpr(): Expr {
    if (this.acceptKw('not')) return { k: 'un', op: 'not', e: this.notExpr() };
    return this.isExpr();
  }

  private isExpr(): Expr {
    let e = this.cmpExpr();
    for (;;) {
      if (this.isKw('is')) {
        this.p++;
        const not = this.acceptKw('not');
        if (this.acceptKw('null')) e = { k: 'isnull', e, not };
        else if (this.acceptKw('true')) e = { k: 'isbool', e, v: true, not };
        else if (this.acceptKw('false')) e = { k: 'isbool', e, v: false, not };
        else if (this.acceptKw('distinct', 'from')) e = { k: 'distinct', l: e, r: this.cmpExpr(), not };
        else this.err('Очікувалось IS [NOT] NULL');
      } else if (this.acceptKw('isnull')) e = { k: 'isnull', e, not: false };
      else if (this.acceptKw('notnull')) e = { k: 'isnull', e, not: true };
      else break;
    }
    return e;
  }

  private cmpExpr(): Expr {
    let l = this.predExpr();
    for (;;) {
      const tok = this.peek();
      if (tok.k === 'op' && ['=', '<>', '!=', '<', '>', '<=', '>='].includes(tok.v)) {
        this.p++;
        const op = tok.v === '!=' ? '<>' : tok.v;
        if (this.isKw('any') || this.isKw('some') || this.isKw('all')) {
          const all = this.next().v === 'all';
          this.expectOp('(');
          if (this.isKw('select') || this.isKw('with')) {
            const q = this.selectStmt();
            this.expectOp(')');
            l = { k: 'quant', op, l, all, q };
          } else {
            const r = this.expr();
            this.expectOp(')');
            l = { k: 'quant', op, l, all, r };
          }
          continue;
        }
        l = { k: 'bin', op, l, r: this.predExpr() };
      } else break;
    }
    return l;
  }

  private predExpr(): Expr {
    const e = this.otherOpExpr();
    const not = this.isKw('not') && (this.isKw('in', 1) || this.isKw('like', 1) || this.isKw('ilike', 1) || this.isKw('between', 1) || this.isKw('similar', 1));
    if (not) this.p++;
    if (this.acceptKw('in')) {
      this.expectOp('(');
      if (this.isKw('select') || this.isKw('with')) {
        const sub = this.selectStmt();
        this.expectOp(')');
        return { k: 'in', e, sub, not };
      }
      const list = [this.expr()];
      while (this.acceptOp(',')) list.push(this.expr());
      this.expectOp(')');
      return { k: 'in', e, list, not };
    }
    if (this.acceptKw('like') || this.acceptKw('ilike')) {
      const ci = this.t[this.p - 1].v === 'ilike';
      return { k: 'like', e, p: this.otherOpExpr(), ci, not };
    }
    if (this.acceptKw('between')) {
      this.acceptKw('symmetric');
      const lo = this.otherOpExpr();
      this.expectKw('and');
      const hi = this.otherOpExpr();
      return { k: 'between', e, lo, hi, not };
    }
    if (not) this.err('Очікувалось IN/LIKE/BETWEEN');
    return e;
  }

  private otherOpExpr(): Expr {
    let l = this.addExpr();
    for (;;) {
      const tok = this.peek();
      if (tok.k === 'op' && ['||', '->', '->>', '#>', '#>>', '@>', '<@', '~', '~*', '!~', '!~*', '?', '?|', '?&', '&&'].includes(tok.v)) {
        this.p++;
        l = { k: 'bin', op: tok.v, l, r: this.addExpr() };
      } else break;
    }
    return l;
  }

  private addExpr(): Expr {
    let l = this.mulExpr();
    for (;;) {
      if (this.isOp('+') || this.isOp('-')) {
        const op = this.next().v;
        l = { k: 'bin', op, l, r: this.mulExpr() };
      } else break;
    }
    return l;
  }

  private mulExpr(): Expr {
    let l = this.unaryExpr();
    for (;;) {
      if (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
        const op = this.next().v;
        l = { k: 'bin', op, l, r: this.unaryExpr() };
      } else break;
    }
    return l;
  }

  private unaryExpr(): Expr {
    if (this.acceptOp('-')) {
      const e = this.unaryExpr();
      if (e.k === 'lit' && typeof e.v === 'number') return { k: 'lit', v: -e.v };
      return { k: 'un', op: '-', e };
    }
    if (this.acceptOp('+')) return this.unaryExpr();
    return this.postfix(this.primary());
  }

  private postfix(e: Expr): Expr {
    for (;;) {
      if (this.acceptOp('::')) e = { k: 'cast', e, t: this.typeRef() };
      else if (this.isOp('[')) {
        this.p++;
        const i = this.expr();
        this.expectOp(']');
        e = { k: 'idx', e, i };
      } else if (this.isKw('at') && this.isKw('time', 1)) {
        this.p += 2;
        this.expectKw('zone');
        e = { k: 'func', name: '__at_time_zone', args: [e, this.primary()] };
      } else break;
    }
    return e;
  }

  private primary(): Expr {
    const tok = this.next();
    switch (tok.k) {
      case 'num':
        return { k: 'lit', v: Number(tok.v) };
      case 'str':
        return { k: 'lit', v: tok.v };
      case 'param':
        return { k: 'param', i: Number(tok.v) };
      case 'op':
        if (tok.v === '(') {
          if (this.isKw('select') || this.isKw('with')) {
            const q = this.selectStmt();
            this.expectOp(')');
            return { k: 'subq', q };
          }
          const e = this.expr();
          if (this.acceptOp(',')) {
            const items = [e, this.expr()];
            while (this.acceptOp(',')) items.push(this.expr());
            this.expectOp(')');
            return { k: 'func', name: 'row', args: items };
          }
          this.expectOp(')');
          return e;
        }
        if (tok.v === '*') return { k: 'star' };
        break;
      case 'qident':
        return this.identTail(tok.v);
      case 'ident':
        return this.identExpr(tok.v);
    }
    this.p--;
    return this.err('Очікувався вираз');
  }

  private identExpr(v: string): Expr {
    switch (v) {
      case 'null':
        return { k: 'lit', v: null };
      case 'true':
        return { k: 'lit', v: true };
      case 'false':
        return { k: 'lit', v: false };
      case 'case':
        return this.caseExpr();
      case 'exists': {
        this.expectOp('(');
        const q = this.selectStmt();
        this.expectOp(')');
        return { k: 'exists', q };
      }
      case 'cast': {
        this.expectOp('(');
        const e = this.expr();
        this.expectKw('as');
        const t = this.typeRef();
        this.expectOp(')');
        return { k: 'cast', e, t };
      }
      case 'array': {
        if (this.acceptOp('[')) {
          const items: Expr[] = [];
          if (!this.isOp(']')) {
            items.push(this.expr());
            while (this.acceptOp(',')) items.push(this.expr());
          }
          this.expectOp(']');
          return { k: 'array', items };
        }
        this.expectOp('(');
        const q = this.selectStmt();
        this.expectOp(')');
        return { k: 'arrsub', q };
      }
      case 'interval':
        if (this.peek().k === 'str') return { k: 'typed', t: { name: 'interval', array: false }, v: this.next().v };
        break;
      case 'date':
      case 'timestamptz':
      case 'timestamp':
        if (this.peek().k === 'str') return { k: 'typed', t: { name: v === 'date' ? 'date' : 'timestamptz', array: false }, v: this.next().v };
        break;
      case 'current_timestamp':
      case 'localtimestamp':
        return { k: 'func', name: 'now', args: [] };
      case 'current_date':
        return { k: 'cast', e: { k: 'func', name: 'now', args: [] }, t: { name: 'date', array: false } };
    }
    return this.identTail(v);
  }

  private identTail(v: string): Expr {
    // функція
    if (this.isOp('(')) {
      this.p++;
      return this.funcCall(v);
    }
    if (this.acceptOp('.')) {
      if (this.acceptOp('*')) return { k: 'star', t: v };
      const c = this.ident();
      if (this.isOp('(')) {
        this.p++;
        return this.funcCall(c); // схема.функція(…)
      }
      return { k: 'col', t: v, c };
    }
    return { k: 'col', c: v };
  }

  private funcCall(name: string): Expr {
    const f: Extract<Expr, { k: 'func' }> = { k: 'func', name, args: [] };
    if (this.acceptOp(')')) return this.funcTail(f);
    if (this.acceptOp('*')) {
      f.star = true;
      this.expectOp(')');
      return this.funcTail(f);
    }
    if (this.acceptKw('distinct')) f.distinct = true;
    do {
      // іменований аргумент: make_interval(days => $1)
      if (this.peek().k === 'ident' && this.isOp('=>', 1)) {
        const key = this.next().v;
        this.p++;
        f.named = f.named ?? {};
        f.named[key] = this.expr();
        continue;
      }
      f.args.push(this.expr());
    } while (this.acceptOp(','));
    if (this.acceptKw('order', 'by')) f.order = this.orderList();
    this.expectOp(')');
    return this.funcTail(f);
  }

  private funcTail(f: Extract<Expr, { k: 'func' }>): Expr {
    if (this.acceptKw('filter')) {
      this.expectOp('(');
      this.expectKw('where');
      f.filter = this.expr();
      this.expectOp(')');
    }
    if (this.isKw('over')) this.err('Віконні функції не підтримуються');
    return f;
  }

  private caseExpr(): Expr {
    let base: Expr | undefined;
    if (!this.isKw('when')) base = this.expr();
    const whens: Array<{ w: Expr; t: Expr }> = [];
    while (this.acceptKw('when')) {
      const w = this.expr();
      this.expectKw('then');
      whens.push({ w, t: this.expr() });
    }
    const els = this.acceptKw('else') ? this.expr() : undefined;
    this.expectKw('end');
    return { k: 'case', base, whens, els };
  }
}

export const DEFAULT_MARK = Symbol('DEFAULT');

/** Стабільний ключ виразу (для ON CONFLICT за виразним індексом). */
export function exprKey(e: Expr): string {
  return JSON.stringify(e);
}

const cache = new Map<string, Statement[]>();
export function parseSql(sql: string): Statement[] {
  let st = cache.get(sql);
  if (!st) {
    st = new Parser(sql).parseAll();
    if (cache.size > 5000) cache.clear();
    cache.set(sql, st);
  }
  return st;
}
