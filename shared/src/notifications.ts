// Правила сповіщень (ТЗ §31.2–31.4). Одна функція вирішує, чи доставляти сповіщення —
// і сервер, і клієнт (локальні нагадування) викликають саме її. Тому вимкнене
// «не надходить ні локально, ні з сервера».
import { DEFAULT_TZ, isQuietTime, minutesInTz, zonedTimeToUtc, dateInTz, addDays } from './dates.js';

export type NotificationCategory =
  | 'sowing_harvest'
  | 'scouting'
  | 'weather'
  | 'ai_agronomist'
  | 'learning'
  | 'nearby'
  | 'system'
  | 'resources'
  | 'tips';

export type Channel = 'in_app' | 'push' | 'email' | 'telegram';

export const CATEGORIES: Array<{ id: NotificationCategory; title: string; description: string; defaultOn: boolean }> = [
  { id: 'sowing_harvest', title: 'Посів і збір', description: 'Посів зафіксовано, наближення та початок вікна збору', defaultOn: true },
  { id: 'scouting', title: 'Огляди', description: 'Контроль сходів і планові огляди на шкідників, хвороби, бур’яни', defaultOn: true },
  { id: 'weather', title: 'Погода', description: 'Заморозки та інші погодні попередження', defaultOn: true },
  { id: 'ai_agronomist', title: 'ШІ та агроном', description: 'Підтвердження чи виправлення ваших записів агрономом', defaultOn: true },
  { id: 'learning', title: 'Навчання', description: 'Дедлайни практичних робіт і завдань', defaultOn: true },
  { id: 'nearby', title: 'Осередки поруч', description: 'Підтверджені шкідники чи хвороби на сусідніх полях', defaultOn: false },
  { id: 'system', title: 'Системні', description: 'Синхронізація, конфлікти записів, безпека акаунта', defaultOn: true },
  { id: 'resources', title: 'Техніка і склад', description: 'Планове ТО, несправності, запаси нижче мінімуму, строки придатності', defaultOn: true },
  { id: 'tips', title: 'Поради та новини', description: 'Нові матеріали курсів, поради', defaultOn: false }
];

export const CHANNELS: Array<{ id: Channel; title: string }> = [
  { id: 'in_app', title: 'У застосунку' },
  { id: 'push', title: 'Push у браузері' },
  { id: 'email', title: 'Email' },
  { id: 'telegram', title: 'Telegram-бот' }
];

export interface NotificationSettings {
  allEnabled: boolean;
  categories: Record<NotificationCategory, boolean>;
  mutedFieldIds: string[];
  mutedCropIds: string[];
  quietFrom: string | null; // 'ГГ:ХХ'
  quietTo: string | null;
  /** Критичні погодні попередження можуть обходити тихі години — і це теж вимикається. */
  criticalBypassQuiet: boolean;
  channels: Record<Channel, boolean>;
  /** Ліміт некритичних сповіщень на добу; решта — у денний дайджест. */
  dailyLimit: number;
  digestEnabled: boolean;
  /** Година надсилання дайджесту. */
  digestTime: string;
  timezone: string;
}

export function defaultSettings(timezone = DEFAULT_TZ): NotificationSettings {
  return {
    allEnabled: true,
    categories: Object.fromEntries(CATEGORIES.map((c) => [c.id, c.defaultOn])) as Record<NotificationCategory, boolean>,
    mutedFieldIds: [],
    mutedCropIds: [],
    quietFrom: '21:00',
    quietTo: '07:00',
    criticalBypassQuiet: true,
    channels: { in_app: true, push: false, email: false, telegram: false },
    dailyLimit: 3,
    digestEnabled: true,
    digestTime: '18:00',
    timezone
  };
}

/** Нормалізація довільних (можливо, неповних) налаштувань зі сховища. */
export function normalizeSettings(raw: Partial<NotificationSettings> | null | undefined, timezone = DEFAULT_TZ): NotificationSettings {
  const d = defaultSettings(timezone);
  if (!raw) return d;
  return {
    ...d,
    ...raw,
    categories: { ...d.categories, ...(raw.categories ?? {}) },
    channels: { ...d.channels, ...(raw.channels ?? {}), in_app: true },
    mutedFieldIds: Array.isArray(raw.mutedFieldIds) ? raw.mutedFieldIds : [],
    mutedCropIds: Array.isArray(raw.mutedCropIds) ? raw.mutedCropIds : [],
    dailyLimit: Number.isInteger(raw.dailyLimit) && (raw.dailyLimit as number) >= 1 && (raw.dailyLimit as number) <= 20 ? (raw.dailyLimit as number) : d.dailyLimit
  };
}

export interface NotificationCandidate {
  category: NotificationCategory;
  fieldId?: string | null;
  cropId?: string | null;
  /** Критичне погодне попередження (заморозок тощо). */
  critical?: boolean;
  /** Запланований момент. */
  fireAt: Date;
}

export type DeliveryDecision =
  | { action: 'deliver'; at: Date; channels: Channel[] }
  | { action: 'defer'; until: Date; reason: 'quiet_hours' }
  | { action: 'digest'; reason: 'daily_limit' }
  | { action: 'suppress'; reason: 'all_disabled' | 'category_disabled' | 'field_muted' | 'crop_muted' };

export const SUPPRESS_REASON_TEXT: Record<string, string> = {
  all_disabled: 'усі сповіщення вимкнено',
  category_disabled: 'категорію вимкнено',
  field_muted: 'сповіщення для поля вимкнено',
  crop_muted: 'сповіщення для культури вимкнено',
  quiet_hours: 'тихі години',
  daily_limit: 'денний ліміт — у дайджест'
};

/** Кінець тихих годин після моменту `at` (у поясі користувача). */
export function quietEnd(at: Date, s: NotificationSettings): Date {
  const tz = s.timezone || DEFAULT_TZ;
  const today = dateInTz(at, tz);
  const end = zonedTimeToUtc(today, s.quietTo ?? '07:00', tz);
  return end.getTime() > at.getTime() ? end : zonedTimeToUtc(addDays(today, 1), s.quietTo ?? '07:00', tz);
}

/**
 * Рішення про доставку. `sentToday` — скільки некритичних сповіщень уже доставлено сьогодні
 * (у поясі користувача). Порядок перевірок важливий: головний перемикач вимикає все,
 * навіть критичні попередження (ТЗ §31.3, Додаток Г).
 */
export function decideDelivery(settings: NotificationSettings, n: NotificationCandidate, now: Date, sentToday: number): DeliveryDecision {
  const s = settings;
  if (!s.allEnabled) return { action: 'suppress', reason: 'all_disabled' };
  if (!s.categories[n.category]) return { action: 'suppress', reason: 'category_disabled' };
  if (n.fieldId && s.mutedFieldIds.includes(n.fieldId)) return { action: 'suppress', reason: 'field_muted' };
  if (n.cropId && s.mutedCropIds.includes(n.cropId)) return { action: 'suppress', reason: 'crop_muted' };

  const at = n.fireAt.getTime() > now.getTime() ? n.fireAt : now;
  const minutes = minutesInTz(at, s.timezone || DEFAULT_TZ);
  const inQuiet = isQuietTime(minutes, s.quietFrom, s.quietTo);
  const bypass = Boolean(n.critical && s.criticalBypassQuiet);
  if (inQuiet && !bypass) return { action: 'defer', until: quietEnd(at, s), reason: 'quiet_hours' };

  if (!n.critical && s.digestEnabled && sentToday >= s.dailyLimit) return { action: 'digest', reason: 'daily_limit' };

  const channels = (Object.keys(s.channels) as Channel[]).filter((c) => s.channels[c]);
  return { action: 'deliver', at, channels: channels.length ? channels : ['in_app'] };
}

export function categoryTitle(c: string): string {
  return CATEGORIES.find((x) => x.id === c)?.title ?? c;
}

/** Категорія для події агрокалендаря. */
export function categoryForEvent(type: string): NotificationCategory {
  switch (type) {
    case 'sowing':
    case 'harvest_approach_14':
    case 'harvest_approach_3':
    case 'harvest_window':
      return 'sowing_harvest';
    default:
      return 'scouting';
  }
}
