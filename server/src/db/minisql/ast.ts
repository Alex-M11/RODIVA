// MiniSQL: синтаксичне дерево.

export interface TypeRef {
  name: string; // нормалізована назва: text, uuid, int, numeric, float8, bool, date, timestamptz, jsonb, json, bytea, interval, …
  array: boolean;
  args?: number[];
  serial?: boolean;
}

export type Expr =
  | { k: 'lit'; v: unknown }
  | { k: 'param'; i: number }
  | { k: 'col'; t?: string; c: string }
  | { k: 'star'; t?: string }
  | { k: 'bin'; op: string; l: Expr; r: Expr }
  | { k: 'un'; op: string; e: Expr }
  | { k: 'isnull'; e: Expr; not: boolean }
  | { k: 'isbool'; e: Expr; v: boolean; not: boolean }
  | { k: 'distinct'; l: Expr; r: Expr; not: boolean }
  | { k: 'between'; e: Expr; lo: Expr; hi: Expr; not: boolean }
  | { k: 'in'; e: Expr; list?: Expr[]; sub?: Select; not: boolean }
  | { k: 'like'; e: Expr; p: Expr; ci: boolean; not: boolean }
  | { k: 'case'; base?: Expr; whens: Array<{ w: Expr; t: Expr }>; els?: Expr }
  | { k: 'cast'; e: Expr; t: TypeRef }
  | { k: 'func'; name: string; args: Expr[]; named?: Record<string, Expr>; distinct?: boolean; star?: boolean; filter?: Expr; order?: OrderItem[] }
  | { k: 'exists'; q: Select }
  | { k: 'subq'; q: Select }
  | { k: 'quant'; op: string; l: Expr; all: boolean; r?: Expr; q?: Select }
  | { k: 'array'; items: Expr[] }
  | { k: 'arrsub'; q: Select }
  | { k: 'typed'; t: TypeRef; v: string }
  | { k: 'idx'; e: Expr; i: Expr };

export interface OrderItem {
  e: Expr;
  desc: boolean;
  nulls?: 'first' | 'last';
}

export interface SelectCol {
  e: Expr;
  alias?: string;
}

export type FromItem =
  | { k: 'table'; name: string; alias?: string }
  | { k: 'sub'; q: Select; alias: string; lateral: boolean; cols?: string[] }
  | { k: 'values'; rows: Expr[][]; alias: string; cols?: string[] }
  | { k: 'join'; type: 'inner' | 'left' | 'right' | 'full' | 'cross'; l: FromItem; r: FromItem; on?: Expr; using?: string[] };

export interface Cte {
  name: string;
  cols?: string[];
  q: Statement;
}

export interface Select {
  k: 'select';
  with?: { recursive: boolean; ctes: Cte[] };
  distinct: boolean;
  distinctOn?: Expr[];
  cols: SelectCol[];
  from: FromItem[];
  where?: Expr;
  groupBy?: Expr[];
  having?: Expr;
  orderBy?: OrderItem[];
  limit?: Expr;
  offset?: Expr;
  setOps?: Array<{ op: 'union' | 'union all' | 'except' | 'intersect'; q: Select }>;
  /** ORDER BY / LIMIT, що стосуються всього UNION */
  values?: Expr[][];
}

export interface Insert {
  k: 'insert';
  with?: { recursive: boolean; ctes: Cte[] };
  table: string;
  alias?: string;
  cols?: string[];
  values?: Expr[][];
  select?: Select;
  defaultValues?: boolean;
  conflict?: { target?: string[]; targetWhere?: Expr; constraint?: string; action: 'nothing' | 'update'; set?: Array<{ c: string; e: Expr }>; where?: Expr };
  returning?: SelectCol[];
}

export interface Update {
  k: 'update';
  with?: { recursive: boolean; ctes: Cte[] };
  table: string;
  alias?: string;
  set: Array<{ c: string; e: Expr }>;
  from?: FromItem[];
  where?: Expr;
  returning?: SelectCol[];
}

export interface Delete {
  k: 'delete';
  with?: { recursive: boolean; ctes: Cte[] };
  table: string;
  alias?: string;
  using?: FromItem[];
  where?: Expr;
  returning?: SelectCol[];
}

export interface ColumnDef {
  name: string;
  type: TypeRef;
  notNull: boolean;
  default?: Expr;
  primaryKey?: boolean;
  unique?: boolean;
  check?: Expr;
  references?: { table: string; col?: string; onDelete?: string };
}

export type TableConstraint =
  | { k: 'pk'; name?: string; cols: string[] }
  | { k: 'unique'; name?: string; cols: string[] }
  | { k: 'check'; name?: string; e: Expr }
  | { k: 'fk'; name?: string; cols: string[]; table: string; refCols?: string[]; onDelete?: string };

export interface CreateTable {
  k: 'create_table';
  name: string;
  ifNotExists: boolean;
  cols: ColumnDef[];
  constraints: TableConstraint[];
}

export interface CreateIndex {
  k: 'create_index';
  name: string;
  table: string;
  unique: boolean;
  exprs: Expr[];
  where?: Expr;
  ifNotExists: boolean;
}

export type AlterAction =
  | { k: 'add_column'; col: ColumnDef; ifNotExists: boolean }
  | { k: 'set_not_null'; col: string }
  | { k: 'drop_not_null'; col: string }
  | { k: 'set_default'; col: string; e?: Expr }
  | { k: 'add_constraint'; c: TableConstraint }
  | { k: 'drop_column'; col: string }
  | { k: 'drop_constraint'; name: string; ifExists: boolean };

export interface AlterTable {
  k: 'alter_table';
  name: string;
  actions: AlterAction[];
}

export interface CreateFunction {
  k: 'create_function';
  name: string;
  body: string;
}

export interface CreateTrigger {
  k: 'create_trigger';
  name: string;
  timing: 'before' | 'after';
  events: Array<{ ev: 'insert' | 'update' | 'delete'; cols?: string[] }>;
  table: string;
  fn: string;
}

export interface CreateView {
  k: 'create_view';
  name: string;
  q: Select;
}

export type Statement =
  | Select
  | Insert
  | Update
  | Delete
  | CreateTable
  | CreateIndex
  | AlterTable
  | CreateFunction
  | CreateTrigger
  | CreateView
  | { k: 'begin' }
  | { k: 'commit' }
  | { k: 'rollback' }
  | { k: 'drop_schema' }
  | { k: 'create_schema' }
  | { k: 'drop_table'; name: string; ifExists: boolean }
  | { k: 'do'; body: string }
  | { k: 'noop'; what: string };
