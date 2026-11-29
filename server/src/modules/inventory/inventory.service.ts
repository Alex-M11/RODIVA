// Склад: залишки з журналу руху, FIFO-розподіл витрат, сторно, розбіжності, трасування (ТЗ §10.2–10.3).
import { one, query, type Queryable } from '../../db/pool.js';
import { unprocessable, type AuthUser } from '../../http/core.js';
import { allocateFifo, EPS, r3, type AllocationResult, type FifoLot, type StockUnit } from '../../../../shared/src/inventory.js';
import { convert, convertible, type Quantity, type Unit } from '../../../../shared/src/units.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { notifyUsers } from '../notifications/notify.js';

export interface ProductRow {
  id: string;
  farm_id: string;
  category: string;
  name: string;
  crop_id: string | null;
  variety_id: string | null;
  unit: StockUnit;
  min_stock_value: number | null;
  archived_at: string | null;
  version: number;
}

export async function lotBalance(db: Queryable, lotId: string): Promise<{ value: number; unit: StockUnit } | null> {
  const r = await one<{ balance: number; unit: StockUnit }>('SELECT balance, unit FROM lot_balances WHERE lot_id = $1', [lotId], db);
  return r ? { value: Number(r.balance), unit: r.unit } : null;
}

/** Партії номенклатури з залишками; forUpdate — блокування на час розподілу (паралельні витрати). */
export async function productLots(db: Queryable, productId: string, forUpdate = false): Promise<Array<FifoLot & { name: string; storage_location: string | null }>> {
  if (forUpdate) await query('SELECT id FROM input_lots WHERE product_id = $1 ORDER BY id FOR UPDATE', [productId], db);
  return query(
    `SELECT l.id, l.lot_code, l.name, b.balance::float8 AS balance, l.quantity_unit AS unit, l.received_at, l.created_at::text AS created_at, l.expires_at, l.storage_location
       FROM input_lots l JOIN lot_balances b ON b.lot_id = l.id
      WHERE l.product_id = $1 ORDER BY COALESCE(l.received_at, l.created_at::date), l.created_at`,
    [productId],
    db
  );
}

/** Залишок номенклатури в її одиниці (партії в т перераховуються в кг). */
export async function productBalance(db: Queryable, p: Pick<ProductRow, 'id' | 'unit'>): Promise<number> {
  const lots = await productLots(db, p.id);
  return r3(lots.reduce((s, l) => s + (convertible(l.unit as Unit, p.unit as Unit) ? convert({ value: l.balance, unit: l.unit as Unit }, p.unit as Unit).value : 0), 0));
}

export async function getProduct(db: Queryable, id: string): Promise<ProductRow | null> {
  return one<ProductRow>('SELECT * FROM products WHERE id = $1', [id], db);
}

/** Одержувачі «складських» сповіщень господарства: керівник/агроном/адмін — учасники господарства й відповідальний. */
export async function resourceRecipients(db: Queryable, farmId: string): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT u.id FROM users u JOIN farm_members m ON m.user_id = u.id
      WHERE m.farm_id = $1 AND u.role IN ('manager', 'agronomist', 'admin') AND u.status = 'active'
     UNION SELECT responsible_user_id FROM farms WHERE id = $1 AND responsible_user_id IS NOT NULL`,
    [farmId],
    db
  );
  return rows.map((r) => r.id);
}

export interface MaterialRequest {
  product_id: string;
  lot_id?: string | null;
  quantity: Quantity;
  note?: string | null;
}

export interface PlannedMaterial {
  product: ProductRow;
  request: MaterialRequest;
  allocation: AllocationResult;
  mode: 'fifo' | 'manual';
}

/** Перевірка й розподіл матеріалів факту (без запису — запис після вставки операції). */
export async function planMaterials(db: Queryable, farmId: string, items: MaterialRequest[], today: string): Promise<{ planned: PlannedMaterial[]; warnings: string[] }> {
  const planned: PlannedMaterial[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const [i, it] of items.entries()) {
    const product = await getProduct(db, it.product_id);
    if (!product || product.farm_id !== farmId) throw unprocessable('Матеріал не знайдено на складі цього господарства', [{ path: `ext.materials.${i}.product_id`, message: 'Оберіть матеріал зі складу' }]);
    if (!convertible(it.quantity.unit, product.unit as Unit)) {
      throw unprocessable(`«${product.name}» обліковується в ${product.unit === 'l' ? 'літрах' : product.unit === 'pcs' ? 'штуках' : 'кілограмах'} — вкажіть кількість у сумісних одиницях`, [{ path: `ext.materials.${i}.quantity`, message: 'Несумісні одиниці' }]);
    }
    const key = `${it.product_id}:${it.lot_id ?? ''}`;
    if (seen.has(key)) throw unprocessable(`«${product.name}» вказано двічі — об’єднайте кількість`, [{ path: `ext.materials.${i}`, message: 'Повтор' }]);
    seen.add(key);
    // одна номенклатура → блокуємо її партії до кінця транзакції
    const lots = await productLots(db, product.id, true);
    let allocation: AllocationResult;
    let mode: 'fifo' | 'manual' = 'fifo';
    if (it.lot_id) {
      mode = 'manual';
      const lot = lots.find((l) => l.id === it.lot_id);
      if (!lot) throw unprocessable('Партія не належить цьому матеріалу', [{ path: `ext.materials.${i}.lot_id`, message: 'Інша номенклатура' }]);
      // ручний вибір партії — та сама логіка, але лише по ній (прострочену дозволяємо з попередженням)
      allocation = allocateFifo([lot], it.quantity, today, { allowExpired: true });
      if (lot.expires_at && lot.expires_at < today) warnings.push(`Партію ${lot.lot_code} використано після закінчення строку придатності (${lot.expires_at}).`);
    } else {
      allocation = allocateFifo(lots, it.quantity, today);
      const expired = allocation.skipped.filter((s) => s.reason === 'expired');
      if (expired.length) warnings.push(`Прострочені партії пропущено: ${expired.map((s) => s.lot_code).join(', ')} — їх слід списати.`);
    }
    if (allocation.shortfall) {
      warnings.push(`Залишків «${product.name}» не вистачає: не покрито ${allocation.shortfall.value} ${allocation.shortfall.unit}. Запис збережено, розбіжність передано комірнику.`);
    }
    planned.push({ product, request: it, allocation, mode });
  }
  return { planned, warnings };
}

/** Запис витрат операції: input_usages (тригер пише рух «витрата») і розбіжності. */
export async function recordMaterials(db: Queryable, operationId: string, farmId: string, planned: PlannedMaterial[]): Promise<Array<{ product_id: string; usages: number; shortfall_id: string | null }>> {
  const out: Array<{ product_id: string; usages: number; shortfall_id: string | null }> = [];
  for (const pm of planned) {
    for (const a of pm.allocation.allocations) {
      await query(
        `INSERT INTO input_usages (operation_id, input_lot_id, quantity_value, quantity_unit, product_id, allocation) VALUES ($1, $2, $3, $4, $5, $6)`,
        [operationId, a.lot_id, a.quantity.value, a.quantity.unit, pm.product.id, pm.mode],
        db
      );
    }
    let shortfallId: string | null = null;
    if (pm.allocation.shortfall) {
      const sf = await one<{ id: string }>(
        `INSERT INTO material_shortfalls (farm_id, operation_id, product_id, quantity_value, unit) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [farmId, operationId, pm.product.id, pm.allocation.shortfall.value, pm.allocation.shortfall.unit],
        db
      );
      shortfallId = sf!.id;
      await notifyUsers(db, await resourceRecipients(db, farmId), {
        category: 'resources',
        type: 'stock_shortfall',
        title: `Розбіжність складу: «${pm.product.name}»`,
        body: `Операцією витрачено більше, ніж є на залишках: не покрито ${pm.allocation.shortfall.value} ${pm.allocation.shortfall.unit}. Оформіть надходження або коригування й розподіліть витрату.`,
        link: '/inventory?tab=shortfalls',
        dedupeKey: `shortfall:${shortfallId}`
      });
    }
    out.push({ product_id: pm.product.id, usages: pm.allocation.allocations.length, shortfall_id: shortfallId });
  }
  return out;
}

/** Сторно всіх активних витрат операції (при виправленні факту). Повертає кількість сторнованих рядків. */
export async function reverseOperationUsages(db: Queryable, operationId: string, user: AuthUser, reason: string): Promise<number> {
  const usages = await query<{ id: string; input_lot_id: string }>(
    'SELECT id, input_lot_id FROM input_usages WHERE operation_id = $1 AND reversed_at IS NULL FOR UPDATE',
    [operationId],
    db
  );
  for (const u of usages) {
    const mv = await one<{ id: string; farm_id: string; lot_id: string; delta_value: number; unit: string }>(
      `SELECT id, farm_id, lot_id, delta_value::float8 AS delta_value, unit FROM stock_movements WHERE usage_id = $1 AND kind = 'issue'`,
      [u.id],
      db
    );
    if (mv) {
      await query(
        `INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, operation_id, usage_id, reverses_id, reason, created_by)
         VALUES ($1, $2, 'reversal', $3, $4, $5, $6, $7, $8, $9)`,
        [mv.farm_id, mv.lot_id, -mv.delta_value, mv.unit, operationId, u.id, mv.id, reason, user.id],
        db
      );
    }
    await query('UPDATE input_usages SET reversed_at = now() WHERE id = $1', [u.id], db);
  }
  await query(`UPDATE material_shortfalls SET status = 'reversed', resolved_at = now(), resolution_note = $2 WHERE operation_id = $1 AND status = 'open'`, [operationId, reason], db);
  return usages.length;
}

export function todayFor(tz = 'Europe/Kyiv'): string {
  return dateInTz(new Date(), tz);
}

export { EPS };
