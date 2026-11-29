// Демо-дані модулів V2: склад (номенклатура, кілька партій для FIFO, строки придатності, паливо),
// техніка (мотогодини, планове/виконане ТО, несправність, заправка), операція з матеріалами.
import type pg from 'pg';
import { one, query } from './pool.js';
import type { AuthUser } from '../http/core.js';
import { createFact } from '../modules/records/records.service.js';
import { addMachineEvent, refreshMachine } from '../modules/machinery/machinery.service.js';
import { knownCropIds, parseRegistryCsv, writeEditionProducts } from '../modules/protection/registry.service.js';
import { computeEvidence } from '../modules/learning/assignments.routes.js';
import type { Step } from '../../../shared/src/learning.js';
import { createHash, randomBytes } from 'node:crypto';
import { seedGuide } from './seed-guide.js';
import { seedSatelliteDemo } from './seed-satellite.js';
import { demoPhotoPng } from '../modules/photos/png.js';
import { writePhotoData } from '../modules/photos/store.js';
import { createObservation, reviewObservation } from '../modules/observations/observations.service.js';
import { loadGuide } from '../modules/ai/guide.routes.js';
import { demoClassify } from '../modules/ai/providers.js';
import { AI_DEFAULT_THRESHOLD, hexToHsv, hueBin, isRecognized, toHypotheses, type PhotoFeatures } from '../../../shared/src/guide.js';

/** Навчальний курс-приклад: кроки «теорія → приклад → задача → практика → перевірка → рефлексія». */
const COURSE_LESSONS: Array<{ title: string; steps: Step[] }> = [
  {
    title: 'Підготовка до посіву озимої пшениці',
    steps: [
      { id: 'theory', kind: 'theory', title: 'Що перевірити перед посівом', body: 'Готовність до посіву — це не «дата в календарі», а набір умов: поле з межами й відомим попередником, ґрунтовий аналіз або позначка «невідомо», партія насіння з документом, справна сівалка з налаштуваннями, погодні умови й план з нормою та глибиною.\n\nRODIVA показує готовність як OK / Warning / Blocked за чек-листом (ТЗ, Додаток А). Попередження не забороняють посів, але кожне має бути свідомим рішенням агронома.' },
      { id: 'example', kind: 'example', title: 'Приклад: поле №3 «Біля ставу»', body: 'Попередник — горох, ґрунтовий аналіз є, партія ПШ-2026-014 з посівним сертифікатом, сівалка СВ-02 справна. План: 220 кг/га, глибина 4 см, міжряддя 15 см. Готовність — OK, посів відбувся 25.09.2026.' },
      {
        id: 'task', kind: 'task', title: 'Задача на даних навчального господарства',
        body: 'Розрахуйте норму висіву (кг/га) для партії ПШ-2026-014: бажана густота 450 рослин/м², очікувані польові втрати 15 %. Масу 1000 насінин, схожість і чистоту візьміть з документа партії (показано нижче). Відповідь округліть до цілого.',
        task: { calculator: 'seeding_rate', inputs: { targetPlants: 450, expectedLoss: 15 }, bind: { tsw: 'tsw_g', germination: 'declared_germination_pct', purity: 'purity_pct' }, lot_code: 'ПШ-2026-014', output: 'rateKgHa', tolerance_pct: 2 }
      },
      { id: 'practice', kind: 'practice', title: 'Практика: план посіву на своєму полі', body: 'Відкрийте закріплене поле й складіть план посіву: дата, норма (можна з калькулятора), глибина, сівалка, партія насіння. Подивіться, що каже чек-лист готовності.', link: '/learning' },
      {
        id: 'quiz', kind: 'quiz', title: 'Перевірка', body: 'Оберіть правильні відповіді.',
        questions: [
          { id: 'q1', type: 'single', text: 'Що робить RODIVA, якщо ґрунтового аналізу немає?', options: ['Забороняє посів', 'Показує попередження і пропонує позначити «невідомо»', 'Підставляє середні значення регіону'], correct: 1, explanation: 'Невідомі дані не підміняються середніми — система чесно показує попередження.' },
          { id: 'q2', type: 'multi', text: 'Що з переліку входить у факт посіву як польовий сеанс?', options: ['Глибина на контрольних точках', 'Погода на момент посіву', 'Прогноз урожайності', 'Проблеми й зупинки'], correct: [0, 1, 3], explanation: 'Урожайність — результат сезону, а не частина факту посіву.' },
          { id: 'q3', type: 'numeric', text: 'Скільки насінин/м² потрібно висіяти для 450 рослин/м² при посівній придатності 90 % і польових втратах 10 %? (ціле число)', correct: 556, tolerance: 2, unit: 'насінин/м²', explanation: '450 ÷ (0,9 × 0,9) ≈ 556.' }
        ]
      },
      { id: 'reflection', kind: 'reflection', title: 'Рефлексія', body: 'Що у вашому плані посіву найбільше залежить від документів на партію насіння і чому?' }
    ]
  },
  {
    title: 'Контроль сходів і польова схожість',
    steps: [
      { id: 'theory', kind: 'theory', title: 'Методика підрахунку', body: 'Сходи рахують на кількох облікових ділянках по діагоналі поля: рамкою 0,25 м² або на відрізку рядка. Польова схожість = рослин/м² ÷ висіяно насінин/м² × 100. Без методики число не має сенсу — її записують разом із підрахунком.' },
      { id: 'example', kind: 'example', title: 'Приклад розрахунку', body: 'На 4 рамках по 0,25 м² нараховано 11, 12, 9 і 10 рослин: 42 рослини на 1 м². Висіяно 55 насінин/м² — польова схожість 76 %.' },
      {
        id: 'quiz', kind: 'quiz', title: 'Перевірка', body: '',
        questions: [
          { id: 'q1', type: 'numeric', text: 'Висіяно 520 насінин/м², нараховано 437 рослин/м². Яка польова схожість, %? (до цілого)', correct: 84, tolerance: 1, unit: '%', explanation: '437 ÷ 520 × 100 ≈ 84 %.' },
          { id: 'q2', type: 'single', text: 'Коли контроль сходів у RODIVA з’являється в агрокалендарі?', options: ['Одразу після створення плану', 'Після факту посіву — за строками культури', 'Лише після збору'], correct: 1 }
        ]
      },
      { id: 'reflection', kind: 'reflection', title: 'Рефлексія', body: 'Чому польова схожість на краях поля часто нижча, і що це означає для розміщення облікових ділянок?' }
    ]
  }
];

/** Навчальна вибірка реєстру: УМОВНІ препарати з вигаданими номерами — лише для демонстрації звірки журналу. */
export const DEMO_REGISTRY_CSV = [
  'registration_number;name;kind;product_class;active_substances;formulation;registrant;valid_until;status;hazard_class;label_url;restrictions;crop_id;crop_text;target;rate_min;rate_max;rate_unit;max_applications;phi_days;timing',
  'НАВЧ-0001;Гербіцид навчальний «Д-демо» (умовний препарат);pesticide;herbicide;умовна речовина А, 480 г/л;КЕ;Навчальний реєстрант (вигаданий);2029-12-31;active;3;;Навчальний запис: не для застосування;winter_wheat;Пшениця озима;Однорічні дводольні бур’яни;0,8;1,0;l_ha;1;60;Восени у фазі 1–3 листки культури або навесні у фазі кущення',
  'НАВЧ-0001;Гербіцид навчальний «Д-демо» (умовний препарат);pesticide;herbicide;умовна речовина А, 480 г/л;КЕ;Навчальний реєстрант (вигаданий);2029-12-31;active;3;;Навчальний запис: не для застосування;maize;Кукурудза;Однорічні дводольні бур’яни;1,0;1,2;l_ha;1;60;У фазі 3–5 листків культури',
  'НАВЧ-0002;Фунгіцид навчальний «Ф-демо» (умовний препарат);pesticide;fungicide;умовна речовина Б, 250 г/л;ЕМ;Навчальний реєстрант (вигаданий);2028-06-30;active;3;;Навчальний запис: не для застосування;winter_wheat;Пшениця озима;Септоріоз листя, борошниста роса;0,5;0,75;l_ha;2;30;Профілактично або при перших ознаках хвороби',
  'НАВЧ-0002;Фунгіцид навчальний «Ф-демо» (умовний препарат);pesticide;fungicide;умовна речовина Б, 250 г/л;ЕМ;Навчальний реєстрант (вигаданий);2028-06-30;active;3;;Навчальний запис: не для застосування;winter_rapeseed;Ріпак озимий;Альтернаріоз, фомоз;0,5;0,7;l_ha;2;40;Восени у фазі 4–6 листків або навесні до цвітіння',
  'НАВЧ-0003;Інсектицид навчальний «І-демо» (умовний препарат);pesticide;insecticide;умовна речовина В, 100 г/л;КС;Навчальний реєстрант (вигаданий);2027-12-31;active;2;;"Навчальний запис: не для застосування; небезпечний для бджіл (умовно)";winter_rapeseed;Ріпак озимий;Ріпаковий квіткоїд;0,1;0,15;l_ha;2;30;До цвітіння культури, у вечірні години',
  'НАВЧ-0003;Інсектицид навчальний «І-демо» (умовний препарат);pesticide;insecticide;умовна речовина В, 100 г/л;КС;Навчальний реєстрант (вигаданий);2027-12-31;active;2;;Навчальний запис: не для застосування;winter_wheat;Пшениця озима;Клоп шкідлива черепашка, попелиці;0,1;0,15;l_ha;2;30;За перевищення порогу шкодочинності',
  'НАВЧ-0004;Гербіцид навчальний «Старий-демо» (умовний препарат, реєстрацію не продовжено);pesticide;herbicide;умовна речовина Г, 600 г/л;ВР;Навчальний реєстрант (вигаданий);2026-06-30;expired;3;;Навчальний приклад протермінованої реєстрації;winter_wheat;Пшениця озима;Однорічні дводольні бур’яни;0,5;0,7;l_ha;1;60;Навесні у фазі кущення',
  'НАВЧ-0005;Фунгіцид навчальний «Скасований-демо» (умовний препарат);pesticide;fungicide;умовна речовина Д, 125 г/л;КС;Навчальний реєстрант (вигаданий);2030-12-31;revoked;2;;Навчальний приклад скасованої реєстрації;sunflower;Соняшник;Фомопсис;0,8;1,0;l_ha;1;30;У фазі 6–8 листків'
].join('\n');

export interface SeedV2Input {
  farmId: string;
  groupId: string;
  users: Record<string, string>;
  fieldIds: Record<string, string>;
  machinery: Record<string, string>;
  lots: Record<string, string>;
  cycles: Record<string, string>;
}

const as = (id: string, role: AuthUser['role'], name: string): AuthUser => ({ id, role, email: `${role}@rodiva.local`, displayName: name, sessionId: 'seed', mfaEnabled: false, mfaVerified: false });

export async function seedExtensions(db: pg.PoolClient, s: SeedV2Input): Promise<Record<string, unknown>> {
  const manager = as(s.users.manager, 'manager', 'Ірина');
  const agro = as(s.users.agronomist, 'agronomist', 'Петро');
  const student = as(s.users.student, 'student', 'Олена');
  const lot = async (cat: string, name: string, code: string, qty: number, unit: string, received: string, extra: { expires?: string; doc?: string; storage?: string } = {}) =>
    (await one<{ id: string }>(
      `INSERT INTO input_lots (farm_id, category, name, lot_code, quantity_value, quantity_unit, received_at, expires_at, storage_location, document_ref, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [s.farmId, cat, name, code, qty, unit, received, extra.expires ?? null, extra.storage ?? 'Склад №1', extra.doc ?? null, s.users.manager],
      db
    ))!.id;

  // ── Склад: друга партія селітри (FIFO), ЗЗР зі строком придатності, паливо, мінімальні запаси
  const lots = {
    fertilizer2: await lot('fertilizer', 'Аміачна селітра N 34,4 % (демо)', 'ДБ-2026-002', 6, 't', '2026-09-12', { doc: 'Накладна №131 (демо)' }),
    herbicide: await lot('pesticide', 'Гербіцид навчальний «Д-демо» (умовний препарат)', 'ЗЗР-2026-004', 20, 'l', '2026-04-02', { expires: '2026-10-25', storage: 'Склад ЗЗР (замикається)', doc: 'Накладна №52 (демо)' }),
    herbicideOld: await lot('pesticide', 'Гербіцид навчальний «Д-демо» (умовний препарат)', 'ЗЗР-2025-011', 3, 'l', '2025-05-10', { expires: '2026-09-01', storage: 'Склад ЗЗР (замикається)' }),
    diesel: await lot('fuel', 'Дизельне паливо', 'ПММ-2026-009', 3000, 'l', '2026-08-01', { storage: 'Паливозаправний пункт', doc: 'ТТН №2291 (демо)' })
  };
  await query(`UPDATE products SET min_stock_value = 2000 WHERE farm_id = $1 AND category = 'fertilizer'`, [s.farmId], db);
  await query(`UPDATE products SET min_stock_value = 25 WHERE farm_id = $1 AND category = 'pesticide'`, [s.farmId], db);
  await query(`UPDATE products SET min_stock_value = 500 WHERE farm_id = $1 AND category = 'fuel'`, [s.farmId], db);
  await query(`UPDATE products SET min_stock_value = 1000 WHERE farm_id = $1 AND category = 'seed' AND crop_id = 'winter_wheat'`, [s.farmId], db);

  // ── Техніка: показники мотогодин, плани ТО (окремо від виконаного), історія
  const m = s.machinery;
  for (const [id, hours, at] of [[m.tractor, 3420, '2026-10-01T15:00:00Z'], [m.seeder, 610, '2026-09-25T14:00:00Z'], [m.sprayer, 880, '2026-09-10T12:00:00Z'], [m.combine, 2100, '2026-09-28T18:00:00Z']] as const) {
    await query(`INSERT INTO machine_events (machinery_id, kind, occurred_at, hours_reading, description, source, created_by) VALUES ($1, 'hours_reading', $2, $3, 'Показник з журналу обліку (демо)', 'import', $4)`, [id, at, hours, s.users.manager], db);
  }
  const plan = async (machine: string, kind: string, title: string, dueDate: string | null, dueHours: number | null, checklist: string[]) =>
    (await one<{ id: string }>(
      `INSERT INTO maintenance_plans (machinery_id, kind, title, due_date, due_hours, checklist, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [machine, kind, title, dueDate, dueHours, JSON.stringify(checklist), s.users.manager],
      db
    ))!.id;
  const tractorPlanDone = await plan(m.tractor, 'service', 'ТО-2 (500 мотогод)', null, 3300, ['Заміна моторної оливи й фільтрів', 'Перевірка тиску в шинах', 'Змащення шарнірів']);
  await addMachineEvent(db, manager, m.tractor, {
    kind: 'service_done', occurred_at: '2026-08-15T09:00:00Z', hours_reading: 3305, plan_id: tractorPlanDone,
    description: 'ТО-2: замінено оливу, паливний і повітряний фільтри; тиск у шинах відрегульовано.', performed_by_name: 'Сервісна бригада (демо)'
  }, null);
  await plan(m.tractor, 'service', 'ТО-3 (1000 мотогод)', null, 3800, ['Регулювання клапанів', 'Перевірка гідросистеми', 'Заміна гідравлічного фільтра']);
  await plan(m.tractor, 'inspection', 'Щозмінний огляд перед виїздом', '2026-10-10', null, ['Рівень оливи й охолоджувальної рідини', 'Освітлення', 'Гальма']);
  await plan(m.seeder, 'seasonal_prep', 'Підготовка сівалки до весняної кампанії', '2027-03-01', null, ['Калібрування висівних апаратів', 'Перевірка сошників', 'Заміна зношених дисків']);
  await plan(m.sprayer, 'service', 'Сезонне ТО обприскувача й перевірка форсунок', '2026-09-30', null, ['Перевірка витрати кожної форсунки', 'Очищення фільтрів', 'Перевірка манометра']);
  await plan(m.combine, 'seasonal_prep', 'Післясезонне ТО комбайна', '2026-11-15', 2150, ['Очищення від рослинних решток', 'Консервація', 'Перевірка ременів']);

  // несправність на комбайні (незначна) — повідомила студентка-практикантка
  await addMachineEvent(db, student, m.combine, {
    kind: 'fault', occurred_at: '2026-09-28T17:30:00Z', severity: 'minor', hours_reading: 2100,
    description: 'Підтікання оливи з гідроциліндра жатки — крапає після зупинки.'
  }, null);
  // заправка трактора зі складу
  await addMachineEvent(db, manager, m.tractor, { kind: 'fuel', occurred_at: '2026-09-20T07:00:00Z', fuel: { value: 180, unit: 'l' }, fuel_lot_id: lots.diesel, hours_reading: 3390 }, null);
  for (const id of Object.values(m)) await refreshMachine(db, id);

  // ── Підживлення ріпаку №7 із селітри: 4,7 т розподіляються FIFO — 3 т зі старішої партії, 1,7 т з новішої
  const fert = await one<{ id: string }>(`SELECT id FROM products WHERE farm_id = $1 AND category = 'fertilizer'`, [s.farmId], db);
  const r = await createFact(db, agro, {
    type: 'fertilizing', crop_cycle_id: s.cycles.rape7, performed_from: '2026-09-22T06:00:00Z', performed_to: '2026-09-22T12:30:00Z',
    operator_name: 'Механізатор (демо)', machinery_id: m.tractor, area_ha: 31.5,
    weather: { source: 'manual', temp_c: 12, wind_ms: 3, conditions: 'хмарно, без опадів' },
    params: { product_name: 'Аміачна селітра N 34,4 %', rate: { value: 150, unit: 'kg_ha' }, nutrient_note: 'Осіннє підживлення ≈ 52 кг д.р. N/га (навчальний приклад)' },
    ext: { materials: [{ product_id: fert!.id, quantity: { value: 4.7, unit: 't' } }], machine_hours: { start: 3398, end: 3405.5 } }
  } as any, null);
  // ── Реєстр ЗЗР: навчальна вибірка, опублікована (перевірка — агроном, публікація — адміністратор)
  const parsed = parseRegistryCsv(DEMO_REGISTRY_CSV, await knownCropIds(db));
  if (parsed.errors.length) throw new Error(`Демо-реєстр: ${JSON.stringify(parsed.errors)}`);
  const edition = await one<{ id: string }>(
    `INSERT INTO registry_editions (title, source_url, published_at, notes, is_demo, created_by) VALUES ($1, $2, '2026-10-01', $3, true, $4) RETURNING id`,
    [
      'Навчальна вибірка за структурою Державного реєстру пестицидів і агрохімікатів (умовні препарати)',
      'https://www.me.gov.ua/Documents/Print/b5dbde8a-92ea-4b0e-8710-4cf6634b19e0?lang=uk-UA',
      'Демонстраційні записи з вигаданими назвами й номерами. Для реальної роботи імпортуйте актуальну редакцію з офіційного джерела.',
      s.users.agronomist
    ],
    db
  );
  await writeEditionProducts(db, edition!.id, parsed.products, 'replace');
  await query(
    `UPDATE registry_editions SET status = 'published', reviewed_by = $2, reviewed_at = now(), published_by = $3, activated_at = now(), checked_at = $4 WHERE id = $1`,
    [edition!.id, s.users.agronomist, s.users.admin, new Date().toISOString().slice(0, 10)],
    db
  );
  await query(`UPDATE products SET registry_number = 'НАВЧ-0001' WHERE farm_id = $1 AND category = 'pesticide'`, [s.farmId], db);

  // Обробка гербіцидом на №3 (північна половина): препарат з довідника, норма в межах регламенту, партія зі складу за FIFO
  const herb = await one<{ id: string }>(`SELECT id FROM products WHERE farm_id = $1 AND category = 'pesticide'`, [s.farmId], db);
  const reg = await one<{ id: string }>(`SELECT id FROM registry_products WHERE edition_id = $1 AND registration_number = 'НАВЧ-0001'`, [edition!.id], db);
  const use = await one<{ id: string }>(`SELECT id FROM registry_uses WHERE product_id = $1 AND crop_id = 'winter_wheat'`, [reg!.id], db);
  const treatment = await createFact(db, agro, {
    type: 'protection', crop_cycle_id: s.cycles.wheat3, performed_from: '2026-10-02T15:00:00Z', performed_to: '2026-10-02T17:30:00Z',
    operator_name: 'Механізатор (демо)', machinery_id: m.sprayer, area_ha: 12,
    weather: { source: 'manual', temp_c: 14, wind_ms: 2.5, humidity_pct: 70, conditions: 'хмарно, без опадів' },
    params: { product_name: 'Гербіцид навчальний «Д-демо» (умовний препарат)', product_rate: { value: 0.9, unit: 'l_ha' }, target: 'Однорічні дводольні бур’яни', bbch: 12, zone: 'північна половина поля', buffer_notes: 'Буферна смуга 20 м від ставу не оброблялась' },
    ext: { registry_product_id: reg!.id, registry_use_id: use!.id, materials: [{ product_id: herb!.id, quantity: { value: 10.8, unit: 'l' } }] }
  } as any, null);
  // ── Навчання: курс, практичні роботи, огляд поля за маршрутом
  const course = await one<{ id: string }>(
    `INSERT INTO courses (title, summary, author_id, farm_id, status, published_at, source_note) VALUES ($1, $2, $3, $4, 'published', now(), $5) RETURNING id`,
    ['Посівна кампанія озимої пшениці', 'Від готовності до посіву до контролю сходів — з даними навчального господарства.', s.users.teacher, s.farmId, 'Навчальний матеріал кафедри (демо); методики — у калькуляторах із джерелами'],
    db
  );
  for (const [i, l] of COURSE_LESSONS.entries()) {
    await query('INSERT INTO course_lessons (course_id, position, title, steps) VALUES ($1, $2, $3, $4)', [course!.id, i + 1, l.title, JSON.stringify(l.steps)], db);
  }
  await query('INSERT INTO course_groups (course_id, group_id, assigned_by) VALUES ($1, $2, $3)', [course!.id, s.groupId, s.users.teacher], db);
  const due = (days: number) => new Date(Date.now() + days * 86400000).toISOString();
  const sowing = await one(
    `INSERT INTO assignments (group_id, kind, title, description, params, criteria, max_score, due_at, required, status, created_by, starts_at)
     VALUES ($1, 'sowing_campaign', 'Посівна кампанія: озима пшениця', $2, $3, $4, 100, $5, true, 'published', $6, '2026-09-01') RETURNING *`,
    [
      s.groupId,
      'Складіть план посіву на закріпленому полі, перевірте готовність, зафіксуйте фактичний посів і контроль сходів. Порівняйте план із фактом і поясніть відхилення.',
      JSON.stringify({ crop_id: 'winter_wheat', season_year: 2027, target_density: 450 }),
      JSON.stringify([
        { id: 'plan', text: 'План посіву з нормою, глибиною й партією насіння', points: 30 },
        { id: 'fact', text: 'Факт посіву: глибина на контрольних точках, погода, проблеми', points: 30 },
        { id: 'emergence', text: 'Контроль сходів з методикою', points: 20 },
        { id: 'analysis', text: 'Аналіз відхилень плану від факту', points: 20 }
      ]),
      due(30),
      s.users.teacher
    ],
    db
  );
  await query('INSERT INTO assignment_fields (assignment_id, user_id, field_id) VALUES ($1, $2, $3), ($1, $4, $5)', [sowing.id, s.users.student, s.fieldIds.f3, s.users.student2, s.fieldIds.f1], db);
  const evidence = await computeEvidence(db, sowing, s.users.student);
  await query(
    `INSERT INTO submissions (assignment_id, user_id, status, answer, evidence, submitted_at, history) VALUES ($1, $2, 'submitted', $3, $4, now(), $5)`,
    [sowing.id, s.users.student, 'Норма у факті на 2 % вища за план: калібрування котушок дало 225 кг/га. Глибина в межах 3,5–4,5 см. Зупинка на 3-й секції могла дати смугу рідших сходів — перевірю під час контролю сходів.',
      JSON.stringify({ ...evidence, snapshot_at: new Date().toISOString() }), JSON.stringify([{ at: new Date().toISOString(), action: 'submitted', late: false }])],
    db
  );
  await query(
    `INSERT INTO assignments (group_id, kind, title, description, params, max_score, due_at, required, status, created_by)
     VALUES ($1, 'observations', 'Щотижневі спостереження за посівами', 'Щонайменше 3 спостереження з фото й фазою BBCH на полях господарства.', $2, 12, $3, false, 'published', $4)`,
    [s.groupId, JSON.stringify({ min_count: 3 }), due(14), s.users.teacher],
    db
  );
  const boundary = await one<{ b: any }>('SELECT boundary AS b FROM fields WHERE id = $1', [s.fieldIds.f3], db);
  const ring = boundary!.b.coordinates[0] as number[][];
  const lerp = (a: number[], b: number[], t: number) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const centre = [ring.slice(0, -1).reduce((x, p) => x + p[0], 0) / (ring.length - 1), ring.slice(0, -1).reduce((y, p) => y + p[1], 0) / (ring.length - 1)];
  const pts = [0.25, 0.5, 0.75].map((t, i) => {
    const [lon, lat] = lerp(lerp(ring[0], ring[2], t), centre, 0.2);
    return { id: `P${i + 1}`, label: `Т${i + 1}`, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, note: i === 0 ? 'Південний край — смуга після зупинки сівалки' : null };
  });
  const insp = await one<{ id: string }>(
    `INSERT INTO inspection_tasks (group_id, field_id, title, instructions, points, due_date, required, created_by) VALUES ($1, $2, $3, $4, $5, $6, true, $7) RETURNING id`,
    [s.groupId, s.fieldIds.f3, 'Огляд сходів по діагоналі поля №3', 'На кожній точці: фото рядка, фаза BBCH, густота на 0,25 м² (рамка). Південний край — окремо опишіть смугу після зупинки сівалки.', JSON.stringify(pts), due(5).slice(0, 10), s.users.teacher],
    db
  );
  await query('INSERT INTO inspection_assignees (task_id, user_id) VALUES ($1, $2)', [insp!.id, s.users.student], db);

  // ── Довідник-визначник і ШІ-сканер (демо-модель): розпізнавання → вибір → перевірка агрономом
  await seedGuide(db);
  const ai = await seedAiDemo(db, s);

  // ── Супутник: навчальний синтетичний ряд NDVI (позначений як демо) і підказка «огляньте зону»
  await seedSatelliteDemo(db, s.fieldIds);

  return { ...ai, lots, fertilizingFactId: r.fact.id, fertilizerProductId: fert!.id, registryEditionId: edition!.id, treatmentFactId: treatment.fact.id, courseId: course!.id, sowingAssignmentId: sowing.id, inspectionTaskId: insp!.id };
}

/** Колірні ознаки умовного фото (так само їх рахує клієнт: частки насичених пікселів у 12 кошиках відтінку). */
function featuresOf(colors: Array<[string, number]>): PhotoFeatures {
  const hue = new Array(12).fill(0);
  let plant = 0;
  for (const [hex, share] of colors) {
    const c = hexToHsv(hex);
    if (c.s >= 0.2 && c.v >= 0.15) hue[hueBin(c.h)] += share;
    if (c.s >= 0.2 && c.h >= 40 && c.h <= 170) plant += share;
  }
  return { hue: hue.map((x) => Math.round(x * 1000) / 1000), brightness: 128, sharpness: 420, plant_share: Math.round(plant * 100) / 100, width: 96, height: 72 };
}

async function seedPhoto(db: pg.PoolClient, owner: string, fieldId: string | null, bg: string, spot: string): Promise<string> {
  const data = demoPhotoPng(bg, spot);
  const key = `${randomBytes(16).toString('hex')}.png`;
  await writePhotoData(db, key, data);
  const row = await one<{ id: string }>(
    `INSERT INTO photos (id, owner_id, field_id, mime, bytes, width, height, sha256, storage_key, metadata_removed)
     VALUES (gen_random_uuid(), $1, $2, 'image/png', $3, 96, 72, $4, $5, true) RETURNING id`,
    [owner, fieldId, data.length, createHash('sha256').update(data).digest('hex'), key],
    db
  );
  return row!.id;
}

async function seedAiDemo(db: pg.PoolClient, s: SeedV2Input): Promise<Record<string, string>> {
  const entries = await loadGuide(db);
  const model = await one<{ id: string }>(
    `INSERT INTO ai_models (provider, task, name, version, classes_ref, metrics_json, status)
     VALUES ('demo', $1, 'rodiva-demo-colour', '0.1.0-demo', 'guide_entries (довідник-визначник RODIVA)', $2, 'testing') RETURNING id`,
    ['weed', JSON.stringify({ note: 'Демонстраційна модель за кольором кадру; на тестовому наборі коледжу не оцінювалась і видів не розрізняє.' })],
    db
  );
  const modelDisease = await one<{ id: string }>(
    `INSERT INTO ai_models (provider, task, name, version, classes_ref, metrics_json, status)
     VALUES ('demo', 'disease', 'rodiva-demo-colour', '0.1.0-demo', 'guide_entries (довідник-визначник RODIVA)', $1, 'testing') RETURNING id`,
    [JSON.stringify({ note: 'Демонстраційна модель за кольором кадру; на тестовому наборі коледжу не оцінювалась і видів не розрізняє.' })],
    db
  );
  const student = as(s.users.student, 'student', 'Олена Студентенко');
  const student2 = as(s.users.student2, 'student', 'Марко Практикант');
  const agro = as(s.users.agronomist, 'agronomist', 'Петро Агрономенко');
  const mk = async (u: AuthUser, field: string, task: 'weed' | 'disease', modelId: string, colors: Array<[string, number]>, bg: string, spot: string, choice: string, at: string, note: string) => {
    const photo = await seedPhoto(db, u.id, field, bg, spot);
    const features = featuresOf(colors);
    const hyps = toHypotheses(demoClassify(task, features, entries), entries.filter((e) => e.kind === task));
    const entry = entries.find((e) => e.id === choice)!;
    const chosen = hyps.find((h) => h.guide_id === choice);
    const obs = await createObservation(db, u, {
      field_id: field, category: task, symptom: task === 'weed' ? 'weeds' : 'leaf_spots',
      description: [`Обрано: ${entry.name}${chosen ? ` (ШІ-підказка, ${Math.round(chosen.confidence * 100)} %)` : ' (з визначника)'}.`, `Гіпотези ШІ (rodiva-demo-colour 0.1.0-demo, демо-модель): ${hyps.map((h) => `${h.name} — ${Math.round(h.confidence * 100)} %`).join('; ')}.`, `Примітка: ${note}`].join('\n'),
      photo_ids: [photo], observed_at: at, status: 'needs_review', guide_id: choice, distribution: 'patches', severity: 2
    } as any, null);
    const det = await one<{ id: string }>(
      `INSERT INTO ai_detections (user_id, field_id, observation_id, model_id, task, photo_id, quality, top_k_json, confidence, recognized, threshold, user_choice, status, created_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'needs_review', $13, 40) RETURNING id`,
      [u.id, field, obs.observation.id, modelId, task, photo, JSON.stringify({ features, hints: [] }), JSON.stringify(hyps), hyps[0]?.confidence ?? null,
        isRecognized(hyps, AI_DEFAULT_THRESHOLD), AI_DEFAULT_THRESHOLD, choice, at],
      db
    );
    return { observationId: obs.observation.id as string, detectionId: det!.id };
  };
  // Студентка сфотографувала куртину бур’яну з колючими листками й рожевими кошиками на полі №3
  const weed = await mk(student, s.fieldIds.f3, 'weed', model!.id, [['#5f8f45', 0.55], ['#b35fa6', 0.3], ['#c9b48e', 0.15]], '#5f8f45', '#b35fa6', 'cirsium-arvense', '2026-10-03T10:20:00Z', 'Куртина біля ставу, приблизно 3×4 м.');
  await query(
    `INSERT INTO observation_comments (observation_id, author_id, kind, body, created_at) VALUES ($1, $2, 'request_info', $3, '2026-10-03T14:05:00Z')`,
    [weed.observationId, s.users.agronomist, 'Сфотографуйте, будь ласка, корінь і нижні листки зблизька — так легше відрізнити осот рожевий від осоту жовтого (у жовтого — молочний сік).'],
    db
  );
  await query(`UPDATE observations SET info_requested_at = '2026-10-03T14:05:00Z' WHERE id = $1`, [weed.observationId], db);
  // Практикант помітив білий наліт на листках сходів ячменю/пшениці на полі №1 — агроном підтвердив
  const mildew = await mk(student2, s.fieldIds.f1, 'disease', modelDisease!.id, [['#7aa957', 0.6], ['#f4f4ef', 0.35], ['#333333', 0.05]], '#7aa957', '#f4f4ef', 'blumeria-graminis', '2026-10-02T09:40:00Z', 'Наліт на нижніх листках, легко стирається пальцем.');
  await reviewObservation(db, agro, mildew.observationId, { status: 'confirmed', note: 'Так, борошниста роса: подушечки нальоту стираються. Стежте за розвитком — поки поодиноко.', guide_id: 'blumeria-graminis' } as any, null);
  return { aiWeedObservationId: weed.observationId, aiWeedDetectionId: weed.detectionId, aiMildewObservationId: mildew.observationId };
}
