// Спільні довідники домену: ролі, типи операцій, статуси, тексти. Без залежностей.

export const ROLES = ['student', 'teacher', 'agronomist', 'manager', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_TEXT: Record<Role, string> = {
  student: 'Студент',
  teacher: 'Викладач',
  agronomist: 'Агроном / куратор практики',
  manager: 'Керівник навчального господарства',
  admin: 'Адміністратор'
};

/** Головний адміністратор нової установки (і демо-даних). Пароль RODIVA просить змінити після першого входу. */
export const DEFAULT_ADMIN_EMAIL = 'admin@rodiva.local';
export const DEFAULT_ADMIN_PASSWORD = 'Pole-2026-ADMIN';

/** Ролі в запиті на доступ — у порядку, в якому їх пропонує адміністратору форма підтвердження. */
export const ACCESS_ROLES: Role[] = ['student', 'teacher', 'admin', 'agronomist', 'manager'];

/** Ролі персоналу, які працюють з даними господарства (членство у farm_members). */
export const STAFF_ROLES: Role[] = ['teacher', 'agronomist', 'manager', 'admin'];
/** Ролі, що потребують MFA (ТЗ §15.2, Додаток Г). */
export const MFA_ROLES: Role[] = ['admin', 'agronomist', 'manager', 'teacher'];

export const FARM_TYPES = ['virtual', 'educational', 'real'] as const;
export type FarmType = (typeof FARM_TYPES)[number];
export const FARM_TYPE_TEXT: Record<FarmType, string> = {
  virtual: 'Віртуальне (навчальний стенд)',
  educational: 'Навчальне господарство',
  real: 'Реальне господарство'
};

export const PRIVACY_LEVELS = ['private', 'coarse'] as const;
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];
export const PRIVACY_TEXT: Record<PrivacyLevel, string> = {
  private: 'Приватне: поле бачать лише призначені студенти та працівники господарства',
  coarse: 'Для групи — приблизно: одногрупники бачать лише назву, культуру й розташування з точністю ~1 км, без меж'
};

export const OPERATION_TYPES = ['sowing', 'emergence_check', 'protection', 'fertilizing', 'tillage', 'irrigation', 'harvest', 'other'] as const;
export type OperationType = (typeof OPERATION_TYPES)[number];
export const OPERATION_TYPE_TEXT: Record<OperationType, string> = {
  sowing: 'Посів',
  emergence_check: 'Контроль сходів',
  protection: 'Захист рослин (обробка)',
  fertilizing: 'Внесення добрив',
  tillage: 'Обробіток ґрунту',
  irrigation: 'Зрошення',
  harvest: 'Збір урожаю',
  other: 'Інша операція'
};

export const PLAN_STATUSES = ['draft', 'ready', 'done', 'cancelled'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
export const PLAN_STATUS_TEXT: Record<PlanStatus, string> = {
  draft: 'Чернетка',
  ready: 'Готовий до виконання',
  done: 'Виконано (є факт)',
  cancelled: 'Скасовано'
};

export const CYCLE_STATUS_TEXT: Record<string, string> = {
  planned: 'Заплановано',
  sown: 'Посіяно',
  harvested: 'Зібрано',
  failed: 'Загибель посіву',
  archived: 'В архіві'
};

export const SOIL_STATUS_TEXT: Record<string, string> = {
  known: 'Є аналіз',
  unknown: 'Дані відсутні',
  simulated: 'Навчальний (симуляційний) профіль'
};

export const AREA_SOURCE_TEXT: Record<string, string> = {
  geometry: 'розраховано за межами',
  manual: 'введено вручну'
};

export const WEATHER_SOURCE_TEXT: Record<string, string> = {
  manual: 'спостереження в полі',
  provider: 'метеосервіс',
  none: 'не зафіксовано'
};

/** IPM-картка (ТЗ §9): принципи FAO, без призначення препаратів. */
export const IPM_PRINCIPLES = [
  { title: 'Профілактика', text: 'Стійкі сорти, сівозміна, оптимальні строки посіву, якісне насіння, здорова структура ґрунту.' },
  { title: 'Моніторинг', text: 'Регулярні огляди за методикою, облік на точках, фото, фаза BBCH. Аномалія — привід оглянути, а не діагноз.' },
  { title: 'Пороги', text: 'Рішення про втручання — за порогом шкодочинності з офіційного джерела, а не «на всякий випадок».' },
  { title: 'Нехімічні методи', text: 'Механічні, агротехнічні, біологічні заходи розглядаються першими.' },
  { title: 'Хімічний захист — лише в системі', text: 'Тільки препарати з чинною реєстрацією для культури й об’єкта, за етикеткою та регламентом, з урахуванням погоди й буферних зон.' },
  { title: 'Оцінка результату', text: 'Повторний огляд після заходу, запис у журнал, висновки на наступний сезон.' }
];

export const IPM_SOURCES = [
  { title: 'FAO. Integrated Pest Management', url: 'https://www.fao.org/pest-and-pesticide-management/ipm/integrated-pest-management/en' },
  { title: 'FAO. How to practice IPM', url: 'https://www.fao.org/agriculture/crops/thematic-sitemap/theme/spi/scpi-home/managing-ecosystems/integrated-pest-management/ipm-how/en' },
  { title: 'Мінекономіки. Державний реєстр пестицидів і агрохімікатів', url: 'https://www.me.gov.ua/Documents/Print/b5dbde8a-92ea-4b0e-8710-4cf6634b19e0?lang=uk-UA' }
];

/** Програмна заборона (ТЗ §9.1). Показується біля журналу обробок. */
export const PESTICIDE_PROHIBITION =
  'RODIVA не призначає препарати й норми. Обробку можна записати лише для препарату з перевіреного довідника державного реєстру, з посиланням на офіційний документ (етикетку/регламент) і погодою на момент операції.';

export const SAFETY_DISCLAIMER =
  'Система допомагає приймати рішення, але не замінює агронома, офіційну етикетку препарату, лабораторний аналіз чи нормативно затверджену документацію.';

/** Кадастровий номер земельної ділянки в Україні: 10 цифр (КОАТУУ) : зона : квартал : ділянка. */
export const CADASTRAL_RE = /^\d{10}:\d{2}:\d{3}:\d{4}$/;
export function normalizeCadastral(s: string): string {
  return s.replace(/\s+/g, '').replace(/[–—]/g, ':');
}
