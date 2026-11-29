// Захист рослин (ТЗ §9, §9.1–9.3): перевірка обробки за записом державного реєстру.
// Система не призначає препарат і норму — лише звіряє ФАКТ обробки з реєстром і етикеткою:
// чинність реєстрації на дату, культура, норма в межах регламенту, кратність, строк очікування, погода.
import { convert, convertible, round, type Quantity, type Unit } from './units.js';
import { SPRAY_LIMITS } from './weather.js';

export type ProductClass = 'herbicide' | 'fungicide' | 'insecticide' | 'seed_treatment' | 'desiccant' | 'growth_regulator' | 'agrochemical' | 'other';
export const PRODUCT_CLASSES: Array<{ id: ProductClass; title: string }> = [
  { id: 'herbicide', title: 'Гербіцид' },
  { id: 'fungicide', title: 'Фунгіцид' },
  { id: 'insecticide', title: 'Інсектицид' },
  { id: 'seed_treatment', title: 'Протруйник' },
  { id: 'desiccant', title: 'Десикант' },
  { id: 'growth_regulator', title: 'Регулятор росту' },
  { id: 'agrochemical', title: 'Агрохімікат' },
  { id: 'other', title: 'Інше' }
];
export const productClassTitle = (c: string): string => PRODUCT_CLASSES.find((x) => x.id === c)?.title ?? c;

export type RegistrationStatus = 'active' | 'expired' | 'revoked';
export type EditionStatus = 'draft' | 'reviewed' | 'published' | 'retired';
export const EDITION_STATUS_TEXT: Record<EditionStatus, string> = {
  draft: 'чернетка',
  reviewed: 'перевірено редактором',
  published: 'чинна редакція',
  retired: 'попередня редакція'
};

export interface RegistryProductLite {
  id: string;
  registration_number: string;
  name: string;
  status: RegistrationStatus;
  valid_until: string | null;
  edition_id: string;
}

export interface RegistryUseLite {
  id: string;
  crop_id: string | null;
  crop_text: string;
  target: string;
  rate_min: number | null;
  rate_max: number | null;
  rate_unit: Unit;
  max_applications: number | null;
  phi_days: number | null;
  timing: string | null;
}

/** Чинність реєстрації на дату обробки. */
export function registrationValidOn(p: Pick<RegistryProductLite, 'status' | 'valid_until'>, date: string): { valid: boolean; reason: string | null } {
  if (p.status === 'revoked') return { valid: false, reason: 'Реєстрацію скасовано' };
  if (p.valid_until && p.valid_until < date) return { valid: false, reason: `Строк реєстрації закінчився ${p.valid_until}` };
  if (p.status === 'expired') return { valid: false, reason: 'Реєстрація не чинна' };
  return { valid: true, reason: null };
}

export type CheckStatus = 'ok' | 'warning' | 'violation';
export interface ComplianceCheck {
  id: 'registration' | 'edition' | 'crop' | 'rate' | 'applications' | 'phi' | 'weather';
  status: CheckStatus;
  text: string;
}
export interface Compliance {
  status: CheckStatus;
  checks: ComplianceCheck[];
}

export interface TreatmentCheckInput {
  product: Pick<RegistryProductLite, 'status' | 'valid_until' | 'edition_id' | 'name'>;
  use: RegistryUseLite;
  currentEditionId: string | null;
  cropId: string;
  date: string;
  rate?: Quantity | null;
  previousApplications: number;
  expectedHarvestFrom?: string | null;
  windMs?: number | null;
  tempC?: number | null;
}

function addDaysIso(d: string, n: number): string {
  return new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

/** Звірка факту обробки з реєстром. Порушення не блокують запис факту — позначаються й ідуть на перевірку агроному. */
export function checkTreatment(i: TreatmentCheckInput): Compliance {
  const checks: ComplianceCheck[] = [];
  const reg = registrationValidOn(i.product, i.date);
  checks.push(reg.valid ? { id: 'registration', status: 'ok', text: `Реєстрація чинна на ${i.date}` } : { id: 'registration', status: 'violation', text: `${reg.reason} — препарат не дозволений на дату обробки` });
  if (i.currentEditionId && i.product.edition_id !== i.currentEditionId) {
    checks.push({ id: 'edition', status: 'warning', text: 'Запис узято з попередньої редакції реєстру — перевірте за чинною' });
  }
  checks.push(i.use.crop_id === i.cropId
    ? { id: 'crop', status: 'ok', text: `Зареєстровано для культури «${i.use.crop_text}», об’єкт: ${i.use.target}` }
    : { id: 'crop', status: 'violation', text: `Вибраний регламент не для цієї культури («${i.use.crop_text}»)` });

  if (!i.rate) {
    checks.push({ id: 'rate', status: 'warning', text: 'Фактичну норму не вказано — звірити з етикеткою неможливо' });
  } else if (!convertible(i.rate.unit, i.use.rate_unit)) {
    checks.push({ id: 'rate', status: 'warning', text: `Норму вказано в інших одиницях, ніж у реєстрі (${i.use.rate_unit})` });
  } else {
    const v = round(convert(i.rate, i.use.rate_unit).value, 4);
    const range = `${i.use.rate_min ?? '—'}–${i.use.rate_max ?? '—'}`;
    if (i.use.rate_max !== null && v > i.use.rate_max + 1e-9) checks.push({ id: 'rate', status: 'violation', text: `Норма ${v} перевищує максимальну за реєстром (${range})` });
    else if (i.use.rate_min !== null && v < i.use.rate_min - 1e-9) checks.push({ id: 'rate', status: 'warning', text: `Норма ${v} нижча за мінімальну (${range}) — ризик низької ефективності й резистентності` });
    else checks.push({ id: 'rate', status: 'ok', text: `Норма ${v} у межах реєстру (${range})` });
  }

  if (i.use.max_applications !== null) {
    const n = i.previousApplications + 1;
    checks.push(n <= i.use.max_applications
      ? { id: 'applications', status: 'ok', text: `Обробка ${n} з ${i.use.max_applications} дозволених за сезон` }
      : { id: 'applications', status: 'violation', text: `Перевищено кратність: ${n}-та обробка при дозволених ${i.use.max_applications}` });
  }
  if (i.use.phi_days !== null) {
    const safeFrom = addDaysIso(i.date, i.use.phi_days);
    if (i.expectedHarvestFrom && safeFrom > i.expectedHarvestFrom) {
      checks.push({ id: 'phi', status: 'warning', text: `Строк очікування ${i.use.phi_days} дн. закінчується ${safeFrom} — після орієнтовного початку збору ${i.expectedHarvestFrom}` });
    } else {
      checks.push({ id: 'phi', status: 'ok', text: `Строк очікування ${i.use.phi_days} дн.: збір не раніше ${safeFrom}` });
    }
  }
  const w: string[] = [];
  if (i.windMs !== null && i.windMs !== undefined && i.windMs > SPRAY_LIMITS.windMaxMs) w.push(`вітер ${i.windMs} м/с > ${SPRAY_LIMITS.windMaxMs} м/с — ризик дрейфу`);
  if (i.tempC !== null && i.tempC !== undefined && i.tempC > SPRAY_LIMITS.tempMaxC) w.push(`температура ${i.tempC} °C > ${SPRAY_LIMITS.tempMaxC} °C`);
  if (w.length) checks.push({ id: 'weather', status: 'warning', text: `Погодні умови: ${w.join('; ')}. Умови застосування визначає етикетка.` });
  const status: CheckStatus = checks.some((c) => c.status === 'violation') ? 'violation' : checks.some((c) => c.status === 'warning') ? 'warning' : 'ok';
  return { status, checks };
}

export const COMPLIANCE_TEXT: Record<CheckStatus | 'unverified', string> = {
  ok: 'відповідає реєстру',
  warning: 'є застереження',
  violation: 'порушення регламенту',
  unverified: 'не перевірено за реєстром'
};

/** Формат CSV для імпорту редакції реєстру: один рядок — одне застосування (культура × об'єкт). */
export const REGISTRY_CSV_COLUMNS = [
  'registration_number', 'name', 'kind', 'product_class', 'active_substances', 'formulation', 'registrant', 'valid_until', 'status',
  'hazard_class', 'label_url', 'restrictions', 'crop_id', 'crop_text', 'target', 'rate_min', 'rate_max', 'rate_unit', 'max_applications', 'phi_days', 'timing'
] as const;
