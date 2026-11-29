// Фази розвитку за шкалою BBCH (ТЗ §32.1): однакова мова фаз для студентів, агронома й календаря.
// Основні стадії 0–9 і вторинні коди для зернових колосових (найчастіший навчальний випадок).

export interface BbchStage {
  code: number;
  principal: number;
  title: string;
}

export const PRINCIPAL_STAGES: Array<{ principal: number; title: string; short: string }> = [
  { principal: 0, title: 'Проростання', short: 'Проростання' },
  { principal: 1, title: 'Розвиток листків', short: 'Листки' },
  { principal: 2, title: 'Кущіння (бічні пагони)', short: 'Кущіння' },
  { principal: 3, title: 'Вихід у трубку (ріст стебла)', short: 'Трубка' },
  { principal: 4, title: 'Розвиток вегетативних частин / набухання колоса', short: 'Набухання' },
  { principal: 5, title: 'Поява суцвіття / колосіння', short: 'Колосіння' },
  { principal: 6, title: 'Цвітіння', short: 'Цвітіння' },
  { principal: 7, title: 'Розвиток плодів / зерна', short: 'Налив' },
  { principal: 8, title: 'Дозрівання', short: 'Дозрівання' },
  { principal: 9, title: 'Відмирання, повна стиглість', short: 'Стиглість' }
];

const CEREAL: Array<[number, string]> = [
  [0, 'Сухе насіння'],
  [5, 'Поява корінця'],
  [7, 'Поява колеоптиле з насінини'],
  [9, 'Сходи: колеоптиле на поверхні ґрунту'],
  [10, 'Перший листок виходить з колеоптиле'],
  [11, 'Розгорнутий 1-й листок'],
  [12, 'Розгорнуто 2 листки'],
  [13, 'Розгорнуто 3 листки'],
  [14, 'Розгорнуто 4 листки'],
  [21, 'Початок кущіння: 1 бічний пагін'],
  [23, 'Кущіння: 3 бічні пагони'],
  [25, 'Основне кущіння'],
  [29, 'Кінець кущіння'],
  [30, 'Початок виходу в трубку'],
  [31, 'Перший вузол'],
  [32, 'Другий вузол'],
  [37, 'Поява прапорцевого листка'],
  [39, 'Прапорцевий листок розгорнутий, видно язичок'],
  [45, 'Набухання колоса в піхві'],
  [49, 'Поява перших остюків'],
  [51, 'Початок колосіння'],
  [55, 'Середина колосіння'],
  [59, 'Кінець колосіння'],
  [61, 'Початок цвітіння'],
  [65, 'Повне цвітіння'],
  [69, 'Кінець цвітіння'],
  [71, 'Водяна стиглість'],
  [75, 'Молочна стиглість'],
  [83, 'Рання воскова стиглість'],
  [85, 'Воскова стиглість (м’яке тісто)'],
  [87, 'Тверда воскова стиглість'],
  [89, 'Повна стиглість'],
  [92, 'Перестигання'],
  [97, 'Рослина відмирає'],
  [99, 'Зібраний урожай']
];

export const BBCH_CEREALS: BbchStage[] = CEREAL.map(([code, title]) => ({ code, principal: Math.floor(code / 10), title }));

export function bbchTitle(code: number | null | undefined): string {
  if (code === null || code === undefined) return 'Фазу не вказано';
  const exact = BBCH_CEREALS.find((s) => s.code === code);
  if (exact) return `BBCH ${String(code).padStart(2, '0')} — ${exact.title}`;
  const p = PRINCIPAL_STAGES.find((s) => s.principal === Math.floor(code / 10));
  return p ? `BBCH ${String(code).padStart(2, '0')} — ${p.title}` : `BBCH ${code}`;
}

export function isValidBbch(code: unknown): code is number {
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 99;
}
