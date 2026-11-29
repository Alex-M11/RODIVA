// Імпорт користувачів зі списку (Excel або CSV): розбір таблиці, впізнавання стовпців і ролей.
// Спільне для клієнта (попередній перегляд файлу) і сервера (перевірка перед створенням акаунтів).
import { ROLES, type Role } from './domain.js';

/** Стовпці шаблону — у такому порядку RODIVA їх і пропонує. */
export const IMPORT_COLUMNS = ['Email', 'Ім’я', 'Роль', 'Пароль', 'Група'] as const;
export const IMPORT_MAX_ROWS = 1000;

export interface ImportRow {
  /** номер рядка у файлі (з 1, як в Excel) */
  line: number;
  email: string;
  display_name: string;
  role: string;
  password: string;
  group: string;
}

type Key = 'email' | 'display_name' | 'role' | 'password' | 'group';

const norm = (s: string) => s.toLowerCase().replace(/[’'`ʼ]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const ALIASES: Record<Key, string[]> = {
  email: ['email', 'e mail', 'пошта', 'електронна пошта', 'ел пошта', 'емейл', 'імейл', 'mail', 'логін'],
  display_name: ['імя', 'піб', 'name', 'прізвище та імя', 'прізвище імя', 'прізвище імя по батькові', 'прізвище імя та по батькові', 'імя та прізвище', 'користувач', 'студент'],
  role: ['роль', 'role', 'посада'],
  password: ['пароль', 'password', 'початковий пароль'],
  group: ['група', 'group', 'код групи', 'навчальна група']
};

const HEADER: Map<string, Key> = new Map(Object.entries(ALIASES).flatMap(([k, list]) => list.map((a) => [norm(a), k as Key])));

/** CSV з Excel: роздільник «;», «,» або табуляція (визначається за першим рядком), лапки, BOM. */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^﻿/, '');
  const first = s.slice(0, s.search(/\r?\n/) >>> 0 || s.length);
  const count = (c: string) => first.split(c).length - 1;
  const sep = count('\t') > Math.max(count(';'), count(',')) ? '\t' : count(';') >= count(',') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const looksLikeEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());

/**
 * Таблиця → рядки імпорту. Рядок заголовків шукається серед перших 10 (над таблицею може бути назва);
 * без заголовків стовпці беруться в порядку шаблону. Порожні рядки пропускаються.
 */
export function tableToRows(table: string[][]): { rows: ImportRow[]; columns: Partial<Record<Key, number>>; problem: string | null } {
  let headerAt = -1;
  let columns: Partial<Record<Key, number>> = {};
  for (let r = 0; r < Math.min(table.length, 10); r++) {
    const found: Partial<Record<Key, number>> = {};
    table[r].forEach((cell, i) => {
      const k = HEADER.get(norm(String(cell ?? '')));
      if (k && found[k] === undefined) found[k] = i;
    });
    if (found.email !== undefined) {
      headerAt = r;
      columns = found;
      break;
    }
  }
  if (headerAt < 0) {
    const firstData = table.findIndex((r) => r.some((c) => String(c ?? '').trim()));
    if (firstData < 0) return { rows: [], columns: {}, problem: 'Файл порожній' };
    if (!looksLikeEmail(String(table[firstData][0] ?? ''))) {
      return { rows: [], columns: {}, problem: `Не знайдено стовпця «Email». Перший рядок таблиці має містити назви стовпців: ${IMPORT_COLUMNS.join(', ')}.` };
    }
    columns = { email: 0, display_name: 1, role: 2, password: 3, group: 4 };
  }
  const get = (r: string[], k: Key) => (columns[k] === undefined ? '' : String(r[columns[k]!] ?? '').trim());
  const rows: ImportRow[] = [];
  for (let r = headerAt + 1; r < table.length; r++) {
    const row = table[r];
    if (!row.some((c) => String(c ?? '').trim())) continue;
    rows.push({ line: r + 1, email: get(row, 'email').toLowerCase(), display_name: get(row, 'display_name').replace(/\s+/g, ' '), role: get(row, 'role'), password: get(row, 'password'), group: get(row, 'group') });
  }
  return { rows, columns, problem: rows.length ? null : 'У файлі немає рядків з користувачами' };
}

/** «студентка», «Викладач», «teacher», «Агроном / куратор практики» → код ролі; порожньо → fallback. */
export function parseRole(text: string, fallback: Role): Role | null {
  const t = norm(text);
  if (!t) return fallback;
  if ((ROLES as readonly string[]).includes(t)) return t as Role;
  if (/^(студ|учн|здобув)/.test(t)) return 'student';
  if (/^(виклад|вчител|педагог|майст)/.test(t)) return 'teacher';
  if (/^(агроном|куратор)/.test(t)) return 'agronomist';
  if (/^(керівн|завідув|менедж)/.test(t)) return 'manager';
  if (/^(адмін|администр)/.test(t)) return 'admin';
  return null;
}
