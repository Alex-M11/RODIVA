// MiniSQL: тригери міграцій RODIVA, переписані з PL/pgSQL на JavaScript (та сама поведінка).
import type { Row } from './eval.js';
import type { TriggerFn } from './engine.js';
import { compare, SqlError } from './values.js';

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

function distinct(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined) return !(b === null || b === undefined);
  if (b === null || b === undefined) return true;
  return compare(a, b) !== 0;
}

/** Порівняння значень стовпців, зокрема JSON-об’єктів і масивів (як to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)). */
function distinctDeep(a: unknown, b: unknown): boolean {
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !(a instanceof Date) && !(b instanceof Date) && !(a instanceof Uint8Array)) {
    return JSON.stringify(a) !== JSON.stringify(b);
  }
  return distinct(a, b);
}

export const TRIGGERS: Record<string, TriggerFn> = {
  // міграція 013: у факті змінюється лише перевірка (статус, хто/коли, коментар), решта — новим записом
  operations_fact_guard: ({ NEW, OLD }) => {
    if (OLD!.kind === 'fact') {
      const allowed = new Set(['status', 'verified_by', 'verified_at', 'verify_note', 'updated_at', 'version']);
      const keys = new Set([...Object.keys(NEW!), ...Object.keys(OLD!)]);
      if ([...keys].some((k) => !allowed.has(k) && distinctDeep(NEW![k], OLD![k]))) {
        throw new SqlError('Факт операції не можна змінювати — додайте виправлення новим записом', 'P0001');
      }
    }
    return NEW;
  },

  registry_edition_guard: ({ op, NEW, OLD }) => {
    if (op === 'DELETE') {
      if (OLD!.status === 'published' || OLD!.status === 'retired') throw new SqlError('Опубліковану редакцію реєстру не можна видалити', 'P0001');
      return OLD;
    }
    if (OLD!.status === 'published' && NEW!.status !== 'published' && NEW!.status !== 'retired') {
      throw new SqlError('Опубліковану редакцію реєстру не можна повернути в чернетку — створіть нову редакцію', 'P0001');
    }
    if (OLD!.status === 'retired' && NEW!.status !== 'retired') throw new SqlError('Виведену з дії редакцію реєстру не можна повернути', 'P0001');
    return NEW;
  },

  operations_no_delete_fact: ({ OLD }) => {
    if (OLD!.kind === 'fact') throw new SqlError('Факт операції не можна видалити', 'P0001');
    return OLD;
  },

  audit_logs_immutable: () => {
    throw new SqlError('Журнал аудиту лише для додавання', 'P0001');
  },

  input_lots_product: ({ NEW, exec }) => {
    const n = NEW!;
    if (n.product_id === null || n.product_id === undefined) {
      const found = exec(
        `SELECT id FROM products WHERE farm_id = $1 AND category = $2 AND lower(name) = lower($3) AND COALESCE(variety_id, '${ZERO_UUID}'::uuid) = COALESCE($4::uuid, '${ZERO_UUID}'::uuid)`,
        [n.farm_id, n.category, n.name, n.variety_id ?? null]
      );
      let pid: unknown = found[0]?.id ?? null;
      if (!pid) {
        pid = exec(
          `INSERT INTO products (farm_id, category, name, crop_id, variety_id, unit, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [n.farm_id, n.category, n.name, n.crop_id ?? null, n.variety_id ?? null, n.quantity_unit === 't' ? 'kg' : n.quantity_unit, n.created_by]
        )[0].id;
      }
      n.product_id = pid;
    }
    return n;
  },

  machine_events_immutable: ({ op, NEW, OLD }) => {
    if (op === 'UPDATE' && (OLD!.voided_at === null || OLD!.voided_at === undefined) && NEW!.voided_at !== null && NEW!.voided_at !== undefined) {
      const skip = new Set(['voided_at', 'voided_reason', 'voided_by']);
      const same = Object.keys(OLD!).every((k) => skip.has(k) || !distinct(NEW![k], OLD![k]));
      if (same) return NEW;
    }
    throw new SqlError('Запис журналу техніки не можна змінити чи видалити — додайте новий запис', 'P0001');
  },

  stock_movements_immutable: () => {
    throw new SqlError('Рух запасів не можна змінити чи видалити — оформіть сторно', 'P0001');
  },

  stock_movements_balance: ({ NEW, exec }) => {
    const bal = Number(exec('SELECT COALESCE(sum(delta_value), 0) AS bal FROM stock_movements WHERE lot_id = $1', [NEW!.lot_id])[0].bal);
    if (bal < -0.0005) throw new SqlError(`Залишок партії не може бути від’ємним (${bal})`, '23514');
    return null;
  },

  input_lots_receipt: ({ NEW, exec }) => {
    const n = NEW!;
    exec(
      `INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, document_ref, occurred_at, created_by)
       VALUES ($1, $2, 'receipt', $3, $4, $5, COALESCE($6::timestamptz, now()), $7)`,
      [n.farm_id, n.id, n.quantity_value, n.quantity_unit, n.document_ref ?? null, n.received_at ?? null, n.created_by]
    );
    return null;
  },

  input_usages_product: ({ NEW, exec }) => {
    const n = NEW!;
    if (n.product_id === null || n.product_id === undefined) n.product_id = exec('SELECT product_id FROM input_lots WHERE id = $1', [n.input_lot_id])[0]?.product_id ?? null;
    return n;
  },

  input_usages_issue: ({ NEW, exec }) => {
    const n = NEW!;
    const l: Row = exec('SELECT farm_id, quantity_unit FROM input_lots WHERE id = $1', [n.input_lot_id])[0] ?? {};
    const o: Row = exec('SELECT performed_from, created_by FROM operations WHERE id = $1', [n.operation_id])[0] ?? {};
    exec(
      `INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, operation_id, usage_id, occurred_at, created_by)
       VALUES ($1, $2, 'issue', $3, $4, $5, $6, COALESCE($7::timestamptz, now()), $8)`,
      [l.farm_id ?? null, n.input_lot_id, -Number(n.quantity_value), l.quantity_unit ?? null, n.operation_id, n.id, o.performed_from ?? null, o.created_by ?? null]
    );
    return null;
  },

  reference_history_immutable: () => {
    throw new SqlError('Опубліковану версію довідника не можна змінити чи видалити', 'P0001');
  },

  registry_published_immutable: ({ table, NEW, OLD, exec }) => {
    let st: unknown = null;
    if (table === 'registry_products') {
      st = exec('SELECT status FROM registry_editions WHERE id = $1', [OLD?.edition_id ?? NEW?.edition_id ?? null])[0]?.status ?? null;
    } else {
      st = exec('SELECT e.status FROM registry_editions e JOIN registry_products p ON p.edition_id = e.id WHERE p.id = $1', [OLD?.product_id ?? NEW?.product_id ?? null])[0]?.status ?? null;
    }
    if (st === 'published' || st === 'retired') throw new SqlError('Опубліковану редакцію реєстру не можна змінювати — створіть нову редакцію', 'P0001');
    return NEW ?? OLD;
  }
};
