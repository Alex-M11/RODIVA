// Журнал спостережень і модель винятків (ТЗ §5.6, §8, §8.1).
// Принцип «одна ознака ≠ один діагноз»: спершу контекст, потім ранжований довідковий
// список можливих причин з позначкою «потребує перевірки».

export const OBS_CATEGORIES = [
  { id: 'emergence', title: 'Сходи' },
  { id: 'nutrition', title: 'Живлення / забарвлення' },
  { id: 'water', title: 'Волога: перезволоження чи посуха' },
  { id: 'weed', title: 'Бур’яни' },
  { id: 'disease', title: 'Хвороба (підозра)' },
  { id: 'pest', title: 'Шкідник (підозра)' },
  { id: 'damage', title: 'Пошкодження (град, вітер, тварини)' },
  { id: 'machinery', title: 'Збій техніки' },
  { id: 'other', title: 'Інше' }
] as const;

export type ObsCategory = (typeof OBS_CATEGORIES)[number]['id'];
export const OBS_CATEGORY_IDS = OBS_CATEGORIES.map((c) => c.id) as ObsCategory[];

export const SYMPTOMS = [
  { id: 'uneven_emergence', title: 'Нерівномірні сходи', category: 'emergence' },
  { id: 'yellowing', title: 'Пожовтіння листків', category: 'nutrition' },
  { id: 'waterlogging', title: 'Перезволоження, застій води', category: 'water' },
  { id: 'drought', title: 'Ознаки посухи (скручування, в’янення)', category: 'water' },
  { id: 'weeds', title: 'Засміченість бур’янами', category: 'weed' },
  { id: 'leaf_spots', title: 'Плями, наліт на листках', category: 'disease' },
  { id: 'pest_damage', title: 'Погризи, проколи, шкідники на рослинах', category: 'pest' },
  { id: 'lodging', title: 'Вилягання', category: 'damage' },
  { id: 'machine_failure', title: 'Пропуски, зупинки, збій техніки', category: 'machinery' }
] as const;

export type SymptomId = (typeof SYMPTOMS)[number]['id'];

export const SEVERITY = [
  { id: 1, title: 'Поодиноко' },
  { id: 2, title: 'Слабко' },
  { id: 3, title: 'Помірно' },
  { id: 4, title: 'Сильно' },
  { id: 5, title: 'Дуже сильно' }
] as const;

export const DISTRIBUTION = [
  { id: 'single', title: 'Окрема рослина / точка' },
  { id: 'patches', title: 'Осередки' },
  { id: 'edges', title: 'Краї поля / смуги' },
  { id: 'widespread', title: 'Масово по полю' }
] as const;

export type Distribution = (typeof DISTRIBUTION)[number]['id'];

export const VERIFICATION_STATUS_TEXT: Record<string, string> = {
  draft: 'Чернетка',
  needs_review: 'Потребує перевірки',
  confirmed: 'Підтверджено',
  rejected: 'Відхилено'
};

/** Контекст, який система просить перед показом можливих причин (ТЗ §8.1). */
export interface SymptomContext {
  cropKnown?: boolean;
  bbch?: number | null;
  distribution?: Distribution | null;
  heavyRainLast7d?: boolean | null;
  droughtLast14d?: boolean | null;
  recentOperation?: 'none' | 'sowing' | 'fertilizing' | 'protection' | 'tillage' | null;
  lowSpot?: boolean | null;
  hasPhoto?: boolean;
}

export const CONTEXT_QUESTIONS = [
  { key: 'distribution', text: 'Як розподілена ознака по полю: окремі рослини, осередки, смуги/краї чи масово?' },
  { key: 'bbch', text: 'Яка фаза розвитку культури (BBCH)?' },
  { key: 'heavyRainLast7d', text: 'Чи були сильні опади за останній тиждень?' },
  { key: 'droughtLast14d', text: 'Чи була посуха / спека останні два тижні?' },
  { key: 'recentOperation', text: 'Яка остання операція на полі (посів, підживлення, обробка, обробіток ґрунту)?' },
  { key: 'lowSpot', text: 'Ознака в пониженні рельєфу / де застоюється вода?' },
  { key: 'hasPhoto', text: 'Чи є фото крупним планом і загального вигляду?' }
] as const;

export interface PossibleCause {
  id: string;
  title: string;
  why: string;
  howToCheck: string;
  score: number;
  /** Завжди true: це довідковий список, а не діагноз. */
  needsVerification: true;
}

interface CauseRule {
  id: string;
  title: string;
  howToCheck: string;
  base: number;
  boost: (c: SymptomContext) => Array<[number, string]>;
}

const RULES: Record<SymptomId, CauseRule[]> = {
  uneven_emergence: [
    { id: 'depth', title: 'Нерівномірна глибина загортання', howToCheck: 'Відкопайте насінини на кількох ділянках і виміряйте глибину.', base: 3,
      boost: (c) => (c.recentOperation === 'sowing' ? [[2, 'нещодавній посів']] : []) },
    { id: 'compaction', title: 'Ущільнення ґрунту / кірка', howToCheck: 'Перевірте щільність щупом, наявність кірки після дощу.', base: 2,
      boost: (c) => (c.heavyRainLast7d ? [[2, 'сильні опади могли утворити кірку']] : []) },
    { id: 'moisture', title: 'Нестача або надлишок вологи в зоні насіння', howToCheck: 'Оцініть вологість ґрунту на глибині загортання.', base: 2,
      boost: (c) => [...(c.droughtLast14d ? [[2, 'посушливий період']] as Array<[number, string]> : []), ...(c.lowSpot ? [[1, 'зниження рельєфу']] as Array<[number, string]> : [])] },
    { id: 'seed_quality', title: 'Якість насіння (схожість партії)', howToCheck: 'Звірте документ на партію, за потреби — повторний аналіз схожості.', base: 2, boost: () => [] },
    { id: 'seeder', title: 'Збій сівалки (пропуски, подвійний висів)', howToCheck: 'Перевірте рядки на пропуски по секціях, журнал налаштувань.', base: 2,
      boost: (c) => (c.distribution === 'edges' ? [[2, 'смуги/краї — типово для збою секцій']] : []) }
  ],
  yellowing: [
    { id: 'nutrition', title: 'Нестача елементів живлення (N, S тощо)', howToCheck: 'Аналіз рослин / ґрунту; порівняння з контрольною ділянкою.', base: 3,
      boost: (c) => (c.distribution === 'widespread' ? [[2, 'масове поширення']] : []) },
    { id: 'waterlogging', title: 'Перезволоження, кисневе голодування коренів', howToCheck: 'Огляньте корені й вологість ґрунту в зоні ознаки.', base: 2,
      boost: (c) => [...(c.heavyRainLast7d ? [[2, 'сильні опади']] as Array<[number, string]> : []), ...(c.lowSpot ? [[2, 'зниження рельєфу']] as Array<[number, string]> : [])] },
    { id: 'roots', title: 'Кореневі проблеми (гнилі, шкідники ґрунту)', howToCheck: 'Викопайте рослини, огляньте корені та прикореневу зону.', base: 2,
      boost: (c) => (c.distribution === 'patches' ? [[1, 'осередки']] : []) },
    { id: 'disease', title: 'Хвороба', howToCheck: 'Огляд листків з лупою, фото для агронома; за потреби — лабораторія.', base: 1,
      boost: (c) => (c.distribution === 'patches' ? [[1, 'осередки']] : []) },
    { id: 'variety', title: 'Сортові особливості / фізіологічна реакція', howToCheck: 'Порівняйте з описом сорту й сусідніми ділянками.', base: 1, boost: () => [] },
    { id: 'chemical', title: 'Реакція на обробку (фітотоксичність)', howToCheck: 'Звірте журнал обробок за останні 14 днів і умови застосування.', base: 1,
      boost: (c) => (c.recentOperation === 'protection' ? [[3, 'нещодавня обробка']] : c.distribution === 'edges' ? [[1, 'смуги/перекриття проходів']] : []) }
  ],
  waterlogging: [
    { id: 'rain', title: 'Інтенсивні опади', howToCheck: 'Звірте архів погоди для поля.', base: 2, boost: (c) => (c.heavyRainLast7d ? [[3, 'сильні опади']] : []) },
    { id: 'relief', title: 'Рельєф / знижені ділянки', howToCheck: 'Позначте зону на карті, порівняйте з рельєфом.', base: 2, boost: (c) => (c.lowSpot ? [[3, 'зниження рельєфу']] : []) },
    { id: 'drainage', title: 'Порушений дренаж / ущільнення', howToCheck: 'Перевірте ущільнення й стан дренажу.', base: 2, boost: () => [] }
  ],
  drought: [
    { id: 'precip', title: 'Нестача опадів', howToCheck: 'Архів опадів для поля, вологість ґрунту.', base: 3, boost: (c) => (c.droughtLast14d ? [[3, 'посушливий період']] : []) },
    { id: 'roots', title: 'Обмежена коренева система (ущільнення, шкідники)', howToCheck: 'Огляд коренів і щільності ґрунту.', base: 1, boost: () => [] },
    { id: 'heat', title: 'Тепловий стрес у критичну фазу', howToCheck: 'Звірте фазу BBCH і максимальні температури.', base: 1,
      boost: (c) => (c.bbch !== null && c.bbch !== undefined && c.bbch >= 51 && c.bbch <= 75 ? [[2, 'чутлива фаза (колосіння–налив)']] : []) }
  ],
  weeds: [
    { id: 'history', title: 'Історія поля / запас насіння бур’янів', howToCheck: 'Перевірте журнал минулих сезонів поля.', base: 2, boost: () => [] },
    { id: 'rotation', title: 'Сівозміна та попередник', howToCheck: 'Перевірте попередника та сівозміну.', base: 2, boost: () => [] },
    { id: 'control_gap', title: 'Пропуск контролю (механічного чи іншого)', howToCheck: 'Журнал операцій: обробіток, строки.', base: 2,
      boost: (c) => (c.distribution === 'edges' ? [[1, 'смуги — можливий пропуск']] : []) }
  ],
  leaf_spots: [
    { id: 'fungal', title: 'Можливе грибне ураження', howToCheck: 'Фото крупним планом, агроном / лабораторія. Не діагноз!', base: 2,
      boost: (c) => (c.heavyRainLast7d ? [[2, 'волога погода сприяє хворобам']] : []) },
    { id: 'abiotic', title: 'Абіотичне пошкодження (сонце, мороз, град)', howToCheck: 'Звірте погоду; характер плям на різних ярусах.', base: 1, boost: () => [] },
    { id: 'chemical', title: 'Опік від обробки', howToCheck: 'Журнал обробок і умови застосування.', base: 1,
      boost: (c) => (c.recentOperation === 'protection' || c.recentOperation === 'fertilizing' ? [[3, 'нещодавня обробка/підживлення']] : []) }
  ],
  pest_damage: [
    { id: 'insects', title: 'Комахи-шкідники', howToCheck: 'Обстеження за методикою, підрахунок на рослинах, порівняння з порогом (з джерелом).', base: 3, boost: () => [] },
    { id: 'rodents', title: 'Гризуни', howToCheck: 'Нори, характер погризів, осередки.', base: 1, boost: (c) => (c.distribution === 'patches' ? [[1, 'осередки']] : []) },
    { id: 'birds', title: 'Птахи', howToCheck: 'Характер пошкоджень, краї поля.', base: 1, boost: (c) => (c.distribution === 'edges' ? [[1, 'краї поля']] : []) }
  ],
  lodging: [
    { id: 'weather', title: 'Злива, вітер, град', howToCheck: 'Звірте погоду для поля.', base: 2, boost: (c) => (c.heavyRainLast7d ? [[2, 'сильні опади']] : []) },
    { id: 'density', title: 'Загущення, надлишок азоту', howToCheck: 'Фактична густота, журнал підживлень.', base: 2, boost: (c) => (c.recentOperation === 'fertilizing' ? [[1, 'підживлення']] : []) },
    { id: 'disease', title: 'Ураження основи стебла', howToCheck: 'Огляд нижньої частини стебел.', base: 1, boost: () => [] }
  ],
  machine_failure: [
    { id: 'setup', title: 'Неправильне налаштування', howToCheck: 'Звірте налаштування з інструкцією виробника.', base: 2, boost: () => [] },
    { id: 'breakdown', title: 'Поломка вузла', howToCheck: 'Журнал несправностей техніки.', base: 2, boost: () => [] },
    { id: 'fuel', title: 'Паливо / заправка', howToCheck: 'Облік палива, зупинки.', base: 1, boost: () => [] }
  ]
};

export function contextIsSufficient(c: SymptomContext): boolean {
  return Boolean(c.distribution) && (c.bbch !== undefined && c.bbch !== null);
}

/**
 * Ранжований довідковий список можливих причин. Якщо контексту бракує — повертає порожній
 * список і перелік питань: система не показує одну причину як істину (ТЗ §8.1).
 */
export function possibleCauses(symptom: SymptomId, c: SymptomContext): { causes: PossibleCause[]; missingContext: string[] } {
  const missing: string[] = [];
  if (!c.distribution) missing.push(CONTEXT_QUESTIONS[0].text);
  if (c.bbch === undefined || c.bbch === null) missing.push(CONTEXT_QUESTIONS[1].text);
  if (missing.length) return { causes: [], missingContext: missing };
  const rules = RULES[symptom] ?? [];
  const causes = rules
    .map((r) => {
      const boosts = r.boost(c);
      const score = r.base + boosts.reduce((s, [n]) => s + n, 0);
      const why = boosts.length ? `Враховано: ${boosts.map(([, t]) => t).join(', ')}.` : 'Типова причина для цієї ознаки.';
      return { id: r.id, title: r.title, why, howToCheck: r.howToCheck, score, needsVerification: true as const };
    })
    .sort((a, b) => b.score - a.score);
  return { causes, missingContext: [] };
}
