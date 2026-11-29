import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parseRole, tableToRows } from '../src/user-import.js';

test('CSV з Excel: «;», лапки, переноси в лапках, BOM; роздільник «,» і табуляція', () => {
  assert.deepEqual(parseCsv('﻿Email;Ім’я\r\na@b.ua;"Коваль; Олена"\r\n'), [['Email', 'Ім’я'], ['a@b.ua', 'Коваль; Олена']]);
  assert.deepEqual(parseCsv('email,name\na@b.ua,"Мельник ""Петро"""'), [['email', 'name'], ['a@b.ua', 'Мельник "Петро"']]);
  assert.deepEqual(parseCsv('Email\tПІБ\na@b.ua\tБондар Ірина'), [['Email', 'ПІБ'], ['a@b.ua', 'Бондар Ірина']]);
});

test('стовпці за назвами в будь-якому порядку; назва над таблицею; порожні рядки пропускаються', () => {
  const t = [['Список групи АГ-21'], [], ['№', 'Прізвище, ім’я', 'Група', 'E-mail', 'Пароль'], ['1', '  Коваль   Олена ', 'АГ-21', 'Olena@College.Example', ''], [], ['2', 'Мельник Петро', '', 'petro@college.example', '1234']];
  const r = tableToRows(t);
  assert.equal(r.problem, null);
  assert.deepEqual(r.rows, [
    { line: 4, email: 'olena@college.example', display_name: 'Коваль Олена', role: '', password: '', group: 'АГ-21' },
    { line: 6, email: 'petro@college.example', display_name: 'Мельник Петро', role: '', password: '1234', group: '' }
  ]);
});

test('без заголовків — порядок шаблону; без email — зрозуміла помилка', () => {
  assert.equal(tableToRows([['a@b.ua', 'Ім’я Прізвище', 'викладач']]).rows[0].role, 'викладач');
  assert.match(tableToRows([['Прізвище', 'Ім’я'], ['Коваль', 'Олена']]).problem!, /Email/);
  assert.equal(tableToRows([]).problem, 'Файл порожній');
});

test('ролі: українською (і жіночий рід), кодами; порожня — типова; невідома — null', () => {
  assert.equal(parseRole('Студентка', 'teacher'), 'student');
  assert.equal(parseRole('викладачка', 'student'), 'teacher');
  assert.equal(parseRole('Агроном / куратор практики', 'student'), 'agronomist');
  assert.equal(parseRole('Керівник навчального господарства', 'student'), 'manager');
  assert.equal(parseRole('admin', 'student'), 'admin');
  assert.equal(parseRole('', 'teacher'), 'teacher');
  assert.equal(parseRole('директор', 'student'), null);
});
