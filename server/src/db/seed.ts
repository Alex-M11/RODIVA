// Демо-дані (синтетичні; межі полів — умовні). Пароль для всіх демо-акаунтів: Pole-2026-demo.
// Сценарій ТЗ §31: посів озимої пшениці на полі №3 25.09.2026 → вікно збору 10.07–25.07.2027.
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { closePool, one, query, tx } from './pool.js';
import { hashPassword } from '../modules/identity/passwords.js';
import { createPlan } from '../modules/agronomy/plans.service.js';
import { createFact, createHarvest } from '../modules/records/records.service.js';
import { createObservation, reviewObservation } from '../modules/observations/observations.service.js';
import { ensureSeason } from '../modules/agronomy/agronomy.routes.js';
import { polygonAreaHa, polygonCentroid, type Polygon } from '../../../shared/src/geo.js';
import type { AuthUser } from '../http/core.js';
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD, type Role } from '../../../shared/src/domain.js';
import { registerExtensions } from '../extensions.js';
import { seedExtensions } from './seed-v2.js';
import { CROPS_SOURCE_ID, ensureReferenceData } from './reference.js';

export const DEMO_PASSWORD = 'Pole-2026-demo';

function rect(lon: number, lat: number, wM: number, hM: number, skew = 0): Polygon {
  const dLat = hM / 111320;
  const dLon = wM / (111320 * Math.cos((lat * Math.PI) / 180));
  const s = skew / (111320 * Math.cos((lat * Math.PI) / 180));
  return {
    type: 'Polygon',
    coordinates: [[
      [lon, lat], [lon + dLon, lat], [lon + dLon + s, lat + dLat], [lon + s, lat + dLat], [lon, lat]
    ].map(([x, y]) => [Math.round(x * 1e7) / 1e7, Math.round(y * 1e7) / 1e7] as [number, number])]
  };
}

const asUser = (id: string, role: Role, name = 'demo'): AuthUser => ({ id, role, email: `${role}@rodiva.local`, displayName: name, sessionId: 'seed', mfaEnabled: false, mfaVerified: false });

async function seedReference(db: pg.PoolClient): Promise<void> {
  await ensureReferenceData(db);
  // навчальні (вигадані) сорти — лише в демо-даних; «Колосок-Демо» має 288–303 дні — приклад ТЗ §31 (25.09 → 10.07–25.07)
  await query(
    `INSERT INTO sources (id, title, publisher, url, document_date, checked_at, owner, region, applicability, version)
     VALUES ($1, 'Навчальні (вигадані) сорти й гібриди RODIVA', 'RODIVA', NULL, '2026-09-01', '2026-10-10', NULL, NULL,
             'Лише для демо-даних: сортів не існує, значення умовні (приклад ТЗ §31). Не для рішень.', 1)
     ON CONFLICT (id) DO NOTHING`,
    [CROPS_SOURCE_ID],
    db
  );
  await query(
    `INSERT INTO varieties (crop_id, name, originator, maturity_group, veg_days_min, veg_days_max, gdd_required, registry_ref, source_id, status) VALUES
      ('winter_wheat', 'Колосок-Демо', 'Навчальний (вигаданий) сорт', 'середньостиглий', 288, 303, NULL, NULL, $1, 'draft'),
      ('winter_wheat', 'Степова-Демо', 'Навчальний (вигаданий) сорт', 'ранньостиглий', 282, 296, NULL, NULL, $1, 'draft'),
      ('winter_rapeseed', 'Злато-Демо', 'Навчальний (вигаданий) гібрид', 'середньоранній', NULL, NULL, NULL, NULL, $1, 'draft'),
      ('maize', 'Зерно-Демо ФАО 300', 'Навчальний (вигаданий) гібрид', 'ФАО 300', 125, 140, 1100, NULL, $1, 'draft'),
      ('sunflower', 'Сонце-Демо', 'Навчальний (вигаданий) гібрид', 'середньоранній', NULL, NULL, NULL, NULL, $1, 'draft')
     ON CONFLICT (crop_id, name) DO NOTHING`,
    [CROPS_SOURCE_ID],
    db
  );
  await query(`INSERT INTO app_settings (key, value) VALUES ('demo.seeded', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = now()`, [], db);
}

export interface SeedResult {
  users: Record<'student' | 'student2' | 'teacher' | 'agronomist' | 'manager' | 'admin', string>;
  farmId: string;
  groupId: string;
  fieldIds: Record<'f1' | 'f2' | 'f3' | 'f5' | 'f7', string>;
  cycles: Record<'wheat3' | 'maize2' | 'rapeseed7' | 'wheat1' | 'sunflower5', string>;
  planWheat3: string;
  lots: Record<'wheat' | 'wheat2' | 'rapeseed' | 'maize' | 'fertilizer', string>;
  machinery: Record<'tractor' | 'seeder' | 'sprayer' | 'combine', string>;
  /** пароль демо-адміністратора: опублікований (локальна розробка, тести) або унікальний (сервер, доступний іншим) */
  adminPassword: string;
  extra: Record<string, unknown>;
}

/** Унікальний пароль демо-адміністратора: на сервері, до якого можуть під’єднатися інші, опублікований не годиться. */
export function uniqueAdminPassword(): string {
  return 'Demo-' + randomBytes(12).toString('base64url');
}

/** db — виконати в уже відкритій транзакції (майстер демо: «замок» першого налаштування й наповнення разом). */
export async function seed(opts: { quiet?: boolean; adminPassword?: string; db?: pg.PoolClient } = {}): Promise<SeedResult> {
  registerExtensions();
  // робочий режим (лаунчер, хостинг): демо-адміністратор отримує унікальний пароль — опублікований
  // Pole-2026-ADMIN знає кожен, і першим «змінити пароль» міг би будь-хто з мережі
  const adminPassword = opts.adminPassword ?? (process.env.NODE_ENV === 'production' ? uniqueAdminPassword() : DEFAULT_ADMIN_PASSWORD);
  const published = adminPassword === DEFAULT_ADMIN_PASSWORD;
  const pw = await hashPassword(DEMO_PASSWORD);
  const run = async (db: pg.PoolClient): Promise<SeedResult> => {
    await seedReference(db);
    const mk = async (email: string, name: string, role: Role, year: number | null = null) =>
      (await one<{ id: string }>(
        `INSERT INTO users (email, display_name, role, password_hash, study_year, consent_version, consent_at) VALUES ($1, $2, $3, $4, $5, '2026-10-01', now())
         ON CONFLICT (lower(email)) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
        [email, name, role, pw, year],
        db
      ))!.id;
    // головний адміністратор — з тим самим паролем, що й у робочій установці (DEFAULT_ADMIN_PASSWORD)
    const adminPw = await hashPassword(adminPassword);
    const users = {
      student: await mk('student@rodiva.local', 'Олена Студентенко', 'student', 3),
      student2: await mk('student2@rodiva.local', 'Марко Практикант', 'student', 2),
      teacher: await mk('teacher@rodiva.local', 'Ірина Викладачук', 'teacher'),
      agronomist: await mk('agronomist@rodiva.local', 'Петро Агрономенко', 'agronomist'),
      manager: await mk('manager@rodiva.local', 'Оксана Господаренко', 'manager'),
      admin: await mk(DEFAULT_ADMIN_EMAIL, 'Адміністратор RODIVA', 'admin')
    };
    await query('UPDATE users SET password_hash = $2, password_is_default = $3 WHERE id = $1', [users.admin, adminPw, published], db);
    // Робочий режим (лаунчер з RODIVA_DEMO=1, хостинг з AUTO_SEED, будь-який інший шлях): сервер доступний іншим,
    // тож демо-адміністратор задає власний пароль під час першого входу — одне правило для всіх способів наповнення
    if (process.env.NODE_ENV === 'production' || !published) await query('UPDATE users SET password_must_change = true WHERE id = $1', [users.admin], db);

    const farm = await one<{ id: string }>(
      `INSERT INTO farms (name, type, region, timezone, responsible_user_id, created_by) VALUES
        ('Навчальне господарство коледжу (демо)', 'educational', 'Київська обл. (умовно)', 'Europe/Kyiv', $1, $2) RETURNING id`,
      [users.agronomist, users.admin],
      db
    );
    const farmId = farm!.id;
    for (const u of [users.teacher, users.agronomist, users.manager]) {
      await query('INSERT INTO farm_members (farm_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [farmId, u], db);
    }
    const group = await one<{ id: string }>(
      `INSERT INTO groups (farm_id, name, join_code, teacher_id) VALUES ($1, 'АГ-31 (демо)', 'DEMO2026', $2) RETURNING id`,
      [farmId, users.teacher],
      db
    );
    for (const u of [users.student, users.student2]) await query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)', [group!.id, u], db);
    await ensureSeason(db, farmId, 2026);
    await ensureSeason(db, farmId, 2027);

    const lon0 = 30.105;
    const lat0 = 49.795;
    const mkField = async (name: string, poly: Polygon, privacy: 'private' | 'coarse', creator: string, extra: Record<string, unknown> = {}) => {
      const area = polygonAreaHa(poly);
      const [clon, clat] = polygonCentroid(poly);
      const r = await one<{ id: string }>(
        `INSERT INTO fields (farm_id, name, boundary, area_ha, area_source, geometry_area_ha, geometry_source, geometry_updated_at, centroid_lon, centroid_lat,
                             soil_type, soil_status, privacy_level, created_by, soil_unknown_marked_at)
         VALUES ($1, $2, $3, $4, 'geometry', $4, 'demo', now(), $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [farmId, name, JSON.stringify(poly), area, clon, clat, extra.soil_type ?? 'чорнозем типовий (умовно)', extra.soil_status ?? 'unknown', privacy, creator, extra.soil_unknown ? new Date() : null],
        db
      );
      return r!.id;
    };
    const fieldIds = {
      f1: await mkField('№1 Дослідне', rect(lon0, lat0, 420, 300), 'coarse', users.teacher, { soil_status: 'simulated' }),
      f2: await mkField('№2 Кукурудзяне', rect(lon0 + 0.0075, lat0, 520, 380), 'private', users.agronomist, { soil_status: 'known' }),
      f3: await mkField('№3 Біля ставу', rect(lon0, lat0 + 0.0045, 600, 400, 40), 'private', users.teacher, { soil_status: 'known' }),
      f5: await mkField('№5 За лісосмугою', rect(lon0 + 0.0095, lat0 + 0.006, 450, 350), 'private', users.teacher, { soil_unknown: true }),
      f7: await mkField('№7 Ріпакове', rect(lon0 + 0.0175, lat0 + 0.002, 700, 450), 'private', users.agronomist, { soil_status: 'known' })
    };
    const assign = (f: string, u: string) => query('INSERT INTO field_assignments (field_id, user_id, assigned_by) VALUES ($1, $2, $3)', [f, u, users.teacher], db);
    await assign(fieldIds.f3, users.student);
    await assign(fieldIds.f5, users.student);
    await assign(fieldIds.f1, users.student2);

    // Проблемна зона на полі №5: перезволоження в пониженні
    const c5 = await one<{ lat: number; lon: number }>('SELECT centroid_lat AS lat, centroid_lon AS lon FROM fields WHERE id = $1', [fieldIds.f5], db);
    await query(
      `INSERT INTO field_zones (field_id, kind, geometry, note, created_by) VALUES ($1, 'waterlogging', $2, $3, $4)`,
      [fieldIds.f5, JSON.stringify({ type: 'Point', coordinates: [c5!.lon, c5!.lat] }), 'Після дощів у пониженні біля лісосмуги стоїть вода — техніка обходить', users.agronomist],
      db
    );

    // Аналізи ґрунту
    const soil = (fieldId: string, sampled: string, lab: string | null, simulated: boolean, metrics: unknown[]) =>
      query(`INSERT INTO soil_tests (field_id, sampled_at, lab, source, is_simulated, metrics, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [fieldId, sampled, lab, simulated ? 'Навчальний профіль (симуляція)' : 'Протокол лабораторії (демо)', simulated, JSON.stringify(metrics), users.agronomist], db);
    await soil(fieldIds.f3, '2025-08-20', 'Лабораторія ґрунтознавства (демо)', false, [
      { name: 'pH', value: 6.4, unit: 'ph', method: 'ДСТУ ISO 10390 (сольова витяжка)' },
      { name: 'Гумус', value: 3.9, unit: 'pct', method: 'за Тюріним' },
      { name: 'P₂O₅', value: 112, unit: 'mg_kg', method: 'за Чиріковим' }
    ]);
    await soil(fieldIds.f2, '2024-03-15', 'Лабораторія ґрунтознавства (демо)', false, [{ name: 'pH', value: 6.8, unit: 'ph', method: 'ДСТУ ISO 10390' }]);
    await soil(fieldIds.f7, '2025-07-30', 'Лабораторія ґрунтознавства (демо)', false, [{ name: 'pH', value: 6.6, unit: 'ph', method: 'ДСТУ ISO 10390' }]);
    await soil(fieldIds.f1, '2026-09-01', null, true, [{ name: 'pH', value: 6.0, unit: 'ph', method: 'навчальний сценарій' }]);

    // Техніка
    const mach = async (type: string, model: string, code: string, extra: Record<string, unknown> = {}) =>
      (await one<{ id: string }>(
        `INSERT INTO machinery (farm_id, type, model, year, asset_code, hours, status, working_width_m, sections, last_service_at, next_service_hours, next_service_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [farmId, type, model, extra.year ?? 2018, code, extra.hours ?? 1200, extra.status ?? 'ready', extra.width ?? null, extra.sections ?? null,
          extra.last ?? '2026-08-15', extra.nextHours ?? null, extra.nextDate ?? null, users.manager],
        db
      ))!.id;
    const machinery = {
      tractor: await mach('tractor', 'Трактор колісний 180 к.с. (демо)', 'ТР-01', { hours: 3420, nextHours: 3500, year: 2016 }),
      seeder: await mach('seeder', 'Сівалка зернова механічна 6 м (демо)', 'СВ-02', { hours: 610, width: 6, sections: 4, nextDate: '2027-03-01' }),
      sprayer: await mach('sprayer', 'Обприскувач причіпний 24 м (демо)', 'ОП-03', { hours: 880, width: 24, sections: 7, status: 'maintenance_due', nextDate: '2026-09-30' }),
      combine: await mach('combine', 'Комбайн зернозбиральний (демо)', 'КМ-04', { hours: 2100, nextDate: '2027-06-15', year: 2014 })
    };

    // Партії насіння й матеріалів
    const wheatVar = await one<{ id: string }>("SELECT id FROM varieties WHERE crop_id = 'winter_wheat' AND name = 'Колосок-Демо'", [], db);
    const maizeVar = await one<{ id: string }>("SELECT id FROM varieties WHERE crop_id = 'maize' AND name = 'Зерно-Демо ФАО 300'", [], db);
    const rapeVar = await one<{ id: string }>("SELECT id FROM varieties WHERE crop_id = 'winter_rapeseed'", [], db);
    const lot = async (cat: string, name: string, crop: string | null, variety: string | null, code: string, qty: number, unit: string, extra: Record<string, unknown> = {}) =>
      (await one<{ id: string }>(
        `INSERT INTO input_lots (farm_id, category, name, crop_id, variety_id, lot_code, quantity_value, quantity_unit, declared_germination_pct, purity_pct, tsw_g,
                                 checked_at, certificate_number, certificate_source, certificate_ref, certificate_checked_at, storage_location, received_at, document_ref, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING id`,
        [farmId, cat, name, crop, variety, code, qty, unit, extra.germ ?? null, extra.purity ?? null, extra.tsw ?? null, extra.checked ?? null, extra.cert ?? null,
          extra.certSource ?? 'none', extra.certRef ?? null, extra.certChecked ?? null, extra.storage ?? 'Склад №1', extra.received ?? '2026-08-20', extra.doc ?? null, users.manager],
        db
      ))!.id;
    const lots = {
      wheat: await lot('seed', 'Пшениця озима «Колосок-Демо», еліта', 'winter_wheat', wheatVar!.id, 'ПШ-2026-014', 6000, 'kg', {
        germ: 94, purity: 99, tsw: 42, checked: '2026-08-25', cert: 'ДЕМО-СЕРТ-0142', certSource: 'registry',
        certRef: 'Реєстр посівних сертифікатів (демо-запис ДЕМО-СЕРТ-0142)', certChecked: '2026-09-01', doc: 'Посівний сертифікат (демо)'
      }),
      wheat2: await lot('seed', 'Пшениця озима «Колосок-Демо», 1 репродукція', 'winter_wheat', wheatVar!.id, 'ПШ-2026-015', 2500, 'kg', {
        germ: 88, purity: 98, tsw: 40, checked: '2026-08-25', cert: 'Протокол лабораторії №77 (демо)', certSource: 'paper', certChecked: '2026-08-28'
      }),
      rapeseed: await lot('seed', 'Ріпак озимий «Злато-Демо»', 'winter_rapeseed', rapeVar!.id, 'РП-2026-003', 180, 'kg', {
        germ: 92, purity: 99, tsw: 5.2, checked: '2026-08-01', cert: 'ДЕМО-СЕРТ-0031', certSource: 'registry', certRef: 'Реєстр посівних сертифікатів (демо-запис)', certChecked: '2026-08-05', received: '2026-08-01'
      }),
      maize: await lot('seed', 'Кукурудза «Зерно-Демо ФАО 300»', 'maize', maizeVar!.id, 'КК-2026-001', 900, 'kg', {
        germ: 95, purity: 99, tsw: 290, checked: '2026-03-20', cert: 'ДЕМО-СЕРТ-2001', certSource: 'paper', certChecked: '2026-03-25', received: '2026-03-15'
      }),
      fertilizer: await lot('fertilizer', 'Аміачна селітра N 34,4 % (демо)', null, null, 'ДБ-2026-001', 3, 't', { received: '2026-08-10', doc: 'Накладна №118 (демо)' })
    };
    const s2026 = await one<{ id: string }>('SELECT id FROM seasons WHERE farm_id = $1 AND year = 2026', [farmId], db);
    const s2027 = await one<{ id: string }>('SELECT id FROM seasons WHERE farm_id = $1 AND year = 2027', [farmId], db);
    const cycle = async (field: string, season: string, crop: string, variety: string | null, pred: string | null, by: string) =>
      (await one<{ id: string }>(
        `INSERT INTO crop_cycles (field_id, season_id, crop_id, variety_id, predecessor_crop_id, predecessor_status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [field, season, crop, variety, pred, pred ? 'known' : 'unknown', by],
        db
      ))!.id;

    const student = asUser(users.student, 'student', 'Олена');
    const agro = asUser(users.agronomist, 'agronomist', 'Петро');
    const student2 = asUser(users.student2, 'student', 'Марко');

    // ── №2: кукурудза сезону 2026 — повний цикл для звіту «план vs факт»
    const maize2 = await cycle(fieldIds.f2, s2026!.id, 'maize', maizeVar!.id, 'winter_wheat', users.agronomist);
    const maizePlan = await createPlan(db, agro, maize2, {
      planned_date: '2026-04-22', operator_name: 'Механізатор (демо)', machinery_id: machinery.seeder, seed_lot_id: lots.maize, status: 'ready',
      params: { seeding_rate: { value: 7.5, unit: 'seeds_m2' }, target_density: { value: 7, unit: 'plants_m2' }, depth: { value: 5, unit: 'cm' }, row_spacing: { value: 70, unit: 'cm' } }
    }, null);
    const maizePlanRow = maizePlan.plan;
    await createFact(db, agro, {
      type: 'sowing', crop_cycle_id: maize2, plan_id: maizePlanRow!.id, performed_from: '2026-04-25T06:30:00Z', performed_to: '2026-04-25T14:00:00Z',
      operator_name: 'Механізатор (демо)', machinery_id: machinery.seeder, seed_lot_id: lots.maize, seed_used: { value: 480, unit: 'kg' },
      weather: { source: 'manual', temp_c: 14, wind_ms: 3, conditions: 'ясно, ґрунт прогрітий до +10 °C' },
      params: { seeding_rate: { value: 7.8, unit: 'seeds_m2' }, depth_points: [{ label: 'Т1', depth: { value: 5, unit: 'cm' } }, { label: 'Т2', depth: { value: 6, unit: 'cm' } }, { label: 'Т3', depth: { value: 5.5, unit: 'cm' } }], row_spacing: { value: 70, unit: 'cm' } }
    } as any, null);
    await createFact(db, agro, {
      type: 'emergence_check', crop_cycle_id: maize2, performed_from: '2026-05-12T07:00:00Z',
      weather: { source: 'manual', temp_c: 17, conditions: 'хмарно' },
      params: { method: 'row_meter', methodology: '5 точок по діагоналі, підрахунок рослин на 1,43 м рядка (= 1 м² при міжрядді 70 см)', uniformity: 'uniform', points: [1, 2, 3, 4, 5].map((i) => ({ label: `Т${i}`, count: [7, 7, 6, 8, 7][i - 1], area_m2: 1 })) }
    } as any, null);
    await createHarvest(db, agro, { crop_cycle_id: maize2, harvested_on: '2026-09-28', quantity: { value: 162.5, unit: 't' }, moisture_pct: 18.5, measurement_source: 'weighbridge', storage: 'Тік №2', quality: { grade: '3 клас (демо)' } }, null);

    // ── №3: пшениця озима, сезон 2027 — сценарій ТЗ §31
    const wheat3 = await cycle(fieldIds.f3, s2027!.id, 'winter_wheat', wheatVar!.id, 'peas', users.student);
    const plan3 = await createPlan(db, student, wheat3, {
      planned_date: '2026-09-24', operator_name: 'Механізатор (демо)', machinery_id: machinery.seeder, seed_lot_id: lots.wheat, status: 'ready',
      params: {
        seeding_rate: { value: 220, unit: 'kg_ha' }, target_density: { value: 450, unit: 'plants_m2' }, depth: { value: 4, unit: 'cm' }, row_spacing: { value: 15, unit: 'cm' },
        working_width: { value: 6, unit: 'm' }, sections: 4, seeder_settings: 'Котушки 34 мм, передача за таблицею виробника (демо)', control_plan: 'Контроль сходів через 15 днів: 5 рамок 0,25 м² по діагоналі'
      }
    }, null);
    await query(`UPDATE operations SET confirmations = '{"seederChecked": true}' WHERE id = $1`, [plan3.plan.id], db);
    await createFact(db, student, {
      type: 'sowing', crop_cycle_id: wheat3, plan_id: plan3.plan.id, performed_from: '2026-09-25T06:00:00Z', performed_to: '2026-09-25T13:30:00Z',
      operator_name: 'Механізатор (демо)', machinery_id: machinery.seeder, seed_lot_id: lots.wheat, seed_used: { value: 5340, unit: 'kg' },
      weather: { source: 'manual', temp_c: 13, precip_mm: 0, wind_ms: 4, humidity_pct: 62, conditions: 'мінлива хмарність, ґрунт вологий' },
      problems: [{ kind: 'stop', note: 'Зупинка 20 хв: забивання сошника на 3-й секції, очищено' }],
      notes: 'Глибину перевірено на 4 точках після першого проходу.',
      params: {
        seeding_rate: { value: 225, unit: 'kg_ha' }, row_spacing: { value: 15, unit: 'cm' }, working_width: { value: 6, unit: 'm' }, speed: { value: 9, unit: 'km_h' },
        sections_checked: true, seed_soil_contact: 'good', settings: 'Як у плані; котушки 34 мм',
        depth_points: [{ label: 'Т1', depth: { value: 4, unit: 'cm' } }, { label: 'Т2', depth: { value: 4.5, unit: 'cm' } }, { label: 'Т3', depth: { value: 3.5, unit: 'cm' } }, { label: 'Т4', depth: { value: 4, unit: 'cm' } }]
      }
    } as any, null);

    // ── №7: ріпак озимий — посіяно 28.08, контроль сходів виконано
    const rape7 = await cycle(fieldIds.f7, s2027!.id, 'winter_rapeseed', rapeVar!.id, 'winter_wheat', users.agronomist);
    await createFact(db, agro, {
      type: 'sowing', crop_cycle_id: rape7, performed_from: '2026-08-28T05:30:00Z', machinery_id: machinery.seeder, seed_lot_id: lots.rapeseed, seed_used: { value: 150, unit: 'kg' },
      weather: { source: 'manual', temp_c: 21, wind_ms: 2, conditions: 'ясно' },
      params: { seeding_rate: { value: 55, unit: 'seeds_m2' }, depth_points: [{ label: 'Т1', depth: { value: 2, unit: 'cm' } }, { label: 'Т2', depth: { value: 2.5, unit: 'cm' } }] }
    } as any, null);
    await createFact(db, agro, {
      type: 'emergence_check', crop_cycle_id: rape7, performed_from: '2026-09-09T07:00:00Z', weather: { source: 'manual', temp_c: 18 },
      params: { method: 'frame', methodology: 'Рамка 0,25 м², 4 точки по діагоналі поля', uniformity: 'uneven', points: [{ label: 'Т1', count: 11, area_m2: 0.25 }, { label: 'Т2', count: 12, area_m2: 0.25 }, { label: 'Т3', count: 9, area_m2: 0.25 }, { label: 'Т4', count: 10, area_m2: 0.25 }], bbch: 12 }
    } as any, null);

    // ── №1: пшениця озима (студент 2) — план без факту; №5 — соняшник на наступний сезон
    const wheat1 = await cycle(fieldIds.f1, s2027!.id, 'winter_wheat', null, null, users.student2);
    await createPlan(db, student2, wheat1, { planned_date: '2026-10-08', seed_lot_id: lots.wheat2, params: { seeding_rate: { value: 5, unit: 'mln_seeds_ha' }, depth: { value: 4, unit: 'cm' } } }, null);
    const sun5 = await cycle(fieldIds.f5, s2027!.id, 'sunflower', null, 'winter_wheat', users.teacher);

    // Спостереження на №3: одне підтверджене, одне чекає перевірки
    const o1 = await createObservation(db, student, {
      field_id: fieldIds.f3, category: 'emergence', symptom: 'uneven_emergence', description: 'На південному краї поля сходи рідші, видно пропуски між рядками.',
      bbch: 10, severity: 2, distribution: 'edges', context: { heavyRainLast7d: false, recentOperation: 'sowing' }, observed_at: '2026-10-03T08:15:00Z'
    } as any, null);
    await reviewObservation(db, agro, o1.observation.id, { status: 'confirmed', note: 'Підтверджую: смуга від 3-ї секції — та сама, що й зупинка при посіві. Перевірити при контролі сходів.' }, null);
    await createObservation(db, student, {
      field_id: fieldIds.f3, category: 'nutrition', symptom: 'yellowing', description: 'Окремі рослини з жовтуватим першим листком у пониженні біля ставу.',
      bbch: 11, severity: 1, distribution: 'patches', context: { heavyRainLast7d: true, lowSpot: true }, observed_at: '2026-10-04T09:40:00Z'
    } as any, null);

    const extra = await seedExtensions(db, { farmId, groupId: group!.id, users, fieldIds, machinery, lots, cycles: { wheat3, maize2, rape7 } });

    if (!opts.quiet) {
      console.log('Демо-дані створено. Пароль: ' + DEMO_PASSWORD);
      console.log('  student@rodiva.local · student2@rodiva.local · teacher@rodiva.local · agronomist@rodiva.local · manager@rodiva.local');
      console.log(`  головний адміністратор: ${DEFAULT_ADMIN_EMAIL} · пароль ${adminPassword}${published ? '' : ' (унікальний для цієї установки; при першому вході задайте власний)'}`);
    }
    return {
      users,
      farmId,
      groupId: group!.id,
      fieldIds,
      cycles: { wheat3, maize2, rapeseed7: rape7, wheat1, sunflower5: sun5 },
      planWheat3: plan3.plan.id,
      lots,
      machinery,
      adminPassword,
      extra
    };
  };
  return opts.db ? run(opts.db) : tx(run);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    const existing = await one<{ n: number }>('SELECT count(*)::int AS n FROM users').catch(() => null);
    if (existing && existing.n > 0 && !process.argv.includes('--force')) {
      console.log('У базі вже є користувачі — демо-дані не додаю (npm run db:reset очистить і заповнить заново).');
      return;
    }
    await seed();
  })()
    .then(() => closePool())
    .catch(async (e) => {
      console.error('Помилка заповнення:', e);
      await closePool();
      process.exit(1);
    });
}
