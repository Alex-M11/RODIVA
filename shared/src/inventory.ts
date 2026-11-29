// Склад (ТЗ §10.2–10.3): партійний облік і FIFO як демонстрація простежуваності.
// Спільна логіка для сервера (остаточний розподіл) і клієнта (попередній перегляд, зокрема офлайн).
import { convert, convertible, round, type Quantity, type Unit } from './units.js';

export type LotCategory = 'seed' | 'fertilizer' | 'pesticide' | 'fuel' | 'other';
export const LOT_CATEGORIES: Array<{ id: LotCategory; title: string }> = [
  { id: 'seed', title: 'Насіння' },
  { id: 'fertilizer', title: 'Добрива' },
  { id: 'pesticide', title: 'Засоби захисту рослин' },
  { id: 'fuel', title: 'Паливо й мастила' },
  { id: 'other', title: 'Інші матеріали' }
];
export const categoryTitleInv = (c: string): string => LOT_CATEGORIES.find((x) => x.id === c)?.title ?? c;

export type StockUnit = 'kg' | 't' | 'l' | 'pcs';
export const STOCK_UNITS: StockUnit[] = ['kg', 't', 'l', 'pcs'];

export type MovementKind = 'receipt' | 'issue' | 'writeoff' | 'adjustment' | 'reversal' | 'fuel';
export const MOVEMENT_TEXT: Record<MovementKind, string> = {
  receipt: 'Надходження',
  issue: 'Витрата на операцію',
  writeoff: 'Списання',
  adjustment: 'Коригування (інвентаризація)',
  reversal: 'Сторно',
  fuel: 'Заправка техніки'
};

export const WRITEOFF_REASONS = [
  { id: 'expired', title: 'Минув строк придатності' },
  { id: 'damaged', title: 'Пошкодження / псування' },
  { id: 'lost', title: 'Нестача / втрата' },
  { id: 'returned', title: 'Повернення постачальнику' },
  { id: 'other', title: 'Інше (опишіть)' }
] as const;

/** Точність зберігання в БД — numeric(14,3). */
export const EPS = 0.0005;
export const r3 = (x: number): number => round(x, 3);

export interface FifoLot {
  id: string;
  lot_code: string;
  balance: number;
  unit: StockUnit;
  received_at: string | null;
  created_at: string;
  expires_at: string | null;
}

/** Порядок FIFO: раніше отримане — раніше витрачається; без дати надходження — за датою внесення. */
export function fifoOrder<T extends Pick<FifoLot, 'received_at' | 'created_at' | 'lot_code'>>(lots: T[]): T[] {
  const key = (l: T) => (l.received_at ?? l.created_at.slice(0, 10)) + '|' + l.created_at;
  return [...lots].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.lot_code.localeCompare(b.lot_code)));
}

export type ExpiryStatus = 'expired' | 'soon' | 'ok';
export function expiryStatus(expiresAt: string | null | undefined, today: string, soonDays = 30): ExpiryStatus | null {
  if (!expiresAt) return null;
  if (expiresAt < today) return 'expired';
  const soon = new Date(Date.parse(today + 'T00:00:00Z') + soonDays * 86400000).toISOString().slice(0, 10);
  return expiresAt <= soon ? 'soon' : 'ok';
}

export interface Allocation {
  lot_id: string;
  lot_code: string;
  quantity: Quantity;
}

export interface AllocationResult {
  allocations: Allocation[];
  /** Непокрита залишками кількість — у одиниці запиту. */
  shortfall: Quantity | null;
  skipped: Array<{ lot_id: string; lot_code: string; reason: 'expired' | 'empty' | 'unit' }>;
}

/**
 * Розподіл витрати по партіях FIFO. Прострочені партії пропускаються (їх треба списати,
 * а не використати), порожні — теж. Кожна частка — в одиниці своєї партії.
 */
export function allocateFifo(lots: FifoLot[], need: Quantity, today: string, opts: { allowExpired?: boolean } = {}): AllocationResult {
  const allocations: Allocation[] = [];
  const skipped: AllocationResult['skipped'] = [];
  let left = need.value;
  for (const lot of fifoOrder(lots)) {
    if (left <= EPS) break;
    if (!convertible(need.unit, lot.unit as Unit)) { skipped.push({ lot_id: lot.id, lot_code: lot.lot_code, reason: 'unit' }); continue; }
    if (lot.balance <= EPS) { skipped.push({ lot_id: lot.id, lot_code: lot.lot_code, reason: 'empty' }); continue; }
    if (!opts.allowExpired && expiryStatus(lot.expires_at, today) === 'expired') { skipped.push({ lot_id: lot.id, lot_code: lot.lot_code, reason: 'expired' }); continue; }
    const availInNeedUnit = convert({ value: lot.balance, unit: lot.unit as Unit }, need.unit).value;
    const take = Math.min(left, availInNeedUnit);
    const inLotUnit = r3(convert({ value: take, unit: need.unit }, lot.unit as Unit).value);
    if (inLotUnit <= EPS) continue;
    allocations.push({ lot_id: lot.id, lot_code: lot.lot_code, quantity: { value: Math.min(inLotUnit, r3(lot.balance)), unit: lot.unit as Unit } });
    left -= take;
  }
  return { allocations, shortfall: left > EPS ? { value: r3(left), unit: need.unit } : null, skipped };
}

export type StockStatus = 'out' | 'low' | 'ok';
export function stockStatus(balance: number, minStock: number | null | undefined): StockStatus {
  if (balance <= EPS) return 'out';
  if (minStock !== null && minStock !== undefined && balance < minStock) return 'low';
  return 'ok';
}

export const STOCK_STATUS_TEXT: Record<StockStatus, string> = { out: 'немає', low: 'нижче мінімуму', ok: 'достатньо' };
