// Одиниці вимірювання (ТЗ §6.1): у базі жодне число не зберігається без одиниці.
// Quantity = { value, unit }. На UI допускається перетворення, але в даних одиниця — частина значення.

export type Unit =
  | 'ha' | 'm2'
  | 'kg' | 't' | 'g' | 'l'
  | 'kg_ha' | 't_ha' | 'c_ha' | 'l_ha'
  | 'seeds_m2' | 'plants_m2' | 'mln_seeds_ha' | 'units_ha' | 'pcs_m2'
  | 'g_1000'
  | 'cm' | 'mm' | 'm'
  | 'pct'
  | 'degC'
  | 'm_s'
  | 'km_h'
  | 'h'
  | 'pcs'
  | 'ph';

export interface Quantity {
  value: number;
  unit: Unit;
}

export type UnitKind =
  | 'area' | 'mass' | 'volume' | 'rate_mass' | 'rate_volume' | 'density' | 'seed_weight'
  | 'length' | 'percent' | 'temperature' | 'speed' | 'time' | 'count' | 'ph';

interface UnitDef {
  kind: UnitKind;
  label: string;
  /** Множник до базової одиниці свого виду (для перетворень). */
  toBase: number;
  /** Допустимий фізичний діапазон для перевірки введення. */
  min: number;
  max: number;
}

// Базові одиниці: area — ha; mass — kg; volume — l; rate_mass — kg_ha; length — m; speed — m_s.
export const UNITS: Record<Unit, UnitDef> = {
  ha: { kind: 'area', label: 'га', toBase: 1, min: 0, max: 100000 },
  m2: { kind: 'area', label: 'м²', toBase: 1e-4, min: 0, max: 1e9 },
  kg: { kind: 'mass', label: 'кг', toBase: 1, min: 0, max: 1e8 },
  t: { kind: 'mass', label: 'т', toBase: 1000, min: 0, max: 1e6 },
  g: { kind: 'mass', label: 'г', toBase: 0.001, min: 0, max: 1e9 },
  l: { kind: 'volume', label: 'л', toBase: 1, min: 0, max: 1e8 },
  kg_ha: { kind: 'rate_mass', label: 'кг/га', toBase: 1, min: 0, max: 20000 },
  t_ha: { kind: 'rate_mass', label: 'т/га', toBase: 1000, min: 0, max: 200 },
  c_ha: { kind: 'rate_mass', label: 'ц/га', toBase: 100, min: 0, max: 2000 },
  l_ha: { kind: 'rate_volume', label: 'л/га', toBase: 1, min: 0, max: 2000 },
  seeds_m2: { kind: 'density', label: 'насінин/м²', toBase: 1, min: 0, max: 5000 },
  plants_m2: { kind: 'density', label: 'рослин/м²', toBase: 1, min: 0, max: 5000 },
  pcs_m2: { kind: 'density', label: 'шт/м²', toBase: 1, min: 0, max: 100000 },
  mln_seeds_ha: { kind: 'density', label: 'млн насінин/га', toBase: 100, min: 0, max: 50 },
  units_ha: { kind: 'density', label: 'посівних одиниць/га', toBase: 1, min: 0, max: 10 },
  g_1000: { kind: 'seed_weight', label: 'г (маса 1000 насінин)', toBase: 1, min: 0.1, max: 2000 },
  cm: { kind: 'length', label: 'см', toBase: 0.01, min: 0, max: 100000 },
  mm: { kind: 'length', label: 'мм', toBase: 0.001, min: 0, max: 1e6 },
  m: { kind: 'length', label: 'м', toBase: 1, min: 0, max: 1e5 },
  pct: { kind: 'percent', label: '%', toBase: 1, min: 0, max: 100 },
  degC: { kind: 'temperature', label: '°C', toBase: 1, min: -60, max: 60 },
  m_s: { kind: 'speed', label: 'м/с', toBase: 1, min: 0, max: 80 },
  km_h: { kind: 'speed', label: 'км/год', toBase: 1 / 3.6, min: 0, max: 300 },
  h: { kind: 'time', label: 'год', toBase: 1, min: 0, max: 1e6 },
  pcs: { kind: 'count', label: 'шт', toBase: 1, min: 0, max: 1e9 },
  ph: { kind: 'ph', label: 'pH', toBase: 1, min: 0, max: 14 }
};

export function isUnit(u: unknown): u is Unit {
  return typeof u === 'string' && Object.prototype.hasOwnProperty.call(UNITS, u);
}

export function unitLabel(u: Unit): string {
  return UNITS[u]?.label ?? u;
}

/** Чи можна перетворити одиницю a на b (однаковий вид величини і не «щільність» з різною природою). */
export function convertible(a: Unit, b: Unit): boolean {
  if (a === b) return true;
  const ka = UNITS[a].kind;
  const kb = UNITS[b].kind;
  if (ka !== kb) return false;
  // насінини й рослини — різні сутності, хоч і обидві «на м²»
  if (ka === 'density') {
    const seedLike: Unit[] = ['seeds_m2', 'mln_seeds_ha'];
    return seedLike.includes(a) && seedLike.includes(b);
  }
  return true;
}

export function convert(q: Quantity, to: Unit): Quantity {
  if (q.unit === to) return { ...q };
  if (!convertible(q.unit, to)) {
    throw new Error(`Неможливо перетворити ${unitLabel(q.unit)} на ${unitLabel(to)}`);
  }
  const base = q.value * UNITS[q.unit].toBase;
  return { value: base / UNITS[to].toBase, unit: to };
}

/** Перевірка фізичного діапазону: площа > 0, маса ≥ 0, відсотки 0–100 тощо. */
export function checkRange(q: Quantity, opts: { positive?: boolean } = {}): string | null {
  const def = UNITS[q.unit];
  if (!def) return 'Невідома одиниця вимірювання';
  if (!Number.isFinite(q.value)) return 'Потрібне число';
  if (opts.positive && q.value <= 0) return `Значення має бути більше 0 ${def.label}`;
  if (q.value < def.min) return `Значення не може бути менше ${def.min} ${def.label}`;
  if (q.value > def.max) return `Значення не може перевищувати ${def.max} ${def.label}`;
  return null;
}

export function round(value: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round((value + Number.EPSILON) * f) / f;
}

export function formatNumber(value: number, digits = 2): string {
  return round(value, digits).toLocaleString('uk-UA', { maximumFractionDigits: digits });
}

export function formatQuantity(q: Quantity | null | undefined, digits = 2): string {
  if (!q || !Number.isFinite(q.value)) return '—';
  const label = unitLabel(q.unit);
  return q.unit === 'pct' ? `${formatNumber(q.value, digits)} %` : `${formatNumber(q.value, digits)} ${label}`;
}

export function q(value: number, unit: Unit): Quantity {
  return { value, unit };
}

/** Одиниці, допустимі для типових агрономічних параметрів (обмеження вибору в UI і на сервері). */
export const PARAM_UNITS = {
  seedingRate: ['kg_ha', 'seeds_m2', 'mln_seeds_ha', 'units_ha'] as Unit[],
  targetDensity: ['plants_m2'] as Unit[],
  depth: ['cm', 'mm'] as Unit[],
  width: ['m', 'cm'] as Unit[],
  yield: ['t_ha', 'c_ha', 'kg_ha'] as Unit[],
  mass: ['kg', 't', 'g'] as Unit[],
  volume: ['l'] as Unit[],
  productRate: ['l_ha', 'kg_ha'] as Unit[],
  area: ['ha', 'm2'] as Unit[],
  percent: ['pct'] as Unit[],
  temperature: ['degC'] as Unit[],
  wind: ['m_s', 'km_h'] as Unit[],
  precipitation: ['mm'] as Unit[],
  hours: ['h'] as Unit[],
  stock: ['kg', 't', 'l', 'pcs'] as Unit[]
};
