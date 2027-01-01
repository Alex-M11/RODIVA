// Мінімальна бібліотека валідації без залежностей. Однакові правила на клієнті й сервері,
// повідомлення — людською мовою з конкретною дією (ТЗ §20 «Помилки»).
import { checkRange, isUnit, type Quantity, type Unit, unitLabel } from './units.js';

export interface Issue {
  path: string;
  message: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };

export interface Schema<T> {
  parse(input: unknown, path?: string): Result<T>;
  /** Для опційних полів: undefined дозволено. */
  readonly isOptional?: boolean;
}

/** Схема опційного поля (у типі об'єкта — властивість з «?»). */
export interface OptionalSchema<T> extends Schema<T | undefined> {
  readonly isOptional: true;
  readonly __optional: true;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

type OptionalKeys<S> = { [K in keyof S]: S[K] extends OptionalSchema<any> ? K : never }[keyof S];
type RequiredKeys<S> = Exclude<keyof S, OptionalKeys<S>>;
type Prettify<T> = { [K in keyof T]: T[K] } & {};
export type ObjectOutput<S> = Prettify<{ [K in RequiredKeys<S>]: Infer<S[K]> } & { [K in OptionalKeys<S>]?: Exclude<Infer<S[K]>, undefined> }>;

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (path: string, message: string): Result<never> => ({ ok: false, issues: [{ path, message }] });

function schema<T>(parse: (input: unknown, path: string) => Result<T>, isOptional = false): Schema<T> {
  return { parse: (input, path = '') => parse(input, path), isOptional };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]{2,}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidDateString(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export const v = {
  string(opts: { min?: number; max?: number; trim?: boolean; pattern?: RegExp; patternMessage?: string; label?: string } = {}): Schema<string> {
    const { min = 0, max = 10000, trim = true } = opts;
    return schema((input, path) => {
      if (typeof input !== 'string') return fail(path, 'Потрібен текст');
      const s = trim ? input.trim() : input;
      if (s.length < min) return fail(path, min <= 1 ? 'Заповніть це поле' : `Щонайменше ${min} символів`);
      if (s.length > max) return fail(path, `Не більше ${max} символів`);
      if (opts.pattern && !opts.pattern.test(s)) return fail(path, opts.patternMessage ?? 'Неправильний формат');
      // керувальні символи (крім переносу рядка й табуляції) не приймаємо
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s)) return fail(path, 'Текст містить недопустимі символи');
      return ok(s);
    });
  },

  email(): Schema<string> {
    return schema((input, path) => {
      if (typeof input !== 'string') return fail(path, 'Вкажіть email');
      const s = input.trim().toLowerCase();
      if (s.length > 254 || !EMAIL_RE.test(s)) return fail(path, 'Перевірте email: має бути на кшталт name@example.com');
      return ok(s);
    });
  },

  number(opts: { min?: number; max?: number; int?: boolean } = {}): Schema<number> {
    return schema((input, path) => {
      const n = typeof input === 'string' && input.trim() !== '' ? Number(input.replace(',', '.')) : input;
      if (typeof n !== 'number' || !Number.isFinite(n)) return fail(path, 'Потрібне число');
      if (opts.int && !Number.isInteger(n)) return fail(path, 'Потрібне ціле число');
      if (opts.min !== undefined && n < opts.min) return fail(path, `Не менше ${opts.min}`);
      if (opts.max !== undefined && n > opts.max) return fail(path, `Не більше ${opts.max}`);
      return ok(n);
    });
  },

  boolean(): Schema<boolean> {
    return schema((input, path) => (typeof input === 'boolean' ? ok(input) : fail(path, 'Потрібно так/ні')));
  },

  literal<T extends string | number | boolean>(value: T): Schema<T> {
    return schema((input, path) => (input === value ? ok(value) : fail(path, 'Неприпустиме значення')));
  },

  enum<T extends string>(values: readonly T[], message = 'Оберіть значення зі списку'): Schema<T> {
    return schema((input, path) => (typeof input === 'string' && (values as readonly string[]).includes(input) ? ok(input as T) : fail(path, message)));
  },

  uuid(): Schema<string> {
    return schema((input, path) => (typeof input === 'string' && UUID_RE.test(input) ? ok(input.toLowerCase()) : fail(path, 'Неправильний ідентифікатор')));
  },

  date(opts: { min?: string; max?: string } = {}): Schema<string> {
    return schema((input, path) => {
      if (typeof input !== 'string' || !isValidDateString(input)) return fail(path, 'Вкажіть дату у форматі РРРР-ММ-ДД');
      if (opts.min && input < opts.min) return fail(path, `Дата не раніше ${opts.min}`);
      if (opts.max && input > opts.max) return fail(path, `Дата не пізніше ${opts.max}`);
      return ok(input);
    });
  },

  datetime(): Schema<string> {
    return schema((input, path) => {
      if (typeof input !== 'string' || input.length > 40) return fail(path, 'Вкажіть дату й час');
      const d = new Date(input);
      if (Number.isNaN(d.getTime())) return fail(path, 'Вкажіть дату й час');
      if (d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2100) return fail(path, 'Дата поза допустимим діапазоном');
      return ok(d.toISOString());
    });
  },

  time(): Schema<string> {
    return schema((input, path) => (typeof input === 'string' && TIME_RE.test(input) ? ok(input) : fail(path, 'Вкажіть час у форматі ГГ:ХХ')));
  },

  quantity(units: readonly Unit[], opts: { positive?: boolean; min?: number; max?: number } = {}): Schema<Quantity> {
    return schema((input, path) => {
      if (!input || typeof input !== 'object') return fail(path, 'Вкажіть значення та одиницю');
      const raw = input as Record<string, unknown>;
      const value = typeof raw.value === 'string' ? Number(String(raw.value).replace(',', '.')) : raw.value;
      if (typeof value !== 'number' || !Number.isFinite(value)) return fail(path, 'Вкажіть число');
      if (!isUnit(raw.unit)) return fail(path, 'Оберіть одиницю вимірювання');
      if (!units.includes(raw.unit)) return fail(path, `Допустимі одиниці: ${units.map(unitLabel).join(', ')}`);
      const qv: Quantity = { value, unit: raw.unit };
      const rangeErr = checkRange(qv, { positive: opts.positive });
      if (rangeErr) return fail(path, rangeErr);
      if (opts.min !== undefined && value < opts.min) return fail(path, `Не менше ${opts.min} ${unitLabel(raw.unit)}`);
      if (opts.max !== undefined && value > opts.max) return fail(path, `Не більше ${opts.max} ${unitLabel(raw.unit)}`);
      return ok(qv);
    });
  },

  array<T>(item: Schema<T>, opts: { min?: number; max?: number } = {}): Schema<T[]> {
    const { min = 0, max = 1000 } = opts;
    return schema((input, path) => {
      if (!Array.isArray(input)) return fail(path, 'Потрібен список');
      if (input.length < min) return fail(path, min === 1 ? 'Додайте хоча б один елемент' : `Щонайменше ${min} елементів`);
      if (input.length > max) return fail(path, `Не більше ${max} елементів`);
      const out: T[] = [];
      const issues: Issue[] = [];
      input.forEach((el, i) => {
        const r = item.parse(el, `${path}[${i}]`);
        if (r.ok) out.push(r.value);
        else issues.push(...r.issues);
      });
      return issues.length ? { ok: false, issues } : ok(out);
    });
  },

  object<S extends Record<string, Schema<unknown>>>(
    shape: S,
    opts: { strict?: boolean } = {}
  ): Schema<ObjectOutput<S>> {
    return schema((input, path) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(path, 'Неправильні дані запиту');
      const obj = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      const issues: Issue[] = [];
      if (opts.strict) {
        for (const key of Object.keys(obj)) {
          if (!(key in shape)) issues.push({ path: path ? `${path}.${key}` : key, message: 'Невідоме поле' });
        }
      }
      for (const [key, s] of Object.entries(shape)) {
        const p = path ? `${path}.${key}` : key;
        const val = obj[key];
        if (val === undefined && s.isOptional) continue;
        if (val === undefined) {
          issues.push({ path: p, message: 'Заповніть це поле' });
          continue;
        }
        const r = s.parse(val, p);
        if (r.ok) {
          if (r.value !== undefined) out[key] = r.value;
        } else issues.push(...r.issues);
      }
      return issues.length ? { ok: false, issues } : ok(out as ObjectOutput<S>);
    });
  },

  optional<T>(s: Schema<T>): OptionalSchema<T> {
    // null/'' для простого опційного поля трактуються як «не задано»; для nullable — передаються далі
    const passNull = (s as { acceptsNull?: boolean }).acceptsNull === true;
    return {
      parse: (input: unknown, path = '') =>
        input === undefined || ((input === null || input === '') && !passNull) ? ok(undefined) : s.parse(input, path),
      isOptional: true,
      __optional: true
    } as OptionalSchema<T>;
  },

  nullable<T>(s: Schema<T>): Schema<T | null> {
    const sch = schema<T | null>((input, path) => (input === null || input === '' ? ok(null) : s.parse(input, path)));
    return Object.assign(sch, { acceptsNull: true });
  },

  /** Довільний JSON-об'єкт обмеженого розміру (для метаданих, які перевіряються окремо). */
  record(maxBytes = 20000): Schema<Record<string, unknown>> {
    return schema((input, path) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(path, 'Потрібен об’єкт');
      if (JSON.stringify(input).length > maxBytes) return fail(path, 'Забагато даних');
      return ok(input as Record<string, unknown>);
    });
  },

  refine<T>(s: Schema<T>, check: (value: T) => string | null): Schema<T> {
    return schema((input, path) => {
      const r = s.parse(input, path);
      if (!r.ok) return r;
      const msg = check(r.value);
      return msg ? fail(path, msg) : r;
    }, s.isOptional);
  },

  any(): Schema<unknown> {
    return schema((input) => ok(input));
  }
};

export const PASSWORD_MIN = 4;

/** «4 символи», «5 символів», «21 символ» */
export function symbolsWord(n: number): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return 'символ';
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return 'символи';
  return 'символів';
}

/** Родовий відмінок після «від»: «від 1 символу», «від 4 символів», «від 21 символу» */
export function symbolsFrom(n: number): string {
  return n % 10 === 1 && n % 100 !== 11 ? 'символу' : 'символів';
}

/**
 * Пароль — на вибір користувача: від min символів (типово 4; адміністратор може збільшити в налаштуваннях коледжу),
 * до 200, без інших вимог. Від підбору захищають обмеження спроб входу й тимчасове блокування акаунта.
 * Другий аргумент (email) лишився для сумісності викликів.
 */
/**
 * Найпоширеніші паролі (перші, які пробують під час перебору й «credential stuffing»). Перевіряються лише тоді,
 * коли адміністратор увімкнув «Заборонити поширені паролі» — типово вимкнено (правило коледжу — лише довжина).
 */
const COMMON_PASSWORDS = new Set([
  '1234', '12345', '123456', '1234567', '12345678', '123456789', '1234567890', '0000', '00000', '000000', '1111', '11111', '111111',
  '2222', '5555', '6666', '7777', '8888', '9999', '1212', '121212', '123123', '112233', '4321', '54321', '654321', '987654321',
  '666666', '777777', '888888', '999999', '1q2w3e', '1q2w3e4r', '1q2w3e4r5t', 'qwer', 'qwert', 'qwerty', 'qwerty123', 'qwertyuiop',
  'asdf', 'asdfgh', 'zxcvbn', 'qazwsx', 'abc123', 'abcd', 'password', 'password1', 'pass', 'passw0rd', 'admin', 'admin123',
  'root', 'test', 'test123', 'guest', 'user', 'login', 'welcome', 'letmein', 'iloveyou', 'monkey', 'dragon', 'football',
  'йцукен', 'йцук', 'пароль', 'привіт', 'привет', 'україна', 'ukraine', 'kyiv', 'rodiva', 'rodiva123', 'pole-2026-demo', 'pole-2026-admin'
]);

/** Паролі, опубліковані в інструкціях і демо-даних: їх не можна встановлювати як справжні (на відміну від «поширених»). */
const PUBLISHED_PASSWORDS = ['pole-2026-demo', 'pole-2026-admin'];
export const isPublishedPassword = (pw: string): boolean => PUBLISHED_PASSWORDS.includes(pw.trim().toLowerCase());

export function isCommonPassword(pw: string): boolean {
  const p = pw.trim().toLowerCase();
  // один символ, що повторюється (aaaa, 0000…), і прості послідовності — так само легко вгадати
  return COMMON_PASSWORDS.has(p) || /^(.)\1+$/.test(p) || '01234567890'.includes(p) || '9876543210'.includes(p) || 'abcdefghijklmnopqrstuvwxyz'.includes(p);
}

export function passwordProblem(pw: string, _email?: string, min = PASSWORD_MIN, blockCommon = false): string | null {
  if (typeof pw !== 'string' || pw.length < min) return `Пароль має містити щонайменше ${min} ${symbolsWord(min)}`;
  if (pw.length > 200) return 'Пароль задовгий (до 200 символів)';
  if (isPublishedPassword(pw)) return 'Цей пароль опубліковано в інструкції RODIVA — його знає будь-хто. Придумайте власний.';
  if (blockCommon && isCommonPassword(pw)) return 'Цей пароль надто поширений — його вгадують першим. Придумайте інший.';
  return null;
}

export function issuesToText(issues: Issue[]): string {
  return issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ');
}
