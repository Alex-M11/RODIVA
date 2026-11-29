// Перевірка готовності до посіву (ТЗ §7.1–7.4) і чек-лист Додатка А.
// Погода — лише інформаційна і не є єдиним критерієм готовності (ТЗ §7.1).

export type FieldStatus = 'ok' | 'warning' | 'blocked';
export type SoilStatus = 'ok' | 'unknown' | 'warning';
export type SeedStatus = 'ok' | 'missing';
export type MachineryStatus = 'ok' | 'warning' | 'blocked';
export type PlanStatus = 'complete' | 'incomplete';
export type SafetyStatus = 'safe' | 'review';

export interface ReadinessInput {
  field: {
    hasPolygon: boolean;
    areaHa: number | null;
    areaSource: 'geometry' | 'manual' | null;
    cropKnown: boolean;
    varietyKnown: boolean;
    /** known — вказано; unknown — явно позначено «дані відсутні»; null — не заповнено. */
    predecessor: 'known' | 'unknown' | null;
    archived: boolean;
  };
  soil: {
    hasTest: boolean;
    testDate: string | null;
    testSource: string | null;
    simulated: boolean;
    markedUnknown: boolean;
    ageDays: number | null;
  };
  seed: {
    lotLinked: boolean;
    documentKnown: boolean;
    certificateSourceKnown: boolean;
    availableKg: number | null;
    requiredKg: number | null;
  };
  machinery: {
    assigned: boolean;
    status: 'ready' | 'maintenance_due' | 'broken' | 'retired' | null;
    serviceOverdue: boolean;
  };
  weather: {
    snapshotAt: string | null;
    summary: string | null;
  };
  plan: {
    plannedDate: string | null;
    seedingRateSet: boolean;
    targetDensitySet: boolean;
    depthSet: boolean;
    operatorSet: boolean;
    controlPlanSet: boolean;
  };
  safety: {
    farmType: 'virtual' | 'educational' | 'real';
    responsibleSet: boolean;
  };
  confirmations: {
    seederChecked: boolean;
  };
}

export interface ReadinessItem<S extends string> {
  key: string;
  title: string;
  status: S;
  messages: string[];
}

export interface ReadinessReport {
  overall: 'ready' | 'warnings' | 'blocked';
  items: {
    field: ReadinessItem<FieldStatus>;
    soil: ReadinessItem<SoilStatus>;
    seed: ReadinessItem<SeedStatus>;
    machinery: ReadinessItem<MachineryStatus>;
    weather: ReadinessItem<'informational'>;
    plan: ReadinessItem<PlanStatus>;
    safety: ReadinessItem<SafetyStatus>;
  };
  checklist: Array<{ n: number; title: string; responsible: string; done: boolean; auto: boolean }>;
}

export const STATUS_TEXT: Record<string, string> = {
  ok: 'OK',
  warning: 'Увага',
  blocked: 'Заблоковано',
  unknown: 'Невідомо',
  missing: 'Бракує',
  informational: 'Довідково',
  complete: 'Заповнено',
  incomplete: 'Не заповнено',
  safe: 'Безпечно',
  review: 'Потрібна перевірка',
  ready: 'Готово до посіву',
  warnings: 'Є зауваження'
};

export const SOIL_TEST_MAX_AGE_DAYS = 365 * 4;

export function evaluateReadiness(i: ReadinessInput): ReadinessReport {
  // Поле
  const fieldMsgs: string[] = [];
  let field: FieldStatus = 'ok';
  if (i.field.archived) { field = 'blocked'; fieldMsgs.push('Поле в архіві.'); }
  if (!i.field.hasPolygon && i.field.areaSource !== 'manual') { field = 'blocked'; fieldMsgs.push('Немає валідних меж поля — намалюйте межі на карті.'); }
  if (!i.field.areaHa || i.field.areaHa <= 0) { field = 'blocked'; fieldMsgs.push('Площа поля не визначена.'); }
  if (!i.field.cropKnown) { field = 'blocked'; fieldMsgs.push('Не вказано культуру.'); }
  if (field !== 'blocked') {
    if (i.field.predecessor === null) { field = 'warning'; fieldMsgs.push('Попередник не вказано — оберіть культуру-попередник або позначте «дані відсутні».'); }
    else if (i.field.predecessor === 'unknown') { field = 'warning'; fieldMsgs.push('Попередник невідомий (позначено «дані відсутні»).'); }
    if (!i.field.varietyKnown) { field = 'warning'; fieldMsgs.push('Сорт/гібрид не вказано.'); }
    if (i.field.areaSource === 'manual') { field = 'warning'; fieldMsgs.push('Площу введено вручну (з причиною) — розбіжність із межами можлива.'); }
  }

  // Ґрунт
  const soilMsgs: string[] = [];
  let soil: SoilStatus = 'ok';
  if (!i.soil.hasTest) {
    soil = 'unknown';
    soilMsgs.push(i.soil.markedUnknown ? 'Дані про ґрунт явно позначено як відсутні.' : 'Немає аналізу ґрунту. Позначте «дані відсутні» або додайте аналіз з датою та джерелом.');
  } else {
    if (!i.soil.testSource) { soil = 'warning'; soilMsgs.push('В аналізу ґрунту немає джерела (лабораторії).'); }
    if (i.soil.simulated) { soil = 'warning'; soilMsgs.push('Профіль ґрунту — навчальний (симуляційний).'); }
    if (i.soil.ageDays !== null && i.soil.ageDays > SOIL_TEST_MAX_AGE_DAYS) { soil = 'warning'; soilMsgs.push('Аналізу ґрунту понад 4 роки.'); }
  }

  // Насіння
  const seedMsgs: string[] = [];
  let seed: SeedStatus = 'ok';
  if (!i.seed.lotLinked) { seed = 'missing'; seedMsgs.push('Насіння не прив’язане до партії.'); }
  else {
    if (!i.seed.documentKnown) { seed = 'missing'; seedMsgs.push('Немає документа/сертифіката на партію.'); }
    if (!i.seed.certificateSourceKnown) seedMsgs.push('Не вказано джерело сертифіката (реєстр або паперовий документ) і дату перевірки.');
    if (i.seed.requiredKg !== null && i.seed.availableKg !== null && i.seed.availableKg < i.seed.requiredKg) {
      seed = 'missing';
      seedMsgs.push(`Насіння бракує: потрібно ≈${Math.ceil(i.seed.requiredKg)} кг, у партії ${Math.floor(i.seed.availableKg)} кг.`);
    }
  }

  // Техніка
  const machMsgs: string[] = [];
  let machinery: MachineryStatus = 'ok';
  if (!i.machinery.assigned) { machinery = 'warning'; machMsgs.push('Техніку не вибрано.'); }
  else if (i.machinery.status === 'broken' || i.machinery.status === 'retired') { machinery = 'blocked'; machMsgs.push('Вибрана техніка несправна або списана.'); }
  else if (i.machinery.status === 'maintenance_due' || i.machinery.serviceOverdue) { machinery = 'warning'; machMsgs.push('Техніка потребує ТО.'); }

  // Погода — довідково
  const weatherMsgs = i.weather.snapshotAt
    ? [`Погодний контекст: ${i.weather.summary ?? 'зафіксовано'}. Це довідка, а не критерій готовності.`]
    : ['Погодний контекст ще не зафіксовано — він збережеться разом із фактом посіву.'];

  // План
  const planMsgs: string[] = [];
  const missing: string[] = [];
  if (!i.plan.plannedDate) missing.push('дата');
  if (!i.plan.seedingRateSet) missing.push('норма висіву');
  if (!i.plan.targetDensitySet) missing.push('цільова густота');
  if (!i.plan.depthSet) missing.push('глибина');
  const plan: PlanStatus = missing.length ? 'incomplete' : 'complete';
  if (missing.length) planMsgs.push(`Не заповнено: ${missing.join(', ')}.`);
  if (!i.plan.operatorSet) planMsgs.push('Оператора не вказано.');

  // Безпека
  const safetyMsgs: string[] = [];
  let safety: SafetyStatus = 'safe';
  if (i.safety.farmType === 'real' && !i.safety.responsibleSet) { safety = 'review'; safetyMsgs.push('Реальне господарство: потрібен відповідальний фахівець.'); }

  const blocked = field === 'blocked' || machinery === 'blocked';
  const warnings = field === 'warning' || soil !== 'ok' || seed === 'missing' || machinery === 'warning' || plan === 'incomplete' || safety === 'review';

  const checklist = [
    { n: 1, title: 'Поле і площа підтверджені', responsible: 'Студент/агроном', done: field !== 'blocked' && Boolean(i.field.areaHa), auto: true },
    { n: 2, title: 'Культура та попередник задані', responsible: 'Студент/агроном', done: i.field.cropKnown && i.field.predecessor === 'known', auto: true },
    { n: 3, title: 'Ґрунтові дані мають дату/джерело або явно відсутні', responsible: 'Студент/агроном', done: (i.soil.hasTest && Boolean(i.soil.testDate) && Boolean(i.soil.testSource)) || i.soil.markedUnknown, auto: true },
    { n: 4, title: 'Насіння прив’язане до партії та документа', responsible: 'Відповідальний за насіння', done: i.seed.lotLinked && i.seed.documentKnown, auto: true },
    { n: 5, title: 'План посіву створено', responsible: 'Студент/агроном', done: plan === 'complete', auto: true },
    { n: 6, title: 'Техніка вибрана та її стан перевірений', responsible: 'Механізатор/куратор', done: machinery === 'ok', auto: true },
    { n: 7, title: 'Погодний контекст зафіксований', responsible: 'Система', done: Boolean(i.weather.snapshotAt), auto: true },
    { n: 8, title: 'Налаштування сівалки перевірені за інструкцією виробника', responsible: 'Оператор', done: i.confirmations.seederChecked, auto: false },
    { n: 9, title: 'Є план контролю після посіву', responsible: 'Студент/агроном', done: i.plan.controlPlanSet, auto: true },
    { n: 10, title: 'Усі дані мають джерело або позначку «невідомо»', responsible: 'Усі', done: (i.soil.hasTest ? Boolean(i.soil.testSource) : i.soil.markedUnknown) && (!i.seed.lotLinked || i.seed.certificateSourceKnown) && i.field.predecessor !== null, auto: true }
  ];

  return {
    overall: blocked ? 'blocked' : warnings ? 'warnings' : 'ready',
    items: {
      field: { key: 'field', title: 'Поле', status: field, messages: fieldMsgs },
      soil: { key: 'soil', title: 'Ґрунт', status: soil, messages: soilMsgs },
      seed: { key: 'seed', title: 'Насіння', status: seed, messages: seedMsgs },
      machinery: { key: 'machinery', title: 'Техніка', status: machinery, messages: machMsgs },
      weather: { key: 'weather', title: 'Погода', status: 'informational', messages: weatherMsgs },
      plan: { key: 'plan', title: 'План', status: plan, messages: planMsgs },
      safety: { key: 'safety', title: 'Безпека', status: safety, messages: safetyMsgs }
    },
    checklist
  };
}
