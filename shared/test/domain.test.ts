import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convert, checkRange, formatQuantity, round } from '../src/units.js';
import { v, passwordProblem } from '../src/validation.js';
import { polygonAreaHa, ringSelfIntersects, validateFieldPolygon, coarsePoint, pointInPolygon, type Polygon } from '../src/geo.js';
import { runCalculator, CalcInputError, findCalculator } from '../src/calculators.js';
import { buildCalendar, harvestWindowByDays, harvestWindowByGdd, sowingSummary, inDormancy, type CropCalendarParams } from '../src/agrocalendar.js';
import { decideDelivery, defaultSettings, normalizeSettings } from '../src/notifications.js';
import { evaluateReadiness, type ReadinessInput } from '../src/readiness.js';
import { possibleCauses } from '../src/observations.js';
import { bbchTitle, isValidBbch } from '../src/bbch.js';
import { addDays, daysBetween, zonedTimeToUtc, dateInTz, isQuietTime, formatRangeUa } from '../src/dates.js';

// ── Одиниці ────────────────────────────────────────────────────────────────
test('одиниці: перетворення й діапазони', () => {
  assert.equal(convert({ value: 45, unit: 'c_ha' }, 't_ha').value, 4.5);
  assert.equal(convert({ value: 2.5, unit: 't' }, 'kg').value, 2500);
  assert.equal(round(convert({ value: 5, unit: 'mln_seeds_ha' }, 'seeds_m2').value, 6), 500);
  assert.throws(() => convert({ value: 1, unit: 'kg' }, 'ha'));
  assert.throws(() => convert({ value: 1, unit: 'plants_m2' }, 'seeds_m2'), /Неможливо/);
  assert.equal(checkRange({ value: 0, unit: 'ha' }, { positive: true }), 'Значення має бути більше 0 га');
  assert.match(checkRange({ value: 120, unit: 'pct' }) ?? '', /не може перевищувати 100/);
  assert.equal(checkRange({ value: 6.5, unit: 'ph' }), null);
  assert.equal(formatQuantity({ value: 225, unit: 'kg_ha' }), '225 кг/га');
});

// ── Валідація ──────────────────────────────────────────────────────────────
test('валідація: обов’язкові, опційні, nullable, кількості з одиницею', () => {
  const s = v.object({
    name: v.string({ min: 2 }),
    note: v.optional(v.string()),
    year: v.optional(v.nullable(v.number({ int: true }))),
    rate: v.quantity(['kg_ha', 'seeds_m2'], { positive: true })
  });
  const ok = s.parse({ name: 'Поле', year: null, rate: { value: '220,5', unit: 'kg_ha' } });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.value.rate.value, 220.5);
    assert.equal(ok.value.year, null);
    assert.ok(!('note' in ok.value));
  }
  const bad = s.parse({ name: 'П', rate: { value: 10, unit: 'l_ha' } });
  assert.ok(!bad.ok);
  if (!bad.ok) {
    assert.ok(bad.issues.some((i) => i.path === 'name'));
    assert.ok(bad.issues.some((i) => i.path === 'rate' && /Допустимі одиниці/.test(i.message)));
  }
  // без одиниці число не приймається (ТЗ §6.1)
  assert.ok(!v.quantity(['kg_ha']).parse(220).ok);
  assert.ok(!v.date().parse('2026-02-30').ok);
  assert.ok(v.date().parse('2026-02-28').ok);
  assert.ok(!v.string().parse('a\u0000b').ok);
});

test('пароль: довжина й очевидні варіанти', () => {
  // пароль на вибір користувача: від 4 символів, без інших вимог
  assert.match(passwordProblem('abc') ?? '', /щонайменше 4/);
  assert.equal(passwordProblem('1234'), null);
  assert.equal(passwordProblem('olena', 'olena@rodiva.local'), null);
  // опубліковані в інструкції паролі не можна встановити як справжні
  assert.match(passwordProblem('Pole-2026-ADMIN', 'admin@rodiva.local') ?? '', /опубліковано/);
  assert.match(passwordProblem('pole-2026-demo') ?? '', /опубліковано/);
  assert.match(passwordProblem('x'.repeat(201)) ?? '', /задовгий/);
});

// ── Геометрія ──────────────────────────────────────────────────────────────
function square(lon: number, lat: number, meters: number): Polygon {
  const dLat = meters / 111320;
  const dLon = meters / (111320 * Math.cos((lat * Math.PI) / 180));
  return { type: 'Polygon', coordinates: [[[lon, lat], [lon + dLon, lat], [lon + dLon, lat + dLat], [lon, lat + dLat], [lon, lat]]] };
}

test('геометрія: геодезична площа квадрата 1×1 км ≈ 100 га', () => {
  const a = polygonAreaHa(square(30.1, 49.8, 1000));
  assert.ok(Math.abs(a - 100) < 0.6, `площа ${a}`);
});

test('геометрія: самоперетин («метелик») виявляється, валідний контур — ні', () => {
  const bow: [number, number][] = [[30, 49], [30.01, 49.01], [30.01, 49], [30, 49.01], [30, 49]];
  assert.ok(ringSelfIntersects(bow));
  const r = validateFieldPolygon({ type: 'Polygon', coordinates: [bow] });
  assert.ok(!r.ok);
  assert.match(r.problems[0], /перетинає сама себе/);
  const good = validateFieldPolygon(square(30.1, 49.8, 500));
  assert.ok(good.ok);
  assert.ok(Math.abs((good.areaHa ?? 0) - 25) < 0.2);
});

test('геометрія: некоректні вхідні дані і межі площі', () => {
  assert.ok(!validateFieldPolygon({ type: 'Point', coordinates: [30, 49] }).ok);
  assert.ok(!validateFieldPolygon({ type: 'Polygon', coordinates: [[[30, 49], [30.1, 49]]] }).ok);
  assert.ok(!validateFieldPolygon({ type: 'Polygon', coordinates: [[[200, 49], [30.1, 49], [30.1, 49.1], [200, 49]]] }).ok);
  const tiny = validateFieldPolygon(square(30.1, 49.8, 5));
  assert.ok(!tiny.ok && /замала/.test(tiny.problems.join()));
  // незамкнене кільце замикається автоматично
  const open = square(30.1, 49.8, 300).coordinates[0].slice(0, 4);
  assert.ok(validateFieldPolygon({ type: 'Polygon', coordinates: [open] }).ok);
});

test('геометрія: загрублена точка (~1 км) і точка в полігоні', () => {
  const p = square(30.1234, 49.8765, 400);
  const [lon, lat] = coarsePoint(p);
  assert.equal(lon, 30.13);
  assert.equal(lat, 49.88);
  assert.ok(pointInPolygon([30.125, 49.878], p));
  assert.ok(!pointInPolygon([30.2, 49.878], p));
});

// ── Калькулятори ───────────────────────────────────────────────────────────
test('калькулятор норми висіву: формула, кроки, версія, джерело', () => {
  const r = runCalculator('seeding_rate', { targetPlants: 450, tsw: 42, germination: 92, expectedLoss: 10, rowSpacing: 15 });
  assert.equal(r.outputs.seedsM2.value, 543.5);
  assert.equal(r.outputs.rateKgHa.value, 228.3);
  assert.equal(r.outputs.seedsPerMeter.value, 81.5);
  assert.equal(r.methodVersion, 'seeding-rate@1.1');
  assert.match(r.source.url, /extension\.umn\.edu/);
  assert.ok(r.steps.length >= 4);
  // відтворюваність: ті самі вхідні дані — той самий результат
  assert.deepEqual(runCalculator('seeding_rate', { targetPlants: 450, tsw: 42, germination: 92, expectedLoss: 10, rowSpacing: 15 }).outputs, r.outputs);
});

test('калькулятори: валідація вхідних даних і інші методики', () => {
  assert.throws(() => runCalculator('seeding_rate', { targetPlants: 450, tsw: 42, germination: 0, expectedLoss: 10 }), CalcInputError);
  assert.throws(() => runCalculator('seeding_rate', { tsw: 42, germination: 90, expectedLoss: 10 }), /Бажана густота/);
  assert.equal(runCalculator('seed_for_field', { rateKgHa: 220, areaHa: 24 }).outputs.totalKg.value, 5438.4);
  assert.equal(runCalculator('fertilizer_product', { nutrientKgHa: 60, contentPct: 34.4, areaHa: 10 }).outputs.productKgHa.value, 174.4);
  const g = runCalculator('field_germination', { plantsM2: 380, seedsM2: 520 });
  assert.equal(g.outputs.germinationPct.value, 73.1);
  const gdd = runCalculator('gdd', { tbase: 10, tmax: 28, tmin: 14, days: 10 });
  assert.equal(gdd.outputs.gddTotal.value, 110);
  assert.throws(() => runCalculator('gdd', { tbase: 10, tmax: 10, tmin: 14, days: 10 }), /Мінімальна/);
  assert.ok(findCalculator('gdd'));
});

// ── Агрокалендар (ТЗ §31) ──────────────────────────────────────────────────
const wheat: CropCalendarParams = {
  cropId: 'winter_wheat', cropName: 'Пшениця озима', cropNameGenitive: 'озимої пшениці', isWinter: true,
  emergenceDays: [7, 14], emergenceCheckDays: 15, scoutingIntervalDays: 7, vegDays: [288, 303],
  gddRequired: 1550, baseTempC: 4.5, springResume: '03-15', sourceId: 'edu', sourceTitle: 'Довідник', contentStatus: 'draft', version: 1
};

test('агрокалендар: одне середнє з джерела (≈300 днів) — вікно ±7 днів, а не один день', () => {
  const w = harvestWindowByDays('2026-09-25', { vegDays: [300, 300] });
  assert.deepEqual(w && { from: w.from, to: w.to }, { from: '2027-07-15', to: '2027-07-29' });
  assert.match(w!.note, /≈ 300 днів/);
  const narrow = harvestWindowByDays('2026-09-25', { vegDays: [119, 130] });
  assert.equal(narrow!.from, addDays('2026-09-25', 117));
  assert.equal(narrow!.to, addDays('2026-09-25', 132));
});

test('агрокалендар: приклад ТЗ — посів 25.09.2026 → збір 10.07–25.07.2027', () => {
  const { events, harvest } = buildCalendar('2026-09-25', '№3', wheat);
  assert.deepEqual(harvest && { from: harvest.from, to: harvest.to }, { from: '2027-07-10', to: '2027-07-25' });
  assert.equal(sowingSummary('озимої пшениці', '№3', '2026-09-25', harvest),
    'Посів озимої пшениці на полі №3 відбувся 25.09.2026. Орієнтовний період збору — 10.07–25.07.2027 (прогноз, буде уточнюватися).');
  const byType = (t: string) => events.filter((e) => e.type === t);
  assert.equal(byType('emergence_check')[0].plannedFrom, '2026-10-10');
  assert.equal(byType('harvest_approach_14')[0].plannedFrom, '2027-06-26');
  assert.equal(byType('harvest_approach_3')[0].plannedFrom, '2027-07-07');
  assert.ok(byType('harvest_window')[0].isForecast);
  // перезимівля: планових оглядів у зимовий спокій немає, є огляд після відновлення вегетації
  assert.ok(byType('scouting').every((e) => !inDormancy(e.plannedFrom, wheat)));
  assert.equal(byType('vegetation_resume')[0].plannedFrom, '2027-03-15');
  assert.equal(formatRangeUa('2027-07-10', '2027-07-25'), '10.07–25.07.2027');
});

test('агрокалендар: без даних про вегетацію система чесно не рахує вікно збору', () => {
  const soy = { ...wheat, cropId: 'soybean', cropName: 'Соя', cropNameGenitive: 'сої', isWinter: false, vegDays: null };
  const { events, harvest } = buildCalendar('2027-05-05', '№1', soy);
  assert.equal(harvest, null);
  assert.ok(!events.some((e) => e.type.startsWith('harvest')));
  assert.match(sowingSummary('сої', '№1', '2027-05-05', null), /не розраховано/);
  assert.equal(harvestWindowByDays('2027-05-05', { vegDays: [100, 90] }), null);
});

test('агрокалендар: уточнення вікна збору за GDD (метод 2)', () => {
  const corn = { ...wheat, isWinter: false, baseTempC: 10, gddRequired: 1500 };
  const observed = Array.from({ length: 30 }, (_, i) => ({ date: addDays('2027-05-01', i), tmax: 24, tmin: 12 }));
  const w = harvestWindowByGdd({
    sowingDate: '2027-05-01', today: '2027-05-30', observed, expectedDaily: () => ({ tmax: 28, tmin: 16 }),
    baseTempC: 10, gddRequired: 1500, isWinter: corn.isWinter
  });
  assert.ok(w);
  assert.equal(w!.method, 'gdd');
  // 30 днів × 8 = 240; далі по 12 °C·діб → ще 105 днів ≈ 2027-09-13
  const mid = addDays(w!.from, daysBetween(w!.from, w!.to) / 2);
  assert.ok(Math.abs(daysBetween('2027-09-13', mid)) <= 1, `середина ${mid}`);
  assert.equal(harvestWindowByGdd({ sowingDate: '2027-05-01', today: '2027-05-02', observed: [], expectedDaily: () => null, baseTempC: 10, gddRequired: 1500, isWinter: false }), null);
});

// ── Сповіщення: одна функція для сервера й клієнта ───────────────────────────
test('сповіщення: головний перемикач вимикає все, навіть критичні', () => {
  const s = { ...defaultSettings(), allEnabled: false };
  const d = decideDelivery(s, { category: 'weather', critical: true, fireAt: new Date('2026-10-05T10:00:00Z') }, new Date('2026-10-05T10:00:00Z'), 0);
  assert.deepEqual(d, { action: 'suppress', reason: 'all_disabled' });
});

test('сповіщення: категорія, поле, тихі години, обхід для критичних, ліміт і дайджест', () => {
  const base = defaultSettings('Europe/Kyiv');
  const noon = new Date('2026-10-05T09:00:00Z'); // 12:00 Київ
  const night = new Date('2026-10-05T20:30:00Z'); // 23:30 Київ
  assert.equal(decideDelivery({ ...base, categories: { ...base.categories, scouting: false } }, { category: 'scouting', fireAt: noon }, noon, 0).action, 'suppress');
  assert.deepEqual(decideDelivery({ ...base, mutedFieldIds: ['f1'] }, { category: 'scouting', fieldId: 'f1', fireAt: noon }, noon, 0), { action: 'suppress', reason: 'field_muted' });
  assert.equal(decideDelivery(base, { category: 'tips', fireAt: noon }, noon, 0).action, 'suppress'); // поради вимкнено за замовчуванням
  const deferred = decideDelivery(base, { category: 'scouting', fireAt: night }, night, 0);
  assert.equal(deferred.action, 'defer');
  if (deferred.action === 'defer') assert.equal(deferred.until.toISOString(), '2026-10-06T04:00:00.000Z'); // 07:00 Київ
  assert.equal(decideDelivery(base, { category: 'weather', critical: true, fireAt: night }, night, 0).action, 'deliver');
  assert.equal(decideDelivery({ ...base, criticalBypassQuiet: false }, { category: 'weather', critical: true, fireAt: night }, night, 0).action, 'defer');
  assert.deepEqual(decideDelivery(base, { category: 'scouting', fireAt: noon }, noon, 3), { action: 'digest', reason: 'daily_limit' });
  assert.equal(decideDelivery(base, { category: 'weather', critical: true, fireAt: noon }, noon, 10).action, 'deliver');
  const d = decideDelivery({ ...base, channels: { in_app: true, push: true, email: false, telegram: true } }, { category: 'scouting', fireAt: noon }, noon, 0);
  assert.ok(d.action === 'deliver' && d.channels.includes('push') && d.channels.includes('telegram') && !d.channels.includes('email'));
  // нормалізація неповних налаштувань зі сховища
  const n = normalizeSettings({ categories: { tips: true } as any, dailyLimit: 999 } as any);
  assert.equal(n.categories.tips, true);
  assert.equal(n.categories.scouting, true);
  assert.equal(n.dailyLimit, 3);
});

// ── Готовність до посіву ────────────────────────────────────────────────────
function readyInput(): ReadinessInput {
  return {
    field: { hasPolygon: true, areaHa: 24, areaSource: 'geometry', cropKnown: true, varietyKnown: true, predecessor: 'known', archived: false },
    soil: { hasTest: true, testDate: '2025-08-20', testSource: 'Лабораторія', simulated: false, markedUnknown: false, ageDays: 400 },
    seed: { lotLinked: true, documentKnown: true, certificateSourceKnown: true, availableKg: 6000, requiredKg: 5280 },
    machinery: { assigned: true, status: 'ready', serviceOverdue: false },
    weather: { snapshotAt: '2026-09-24T08:00:00Z', summary: '13 °C' },
    plan: { plannedDate: '2026-09-24', seedingRateSet: true, targetDensitySet: true, depthSet: true, operatorSet: true, controlPlanSet: true },
    safety: { farmType: 'educational', responsibleSet: true },
    confirmations: { seederChecked: true }
  };
}

test('готовність: усе виконано → ready, 10/10 чек-листа', () => {
  const r = evaluateReadiness(readyInput());
  assert.equal(r.overall, 'ready');
  assert.equal(r.checklist.filter((c) => c.done).length, 10);
  assert.equal(r.items.weather.status, 'informational');
});

test('готовність: реальне господарство без відповідального — перевірка; бракує насіння; техніка несправна', () => {
  const i = readyInput();
  i.safety = { farmType: 'real', responsibleSet: false };
  const r = evaluateReadiness(i);
  assert.equal(r.overall, 'warnings');
  assert.equal(r.items.safety.status, 'review');
  const j = readyInput();
  j.seed.availableKg = 1000;
  assert.equal(evaluateReadiness(j).items.seed.status, 'missing');
  const k = readyInput();
  k.machinery.status = 'broken';
  assert.equal(evaluateReadiness(k).overall, 'blocked');
  const l = readyInput();
  l.soil = { hasTest: false, testDate: null, testSource: null, simulated: false, markedUnknown: false, ageDays: null };
  const rl = evaluateReadiness(l);
  assert.equal(rl.items.soil.status, 'unknown');
  assert.equal(rl.checklist[2].done, false);
});

// ── Спостереження: одна ознака ≠ один діагноз ──────────────────────────────
test('спостереження: без контексту причин немає, з контекстом — ранжований довідковий перелік', () => {
  const none = possibleCauses('yellowing', {});
  assert.equal(none.causes.length, 0);
  assert.equal(none.missingContext.length, 2);
  const r = possibleCauses('yellowing', { distribution: 'patches', bbch: 21, heavyRainLast7d: true, lowSpot: true });
  assert.equal(r.causes[0].id, 'waterlogging');
  assert.ok(r.causes.every((c) => c.needsVerification === true));
  const p = possibleCauses('yellowing', { distribution: 'edges', bbch: 31, recentOperation: 'protection' });
  assert.equal(p.causes[0].id, 'chemical');
});

test('BBCH і дати', () => {
  assert.equal(bbchTitle(21), 'BBCH 21 — Початок кущіння: 1 бічний пагін');
  assert.equal(bbchTitle(null), 'Фазу не вказано');
  assert.ok(isValidBbch(99) && !isValidBbch(100) && !isValidBbch(2.5));
  assert.equal(addDays('2026-09-25', 288), '2027-07-10');
  assert.equal(daysBetween('2026-09-25', '2027-07-25'), 303);
  // перехід на зимовий час у Києві 25.10.2026
  assert.equal(zonedTimeToUtc('2026-10-24', '08:00').toISOString(), '2026-10-24T05:00:00.000Z');
  assert.equal(zonedTimeToUtc('2026-10-26', '08:00').toISOString(), '2026-10-26T06:00:00.000Z');
  assert.equal(dateInTz(new Date('2026-09-24T22:30:00Z')), '2026-09-25');
  assert.ok(isQuietTime(23 * 60, '21:00', '07:00') && isQuietTime(6 * 60, '21:00', '07:00') && !isQuietTime(12 * 60, '21:00', '07:00'));
});
