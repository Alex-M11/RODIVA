// AgroCalculator (ТЗ §5.7, §3.3 «Відтворюваність»): кожен розрахунок має формулу, кроки,
// версію методики та джерело. Збережений розрахунок відтворюється з тих самих вхідних даних.
import { round, type Quantity, type Unit } from './units.js';

export interface CalcSource {
  id: string;
  title: string;
  url: string;
  note: string;
}

export interface CalcInputDef {
  key: string;
  label: string;
  unit: Unit;
  min: number;
  max: number;
  step?: number;
  hint?: string;
  optional?: boolean;
  default?: number;
}

export interface CalcStep {
  label: string;
  formula: string;
  value: string;
}

export interface CalcResult {
  calculator: string;
  methodVersion: string;
  outputs: Record<string, Quantity>;
  steps: CalcStep[];
  warnings: string[];
  source: CalcSource;
}

export interface CalculatorDef {
  id: string;
  title: string;
  description: string;
  methodVersion: string;
  formula: string;
  source: CalcSource;
  inputs: CalcInputDef[];
  /** Обмеження застосовності — показується біля результату. */
  limits: string;
  compute(values: Record<string, number>): CalcResult;
}

export const SOURCES: Record<string, CalcSource> = {
  umnSeeding: {
    id: 'umn-winter-wheat-seeding',
    title: 'University of Minnesota Extension. Winter wheat seeding rate and depth',
    url: 'https://extension.umn.edu/agriculture/crop-production/small-grains/winter-wheat-seeding-rate-and-depth',
    note: 'Принцип розрахунку норми через бажану густоту, схожість і очікувані втрати. Числові значення для іншого регіону чи культури потребують перевірки.'
  },
  gdd: {
    id: 'gdd-wikipedia',
    title: 'Growing degree-day — формула суми ефективних температур',
    url: 'https://en.wikipedia.org/wiki/Growing_degree-day',
    note: 'GDD = Σ max(0, (Tmax + Tmin)/2 − Tбаз). Базова температура залежить від культури й береться з довідника.'
  },
  fertilizer: {
    id: 'edu-fertilizer-ai',
    title: 'Навчальна методика: перерахунок діючої речовини на фізичну масу добрива',
    url: 'https://www.fao.org/soils-portal/soil-management/soil-fertility/en/',
    note: 'Фізична маса = потреба в діючій речовині ÷ вміст д.р. Сама потреба в елементі визначається за аналізом ґрунту та планованим урожаєм — калькулятор її не призначає.'
  },
  germination: {
    id: 'edu-field-germination',
    title: 'Навчальна методика: польова схожість за обліковими майданчиками',
    url: 'https://extension.umn.edu/agriculture/crop-production/small-grains/winter-wheat-seeding-rate-and-depth',
    note: 'Польова схожість = кількість рослин на м² ÷ кількість висіяних схожих насінин на м² × 100. Результат залежить від кількості й розміщення облікових точок.'
  }
};

const fmt = (n: number, d = 2) => round(n, d).toLocaleString('uk-UA', { maximumFractionDigits: d });

function need(values: Record<string, number>, defs: CalcInputDef[]): void {
  for (const d of defs) {
    const v = values[d.key];
    if (v === undefined || v === null || Number.isNaN(v)) {
      if (d.optional) continue;
      throw new CalcInputError(d.key, `Вкажіть «${d.label}»`);
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new CalcInputError(d.key, `«${d.label}»: потрібне число`);
    if (v < d.min || v > d.max) throw new CalcInputError(d.key, `«${d.label}»: допустимо від ${d.min} до ${d.max}`);
  }
}

export class CalcInputError extends Error {
  constructor(public field: string, message: string) {
    super(message);
  }
}

const seedingInputs: CalcInputDef[] = [
  { key: 'targetPlants', label: 'Бажана густота рослин', unit: 'plants_m2', min: 1, max: 2000, hint: 'Цільова кількість рослин на м² за технологією/карткою сорту' },
  { key: 'tsw', label: 'Маса 1000 насінин', unit: 'g_1000', min: 1, max: 1000, hint: 'З документа на партію насіння' },
  { key: 'germination', label: 'Лабораторна схожість', unit: 'pct', min: 1, max: 100, hint: 'З сертифіката / документа на партію' },
  { key: 'purity', label: 'Чистота насіння', unit: 'pct', min: 1, max: 100, optional: true, default: 100 },
  { key: 'expectedLoss', label: 'Очікувані польові втрати', unit: 'pct', min: 0, max: 80, hint: 'Різниця між лабораторною і польовою схожістю (оцінка)' },
  { key: 'rowSpacing', label: 'Ширина міжряддя', unit: 'cm', min: 5, max: 150, optional: true, hint: 'Для розрахунку насінин на 1 м рядка (налаштування сівалки)' }
];

export const CALCULATORS: CalculatorDef[] = [
  {
    id: 'seeding_rate',
    title: 'Норма висіву',
    description: 'Скільки насіння висіяти, щоб отримати бажану густоту рослин з урахуванням схожості та втрат.',
    methodVersion: 'seeding-rate@1.1',
    formula: 'насінин/м² = густота ÷ (схожість × чистота × (1 − втрати)); кг/га = насінин/м² × М1000 ÷ 100',
    source: SOURCES.umnSeeding,
    inputs: seedingInputs,
    limits: 'Методика універсальна, але цільова густота, втрати й схожість — з документів на партію і картки сорту для вашого регіону.',
    compute(values) {
      need(values, seedingInputs);
      const purity = values.purity ?? 100;
      const viable = (values.germination / 100) * (purity / 100);
      const survival = 1 - values.expectedLoss / 100;
      const seedsM2 = values.targetPlants / (viable * survival);
      const kgHa = (seedsM2 * values.tsw) / 100;
      const mlnHa = seedsM2 / 100;
      const steps: CalcStep[] = [
        { label: 'Посівна придатність', formula: `${fmt(values.germination)} % × ${fmt(purity)} % ÷ 100`, value: `${fmt(viable * 100)} %` },
        { label: 'Частка рослин, що збережуться', formula: `1 − ${fmt(values.expectedLoss)} % ÷ 100`, value: fmt(survival, 3) },
        { label: 'Потрібно висіяти насінин', formula: `${fmt(values.targetPlants)} ÷ (${fmt(viable, 4)} × ${fmt(survival, 3)})`, value: `${fmt(seedsM2, 1)} насінин/м²` },
        { label: 'Норма у вазі', formula: `${fmt(seedsM2, 1)} × ${fmt(values.tsw)} г ÷ 100`, value: `${fmt(kgHa, 1)} кг/га` }
      ];
      const outputs: Record<string, Quantity> = {
        seedsM2: { value: round(seedsM2, 1), unit: 'seeds_m2' },
        mlnSeedsHa: { value: round(mlnHa, 3), unit: 'mln_seeds_ha' },
        rateKgHa: { value: round(kgHa, 1), unit: 'kg_ha' }
      };
      if (values.rowSpacing) {
        const perMeter = seedsM2 * (values.rowSpacing / 100);
        steps.push({ label: 'Насінин на 1 м рядка', formula: `${fmt(seedsM2, 1)} × ${fmt(values.rowSpacing)} см ÷ 100`, value: fmt(perMeter, 1) });
        outputs.seedsPerMeter = { value: round(perMeter, 1), unit: 'pcs' };
      }
      const warnings: string[] = [];
      if (values.germination < 85) warnings.push('Схожість нижче 85 % — перевірте документ на партію; можливо, варто замінити насіння.');
      if (values.expectedLoss > 30) warnings.push('Очікувані втрати понад 30 % — перевірте умови посіву, а не лише збільшуйте норму.');
      return { calculator: 'seeding_rate', methodVersion: this.methodVersion, outputs, steps, warnings, source: this.source };
    }
  },
  {
    id: 'seed_for_field',
    title: 'Насіння на поле',
    description: 'Скільки насіння потрібно на всю площу з резервом.',
    methodVersion: 'seed-for-field@1.0',
    formula: 'кг = норма (кг/га) × площа (га) × (1 + резерв ÷ 100)',
    source: SOURCES.umnSeeding,
    inputs: [
      { key: 'rateKgHa', label: 'Норма висіву', unit: 'kg_ha', min: 0.1, max: 1000 },
      { key: 'areaHa', label: 'Площа', unit: 'ha', min: 0.01, max: 20000 },
      { key: 'reservePct', label: 'Резерв', unit: 'pct', min: 0, max: 50, default: 3 }
    ],
    limits: 'Резерв покриває пересів і втрати під час заправки; не замінює облік фактичної витрати.',
    compute(values) {
      need(values, this.inputs);
      const base = values.rateKgHa * values.areaHa;
      const total = base * (1 + values.reservePct / 100);
      return {
        calculator: 'seed_for_field',
        methodVersion: this.methodVersion,
        outputs: { totalKg: { value: round(total, 1), unit: 'kg' }, totalT: { value: round(total / 1000, 3), unit: 't' } },
        steps: [
          { label: 'Без резерву', formula: `${fmt(values.rateKgHa)} кг/га × ${fmt(values.areaHa)} га`, value: `${fmt(base, 1)} кг` },
          { label: 'З резервом', formula: `${fmt(base, 1)} × (1 + ${fmt(values.reservePct)} ÷ 100)`, value: `${fmt(total, 1)} кг` }
        ],
        warnings: [],
        source: this.source
      };
    }
  },
  {
    id: 'fertilizer_product',
    title: 'Добриво за діючою речовиною',
    description: 'Перерахунок потреби в елементі (кг д.р./га) на фізичну масу добрива.',
    methodVersion: 'fertilizer-ai@1.0',
    formula: 'кг добрива/га = д.р. (кг/га) ÷ (вміст д.р. % ÷ 100)',
    source: SOURCES.fertilizer,
    inputs: [
      { key: 'nutrientKgHa', label: 'Потреба в діючій речовині', unit: 'kg_ha', min: 0.1, max: 500, hint: 'Визначається за аналізом ґрунту та планом — не калькулятором' },
      { key: 'contentPct', label: 'Вміст діючої речовини в добриві', unit: 'pct', min: 1, max: 100, hint: 'З етикетки / сертифіката добрива' },
      { key: 'areaHa', label: 'Площа', unit: 'ha', min: 0.01, max: 20000, optional: true }
    ],
    limits: 'Калькулятор лише перераховує одиниці. Потребу в елементі визначає агроном за аналізом ґрунту.',
    compute(values) {
      need(values, this.inputs);
      const perHa = values.nutrientKgHa / (values.contentPct / 100);
      const outputs: Record<string, Quantity> = { productKgHa: { value: round(perHa, 1), unit: 'kg_ha' } };
      const steps: CalcStep[] = [
        { label: 'Фізична маса на гектар', formula: `${fmt(values.nutrientKgHa)} ÷ (${fmt(values.contentPct)} ÷ 100)`, value: `${fmt(perHa, 1)} кг/га` }
      ];
      if (values.areaHa) {
        const total = perHa * values.areaHa;
        outputs.productT = { value: round(total / 1000, 3), unit: 't' };
        steps.push({ label: 'На всю площу', formula: `${fmt(perHa, 1)} кг/га × ${fmt(values.areaHa)} га`, value: `${fmt(total / 1000, 3)} т` });
      }
      return { calculator: 'fertilizer_product', methodVersion: this.methodVersion, outputs, steps, warnings: [], source: this.source };
    }
  },
  {
    id: 'field_germination',
    title: 'Польова схожість',
    description: 'Частка висіяних насінин, що дали рослини, за підрахунком на облікових майданчиках.',
    methodVersion: 'field-germination@1.0',
    formula: 'польова схожість % = рослин/м² ÷ висіяно насінин/м² × 100',
    source: SOURCES.germination,
    inputs: [
      { key: 'plantsM2', label: 'Рослин на м² (середнє по точках)', unit: 'plants_m2', min: 0, max: 5000 },
      { key: 'seedsM2', label: 'Висіяно насінин на м²', unit: 'seeds_m2', min: 1, max: 5000 }
    ],
    limits: 'Точність залежить від кількості облікових точок (рекомендовано ≥ 5 по діагоналі поля).',
    compute(values) {
      need(values, this.inputs);
      const pct = (values.plantsM2 / values.seedsM2) * 100;
      const warnings: string[] = [];
      if (pct > 100) warnings.push('Рослин більше, ніж висіяно насінин — перевірте підрахунок або фактичну норму.');
      return {
        calculator: 'field_germination',
        methodVersion: this.methodVersion,
        outputs: { germinationPct: { value: round(pct, 1), unit: 'pct' } },
        steps: [{ label: 'Польова схожість', formula: `${fmt(values.plantsM2, 1)} ÷ ${fmt(values.seedsM2, 1)} × 100`, value: `${fmt(pct, 1)} %` }],
        warnings,
        source: this.source
      };
    }
  },
  {
    id: 'gdd',
    title: 'Сума ефективних температур (GDD)',
    description: 'Накопичення тепла за період для оцінки темпів розвитку культури.',
    methodVersion: 'gdd-avg@1.0',
    formula: 'GDD = Σ max(0, (Tmax + Tmin) ÷ 2 − Tбаз)',
    source: SOURCES.gdd,
    inputs: [
      { key: 'tbase', label: 'Базова температура культури', unit: 'degC', min: -5, max: 20, hint: 'Близько 10 °C для кукурудзи, 4,5 °C для пшениці (з довідника)' },
      { key: 'tmax', label: 'Середня максимальна температура за період', unit: 'degC', min: -40, max: 50 },
      { key: 'tmin', label: 'Середня мінімальна температура за період', unit: 'degC', min: -40, max: 40 },
      { key: 'days', label: 'Кількість днів', unit: 'pcs', min: 1, max: 366 }
    ],
    limits: 'Розрахунок за середніми — наближення. Точніше рахувати щоденно за фактичною погодою (модуль погоди).',
    compute(values) {
      need(values, this.inputs);
      if (values.tmin > values.tmax) throw new CalcInputError('tmin', 'Мінімальна температура не може бути вищою за максимальну');
      const daily = Math.max(0, (values.tmax + values.tmin) / 2 - values.tbase);
      const total = daily * Math.round(values.days);
      return {
        calculator: 'gdd',
        methodVersion: this.methodVersion,
        outputs: { gddDaily: { value: round(daily, 1), unit: 'degC' }, gddTotal: { value: round(total, 1), unit: 'degC' } },
        steps: [
          { label: 'За добу', formula: `max(0, (${fmt(values.tmax, 1)} + ${fmt(values.tmin, 1)}) ÷ 2 − ${fmt(values.tbase, 1)})`, value: `${fmt(daily, 1)} °C·доба` },
          { label: 'За період', formula: `${fmt(daily, 1)} × ${Math.round(values.days)}`, value: `${fmt(total, 1)} °C·доба` }
        ],
        warnings: [],
        source: this.source
      };
    }
  }
];

export function findCalculator(id: string): CalculatorDef | undefined {
  return CALCULATORS.find((c) => c.id === id);
}

/** Щоденний GDD за фактичною погодою (використовується агрокалендарем, метод 2 ТЗ §31.1). */
export function dailyGdd(tmax: number, tmin: number, tbase: number): number {
  return Math.max(0, (tmax + tmin) / 2 - tbase);
}

export function runCalculator(id: string, values: Record<string, number>): CalcResult {
  const def = findCalculator(id);
  if (!def) throw new CalcInputError('calculator', 'Невідомий калькулятор');
  const withDefaults: Record<string, number> = {};
  for (const inp of def.inputs) {
    const val = values[inp.key];
    if ((val === undefined || val === null || Number.isNaN(val)) && inp.default !== undefined) withDefaults[inp.key] = inp.default;
    else if (val !== undefined && val !== null) withDefaults[inp.key] = Number(val);
  }
  return def.compute(withDefaults);
}
