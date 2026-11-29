// Склад і техніка (ТЗ §5.9–5.10, §10.1–10.3): FIFO, партії, розбіжності, сторно при виправленні,
// трасування; мотогодини, планове ≠ виконане ТО, несправності, заправка зі складу.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, query, setup, getPool, type TestEnv } from './helpers.js';
import { uuid } from '../../shared/src/ids.js';
import { addDays, dateInTz } from '../../shared/src/dates.js';
import { resourcesJob } from '../src/modules/inventory/resources.jobs.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

const today = () => dateInTz(new Date(), 'Europe/Kyiv');
const bal = async (lotId: string) => Number((await query('SELECT balance FROM lot_balances WHERE lot_id = $1', [lotId]))[0].balance);
const nowIso = (minAgo = 60) => new Date(Date.now() - minAgo * 60000).toISOString();

const ctx: { productId?: string; lots: Record<string, string>; fact1?: string } = { lots: {} };

test('номенклатура й партії: залишок з журналу руху, одиниці, перевірки', async () => {
  const mgr = await login(env.base, 'manager@rodiva.local');
  const farm = env.s.farmId;
  const st = await login(env.base, 'student@rodiva.local');
  assert.equal((await st.post(`/api/v1/farms/${farm}/products`, { category: 'fertilizer', name: 'Тест', unit: 'kg' })).status, 403);
  const p = await mgr.post(`/api/v1/farms/${farm}/products`, { category: 'fertilizer', name: 'Добриво комплексне NPK (тест)', unit: 'kg', min_stock: 100 });
  assert.equal(p.status, 201, p.text);
  ctx.productId = p.body.id;
  const dup = await mgr.post(`/api/v1/farms/${farm}/products`, { category: 'fertilizer', name: 'добриво комплексне npk (ТЕСТ)', unit: 'kg' });
  assert.equal(dup.status, 422);
  const mk = async (code: string, qty: number, received: string, expires: string | null = null, unit = 'kg') => {
    const r = await mgr.post(`/api/v1/farms/${farm}/lots`, { product_id: ctx.productId, lot_code: code, quantity: { value: qty, unit }, certificate_source: 'none', received_at: received, expires_at: expires });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.name, 'Добриво комплексне NPK (тест)', 'назва береться з номенклатури');
    return r.body.id as string;
  };
  // прострочена: строк — позавчора, бо операція «2 год тому» відразу після півночі за Києвом ще вчорашня
  ctx.lots.old = await mk('T-OLD', 30, addDays(today(), -400), addDays(today(), -2));
  ctx.lots.a = await mk('T-A', 100, addDays(today(), -200));
  ctx.lots.b = await mk('T-B', 0.05, addDays(today(), -100), null, 't'); // 50 кг у тоннах
  const wrongUnit = await mgr.post(`/api/v1/farms/${farm}/lots`, { product_id: ctx.productId, lot_code: 'T-L', quantity: { value: 5, unit: 'l' }, certificate_source: 'none' });
  assert.equal(wrongUnit.status, 422);
  const future = await mgr.post(`/api/v1/farms/${farm}/lots`, { product_id: ctx.productId, lot_code: 'T-F', quantity: { value: 5, unit: 'kg' }, certificate_source: 'none', received_at: addDays(today(), 3) });
  assert.equal(future.status, 422);

  const list = await st.get(`/api/v1/farms/${farm}/products?category=fertilizer`);
  assert.equal(list.status, 200);
  const prod = list.body.items.find((x: any) => x.id === ctx.productId);
  assert.equal(prod.balance, 180);
  assert.equal(prod.expired_lots, 1);
  assert.equal(prod.fifo_next, 'T-A', 'прострочена партія не перша в черзі FIFO');
  assert.equal(list.body.can_manage, false);
  // селітра з демо: 3 т + 6 т надійшло, 4,7 т витрачено FIFO → 4300 кг у кг номенклатури
  const saltpeter = list.body.items.find((x: any) => x.name.startsWith('Аміачна селітра'));
  assert.equal(saltpeter.balance, 4300);
  const card = await st.get(`/api/v1/products/${ctx.productId}`);
  assert.deepEqual(card.body.lots.map((l: any) => [l.lot_code, l.fifo_rank]), [['T-OLD', null], ['T-A', 1], ['T-B', 2]]);
});

test('FIFO у факті операції: старіша партія першою, прострочена пропускається; рух «витрата» пов’язаний з операцією', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const prev = await s1.post(`/api/v1/products/${ctx.productId}/allocation-preview`, { quantity: { value: 120, unit: 'kg' } });
  assert.equal(prev.status, 200, prev.text);
  assert.deepEqual(prev.body.allocations.map((a: any) => [a.lot_code, a.quantity.value, a.quantity.unit]), [['T-A', 100, 'kg'], ['T-B', 0.02, 't']]);
  assert.equal(prev.body.shortfall, null);
  assert.ok(prev.body.skipped.some((x: any) => x.lot_code === 'T-OLD' && x.reason === 'expired'));

  const r = await s1.post('/api/v1/operations', {
    id: uuid(), type: 'fertilizing', crop_cycle_id: env.s.cycles.wheat3, performed_from: nowIso(120), performed_to: nowIso(60),
    weather: { source: 'manual', temp_c: 10 }, params: { product_name: 'NPK', rate: { value: 40, unit: 'kg_ha' } },
    ext: { materials: [{ product_id: ctx.productId, quantity: { value: 120, unit: 'kg' } }] }
  });
  assert.equal(r.status, 201, r.text);
  ctx.fact1 = r.body.fact.id;
  assert.ok(r.body.warnings.some((w: string) => w.includes('T-OLD')));
  assert.equal(r.body.fact.params.materials[0].lots.length, 2);
  assert.equal(await bal(ctx.lots.a), 0);
  assert.equal(await bal(ctx.lots.b), 0.03);
  assert.equal(await bal(ctx.lots.old), 30);
  const mv = await query("SELECT kind, delta_value::float8 AS d, operation_id FROM stock_movements WHERE lot_id = ANY($1) AND kind = 'issue' ORDER BY d", [[ctx.lots.a, ctx.lots.b]]);
  assert.deepEqual(mv.map((m) => [m.d, m.operation_id]), [[-100, ctx.fact1], [-0.02, ctx.fact1]]);
  const us = await query('SELECT allocation FROM input_usages WHERE operation_id = $1', [ctx.fact1]);
  assert.ok(us.every((u) => u.allocation === 'fifo'));
});

test('виправлення факту: попередня витрата сторнується, нова списується; історія лишається', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const r = await s1.post('/api/v1/operations', {
    id: uuid(), type: 'fertilizing', crop_cycle_id: env.s.cycles.wheat3, supersedes_id: ctx.fact1, performed_from: nowIso(120), performed_to: nowIso(60),
    weather: { source: 'manual', temp_c: 10 }, params: { product_name: 'NPK', rate: { value: 20, unit: 'kg_ha' } },
    ext: { materials: [{ product_id: ctx.productId, quantity: { value: 60, unit: 'kg' } }] }
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(await bal(ctx.lots.a), 40, 'повернуто 100, списано 60 з тієї ж старішої партії');
  assert.equal(await bal(ctx.lots.b), 0.05);
  const old = await query('SELECT reversed_at, reversed_by_operation_id FROM input_usages WHERE operation_id = $1', [ctx.fact1]);
  assert.ok(old.every((u) => u.reversed_at && u.reversed_by_operation_id === r.body.fact.id));
  const rev = await query("SELECT count(*)::int AS n FROM stock_movements WHERE operation_id = $1 AND kind = 'reversal'", [ctx.fact1]);
  assert.equal(rev[0].n, 2);
  ctx.fact1 = r.body.fact.id;
  // витрату на операцію не можна сторнувати окремо — лише виправленням факту
  const mgr = await login(env.base, 'manager@rodiva.local');
  const issue = await query("SELECT id FROM stock_movements WHERE operation_id = $1 AND kind = 'issue'", [ctx.fact1]);
  const rr = await mgr.post(`/api/v1/movements/${issue[0].id}/reverse`, { reason: 'спроба' });
  assert.equal(rr.status, 422);
  assert.match(rr.body.error.message, /виправлення факту/);
});

test('нестача: запис з поля приймається, розбіжність — комірнику; розподіл після надходження', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const r = await s1.post('/api/v1/operations', {
    id: uuid(), type: 'fertilizing', crop_cycle_id: env.s.cycles.wheat3, performed_from: nowIso(50),
    weather: { source: 'manual', temp_c: 10 }, params: { product_name: 'NPK', rate: { value: 40, unit: 'kg_ha' } },
    ext: { materials: [{ product_id: ctx.productId, quantity: { value: 200, unit: 'kg' } }] }
  });
  assert.equal(r.status, 201, r.text);
  assert.ok(r.body.warnings.some((w: string) => /не вистачає/.test(w)));
  assert.equal(await bal(ctx.lots.a), 0);
  assert.equal(await bal(ctx.lots.b), 0);
  const sf = await query("SELECT id, quantity_value::float8 AS q, unit FROM material_shortfalls WHERE operation_id = $1 AND status = 'open'", [r.body.fact.id]);
  assert.deepEqual([sf[0].q, sf[0].unit], [110, 'kg']);
  const notes = await query("SELECT user_id FROM notifications WHERE type = 'stock_shortfall' AND dedupe_key = $1", [`shortfall:${sf[0].id}`]);
  assert.ok(notes.some((n) => n.user_id === env.s.users.manager));

  const mgr = await login(env.base, 'manager@rodiva.local');
  const list = await mgr.get(`/api/v1/farms/${env.s.farmId}/shortfalls`);
  assert.ok(list.body.items.some((x: any) => x.id === sf[0].id && x.field_name));
  const early = await mgr.post(`/api/v1/shortfalls/${sf[0].id}/resolve`, { action: 'allocate', note: 'розподіл' });
  assert.equal(early.status, 422, 'без надходження розподіляти нічого');
  const lotD = await mgr.post(`/api/v1/farms/${env.s.farmId}/lots`, { product_id: ctx.productId, lot_code: 'T-D', quantity: { value: 500, unit: 'kg' }, certificate_source: 'none', received_at: today(), document_ref: 'Накладна №7' });
  ctx.lots.d = lotD.body.id;
  const ok = await mgr.post(`/api/v1/shortfalls/${sf[0].id}/resolve`, { action: 'allocate', note: 'надійшла партія T-D, витрату розподілено' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(await bal(ctx.lots.d), 390);
  const again = await mgr.post(`/api/v1/shortfalls/${sf[0].id}/resolve`, { action: 'dismiss', note: 'повтор' });
  assert.equal(again.status, 409);
});

test('списання, коригування, сторно; журнал руху лише додається; залишок не може бути від’ємним', async () => {
  const mgr = await login(env.base, 'manager@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  assert.equal((await st.post(`/api/v1/lots/${ctx.lots.old}/movements`, { kind: 'writeoff', quantity: { value: 1, unit: 'kg' }, reason_code: 'expired', reason: 'тест' })).status, 403);
  const noCode = await mgr.post(`/api/v1/lots/${ctx.lots.old}/movements`, { kind: 'writeoff', quantity: { value: 10, unit: 'kg' }, reason: 'прострочено' });
  assert.equal(noCode.status, 422);
  const w = await mgr.post(`/api/v1/lots/${ctx.lots.old}/movements`, { kind: 'writeoff', quantity: { value: 10, unit: 'kg' }, reason_code: 'expired', reason: 'акт №3 (тест)' });
  assert.equal(w.status, 201, w.text);
  assert.equal(w.body.balance.value, 20);
  assert.match(w.body.movement.reason, /^Минув строк придатності: /);
  assert.equal((await mgr.post(`/api/v1/lots/${ctx.lots.old}/movements`, { kind: 'writeoff', quantity: { value: 21, unit: 'kg' }, reason_code: 'lost', reason: 'забагато' })).status, 422);
  const adj = await mgr.post(`/api/v1/lots/${ctx.lots.old}/movements`, { kind: 'adjustment', direction: 'plus', quantity: { value: 2, unit: 'kg' }, reason: 'інвентаризація: знайдено мішок' });
  assert.equal(adj.body.balance.value, 22);
  const rev = await mgr.post(`/api/v1/movements/${w.body.movement.id}/reverse`, { reason: 'помилкове списання' });
  assert.equal(rev.status, 201, rev.text);
  assert.equal(rev.body.balance.value, 32);
  assert.equal((await mgr.post(`/api/v1/movements/${w.body.movement.id}/reverse`, { reason: 'ще раз' })).status, 409);
  // на рівні БД: змінювати й видаляти рух не можна; від'ємний залишок — помилка
  await assert.rejects(query('UPDATE stock_movements SET delta_value = 1 WHERE id = $1', [w.body.movement.id]), /сторно/);
  await assert.rejects(query('DELETE FROM stock_movements WHERE id = $1', [w.body.movement.id]), /сторно/);
  await assert.rejects(query(`INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, reason) VALUES ($1, $2, 'writeoff', -1000, 'kg', 'x')`, [env.s.farmId, ctx.lots.old]), /від’ємним/);

  const csv = await mgr.req('GET', `/api/v1/farms/${env.s.farmId}/movements?product_id=${ctx.productId}&format=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type')!, /text\/csv/);
  assert.ok(csv.text.split('\r\n')[0].includes('Вид руху'));
  assert.ok(csv.text.includes('Сторно') && csv.text.includes('Списання'));
  const json = await mgr.get(`/api/v1/farms/${env.s.farmId}/movements?kind=writeoff`);
  assert.ok(json.body.items.every((m: any) => m.kind === 'writeoff'));
});

test('трасування: партія → операції → поля → урожай; поле → насіння, матеріали, техніка, урожай', async () => {
  const agro = await login(env.base, 'agronomist@rodiva.local');
  const maizeLot = await agro.get(`/api/v1/lots/${env.s.lots.maize}`);
  assert.equal(maizeLot.status, 200);
  assert.equal(maizeLot.body.usages[0].field_name, '№2 Кукурудзяне');
  assert.equal(maizeLot.body.harvests[0].quantity_value, 162.5);
  assert.deepEqual(maizeLot.body.movements.map((m: any) => m.kind), ['receipt', 'issue']);

  // студент без доступу до поля №2 бачить лише агреговану витрату, без назв полів
  const s2 = await login(env.base, 'student2@rodiva.local');
  const hidden = await s2.get(`/api/v1/lots/${env.s.lots.maize}`);
  assert.equal(hidden.body.usages.length, 0);
  assert.equal(hidden.body.hidden_usages.count, 1);
  assert.equal(hidden.body.harvests.length, 0);

  const tr = await agro.get(`/api/v1/fields/${env.s.fieldIds.f2}/trace`);
  assert.equal(tr.status, 200);
  const maize = tr.body.cycles[0];
  assert.equal(maize.seed_lots[0].lot_code, 'КК-2026-001');
  assert.equal(maize.seed_lots[0].certificate_number, 'ДЕМО-СЕРТ-2001');
  assert.equal(maize.machinery[0].asset_code, 'СВ-02');
  assert.equal(maize.harvests[0].yield_t_ha > 0, true);

  const f7 = await agro.get(`/api/v1/fields/${env.s.fieldIds.f7}/trace`);
  const fert = f7.body.cycles[0].operations.find((o: any) => o.type === 'fertilizing');
  assert.deepEqual(fert.materials.map((m: any) => [m.lot_code, m.quantity_value]), [['ДБ-2026-001', 3], ['ДБ-2026-002', 1.7]]);
  assert.equal(fert.machine_hours.worked, 7.5);
  assert.equal((await s2.get(`/api/v1/fields/${env.s.fieldIds.f7}/trace`)).status, 404);
});

test('техніка: стан з фактів, несправність від студента, ремонт, мотогодини по черзі, недійсний запис', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  const mgr = await login(env.base, 'manager@rodiva.local');
  const m = env.s.machinery;
  const list = await st.get(`/api/v1/farms/${env.s.farmId}/machinery`);
  const byCode = Object.fromEntries(list.body.items.map((x: any) => [x.asset_code, x]));
  assert.equal(byCode['ОП-03'].status, 'maintenance_due', 'прострочене планове ТО');
  assert.equal(byCode['КМ-04'].open_faults, 1);
  assert.equal(byCode['ТР-01'].hours, 3420);

  const fault = await st.post(`/api/v1/machinery/${m.seeder}/events`, { kind: 'fault', occurred_at: nowIso(30), severity: 'blocking', description: 'Не обертається вал висівних апаратів' });
  assert.equal(fault.status, 201, fault.text);
  assert.equal(fault.body.machine.status, 'broken');
  const n = await query("SELECT user_id FROM notifications WHERE type = 'machine_fault' AND dedupe_key = $1", [`machine_fault:${fault.body.event.id}`]);
  assert.ok(n.some((x) => x.user_id === env.s.users.manager) && !n.some((x) => x.user_id === env.s.users.student));
  // готовність плану посіву бачить несправність
  const plan = await st.get(`/api/v1/plans/${env.s.planWheat3}/readiness`);
  assert.equal(plan.body.items.machinery.status, 'blocked');

  assert.equal((await st.post(`/api/v1/machinery/${m.seeder}/events`, { kind: 'repair', occurred_at: nowIso(10), fault_id: fault.body.event.id, description: 'Замінено шпонку' })).status, 403);
  const early = await mgr.post(`/api/v1/machinery/${m.seeder}/events`, { kind: 'repair', occurred_at: nowIso(600), fault_id: fault.body.event.id, description: 'Замінено шпонку' });
  assert.equal(early.status, 422, 'ремонт раніше за виявлення');
  const rep = await mgr.post(`/api/v1/machinery/${m.seeder}/events`, { kind: 'repair', occurred_at: nowIso(10), fault_id: fault.body.event.id, description: 'Замінено шпонку вала', downtime_hours: 3 });
  assert.equal(rep.status, 201, rep.text);
  assert.equal(rep.body.machine.status, 'ready');
  assert.equal((await mgr.post(`/api/v1/machinery/${m.seeder}/events`, { kind: 'repair', occurred_at: nowIso(5), fault_id: fault.body.event.id, description: 'ще раз' })).status, 409);

  // мотогодини: менше за попередній — помилка; між двома показниками — лише в їхніх межах
  const low = await st.post(`/api/v1/machinery/${m.tractor}/events`, { kind: 'hours_reading', occurred_at: nowIso(5), hours_reading: 3400 });
  assert.equal(low.status, 422);
  const mid = await st.post(`/api/v1/machinery/${m.tractor}/events`, { kind: 'hours_reading', occurred_at: '2026-09-25T10:00:00Z', hours_reading: 3500 });
  assert.equal(mid.status, 422, 'офлайн-запис за минулу дату не може перевищувати пізніший показник');
  const ok = await st.post(`/api/v1/machinery/${m.tractor}/events`, { kind: 'hours_reading', occurred_at: nowIso(5), hours_reading: 3431.5 });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.machine.hours, 3431.5);
  // помилковий показник — недійсний; мотогодини перераховуються
  const typo = await st.post(`/api/v1/machinery/${m.tractor}/events`, { kind: 'hours_reading', occurred_at: nowIso(2), hours_reading: 4431.5 });
  assert.equal(typo.status, 201);
  const v = await st.post(`/api/v1/machine-events/${typo.body.event.id}/void`, { reason: 'зайва одиниця на початку' });
  assert.equal(v.status, 200, v.text);
  assert.equal(v.body.machine.hours, 3431.5);
  await assert.rejects(query('UPDATE machine_events SET description = $2 WHERE id = $1', [ok.body.event.id, 'змінено']), /не можна змінити/);
  const s2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await s2.post(`/api/v1/machine-events/${ok.body.event.id}/void`, { reason: 'чужий запис' })).status, 403);
});

test('планове ТО окремо від виконаного: план закривається лише фактом ТО; заправка зі складу й скасування', async () => {
  const mgr = await login(env.base, 'manager@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  const m = env.s.machinery;
  const card = await mgr.get(`/api/v1/machinery/${m.sprayer}`);
  assert.equal(card.body.state.status, 'maintenance_due');
  const planned = card.body.plans.planned[0];
  assert.equal(planned.due, 'overdue');
  assert.equal(card.body.plans.done.length, 0);
  assert.equal((await st.post(`/api/v1/machinery/${m.sprayer}/maintenance-plans`, { kind: 'service', title: 'Тест', due_date: '2027-01-01' })).status, 403);
  assert.equal((await mgr.post(`/api/v1/machinery/${m.sprayer}/maintenance-plans`, { kind: 'service', title: 'Без строку' })).status, 422);
  const done = await mgr.post(`/api/v1/machinery/${m.sprayer}/events`, { kind: 'service_done', occurred_at: nowIso(60), plan_id: planned.id, hours_reading: 881, description: 'Перевірено форсунки, замінено 2 з 48; фільтри очищено' });
  assert.equal(done.status, 201, done.text);
  assert.equal(done.body.machine.status, 'ready');
  const after = await mgr.get(`/api/v1/machinery/${m.sprayer}`);
  assert.equal(after.body.plans.planned.length, 0);
  assert.equal(after.body.plans.done[0].done_description, 'Перевірено форсунки, замінено 2 з 48; фільтри очищено');
  const edit = await mgr.patch(`/api/v1/maintenance-plans/${planned.id}`, { version: planned.version + 1, title: 'Змінено' });
  assert.equal(edit.status, 409, 'виконане ТО не редагується як план');
  const next = await mgr.post(`/api/v1/machinery/${m.sprayer}/maintenance-plans`, { kind: 'service', title: 'Наступне ТО', due_hours: 1100, checklist: ['Фільтри'] });
  assert.equal(next.status, 201);
  const cancelNoReason = await mgr.patch(`/api/v1/maintenance-plans/${next.body.id}`, { version: 1, cancel_reason: 'ок' });
  assert.equal(cancelNoReason.status, 422);
  const cancel = await mgr.patch(`/api/v1/maintenance-plans/${next.body.id}`, { version: 1, cancel_reason: 'Обприскувач продається' });
  assert.equal(cancel.body.plan.status, 'cancelled');

  const diesel = (env.s.extra as any).lots.diesel as string;
  const before = await bal(diesel);
  const big = await mgr.post(`/api/v1/machinery/${m.combine}/events`, { kind: 'fuel', occurred_at: nowIso(30), fuel: { value: 99999, unit: 'l' }, fuel_lot_id: diesel });
  assert.equal(big.status, 422);
  assert.equal((await st.post(`/api/v1/machinery/${m.combine}/events`, { kind: 'fuel', occurred_at: nowIso(30), fuel: { value: 50, unit: 'l' }, fuel_lot_id: diesel })).status, 403, 'видача зі складу — працівник');
  const stOwnFuel = await st.post(`/api/v1/machinery/${m.combine}/events`, { kind: 'fuel', occurred_at: nowIso(30), fuel: { value: 40, unit: 'l' } });
  assert.equal(stOwnFuel.status, 201, 'заправку без складу (з АЗС) може записати оператор');
  const fuel = await mgr.post(`/api/v1/machinery/${m.combine}/events`, { kind: 'fuel', occurred_at: nowIso(20), fuel: { value: 250, unit: 'l' }, fuel_lot_id: diesel });
  assert.equal(fuel.status, 201, fuel.text);
  assert.equal(await bal(diesel), before - 250);
  await mgr.post(`/api/v1/machine-events/${fuel.body.event.id}/void`, { reason: 'Записано не на ту машину' });
  assert.equal(await bal(diesel), before);
  const card2 = await mgr.get(`/api/v1/machinery/${m.combine}`);
  assert.equal(card2.body.fuel.this_year_l, 40);
});

test('мотогодини у факті операції; виправлення факту скасовує попередні показники', async () => {
  const agro = await login(env.base, 'agronomist@rodiva.local');
  const m = env.s.machinery;
  const cycleId = env.s.cycles.rapeseed7;
  const base = { type: 'tillage', crop_cycle_id: cycleId, machinery_id: m.tractor, weather: { source: 'manual', temp_c: 9 }, params: { kind: 'Міжрядний обробіток (тест)' } };
  const noMachine = await agro.post('/api/v1/operations', { ...base, crop_cycle_id: cycleId, id: uuid(), machinery_id: null, performed_from: nowIso(90), ext: { machine_hours: { end: 3440 } } });
  assert.equal(noMachine.status, 422);
  const back = await agro.post('/api/v1/operations', { ...base, crop_cycle_id: cycleId, id: uuid(), performed_from: nowIso(90), ext: { machine_hours: { start: 3436, end: 3432 } } });
  assert.equal(back.status, 422);
  const f = await agro.post('/api/v1/operations', { ...base, crop_cycle_id: cycleId, id: uuid(), performed_from: nowIso(90), performed_to: nowIso(1), ext: { machine_hours: { start: 3431.5, end: 3439 } } });
  assert.equal(f.status, 201, f.text);
  assert.equal(f.body.machine.hours, 3439);
  assert.deepEqual(f.body.fact.params.machine_hours, { start: 3431.5, end: 3439, worked: 7.5 });
  const fix = await agro.post('/api/v1/operations', { ...base, crop_cycle_id: cycleId, id: uuid(), supersedes_id: f.body.fact.id, performed_from: nowIso(90), performed_to: nowIso(1), ext: { machine_hours: { start: 3431.5, end: 3436.5 } } });
  assert.equal(fix.status, 201, fix.text);
  assert.equal(fix.body.machine.hours, 3436.5, 'попередні показники факту позначено недійсними');
  const voided = await query("SELECT count(*)::int AS n FROM machine_events WHERE operation_id = $1 AND voided_at IS NOT NULL", [f.body.fact.id]);
  assert.equal(voided[0].n, 2);
  const card = await agro.get(`/api/v1/machinery/${m.tractor}`);
  assert.ok(card.body.operations.some((o: any) => o.id === fix.body.fact.id));
  assert.ok(!card.body.operations.some((o: any) => o.id === f.body.fact.id), 'стара версія факту не показується');
});

test('офлайн: несправність через синхронізацію, повтор не дублює; списання машини', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  const cid = uuid();
  const ev = { client_event_id: cid, entity: 'machine.event', payload: { machinery_id: env.s.machinery.combine, kind: 'fault', occurred_at: nowIso(15), severity: 'minor', description: 'Скрип підшипника мотовила' } };
  const r1 = await st.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(r1.body.results[0].status, 'applied', r1.text);
  const r2 = await st.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(r2.body.results[0].status, 'duplicate');
  const bad = await st.post('/api/v1/sync/push', { events: [{ client_event_id: uuid(), entity: 'machine.event', payload: { machinery_id: 'nope', kind: 'fault', occurred_at: nowIso(1), severity: 'minor', description: 'x y z' } }] });
  assert.equal(bad.body.results[0].status, 'rejected');
  const unknown = await st.post('/api/v1/sync/push', { events: [{ client_event_id: uuid(), entity: 'hack.event', payload: {} }] });
  assert.equal(unknown.status, 422);

  const mgr = await login(env.base, 'manager@rodiva.local');
  const truck = await mgr.post(`/api/v1/farms/${env.s.farmId}/machinery`, { type: 'truck', model: 'Вантажівка (тест)', asset_code: 'ВТ-09', hours: 100 });
  assert.equal(truck.status, 201, truck.text);
  assert.equal((await mgr.post(`/api/v1/farms/${env.s.farmId}/machinery`, { type: 'truck', model: 'Дубль', asset_code: 'вт-09' })).status, 422);
  const ret = await mgr.post(`/api/v1/machinery/${truck.body.id}/events`, { kind: 'retire', occurred_at: nowIso(5), description: 'Акт списання №1 (тест)' });
  assert.equal(ret.body.machine.status, 'retired');
  assert.equal((await st.post(`/api/v1/machinery/${truck.body.id}/events`, { kind: 'hours_reading', occurred_at: nowIso(1), hours_reading: 120 })).status, 422);
  const patch = await mgr.patch(`/api/v1/machinery/${truck.body.id}`, { version: 1, notes: 'Передано на запчастини' });
  assert.equal(patch.status, 200, patch.text);
  assert.equal((await mgr.patch(`/api/v1/machinery/${truck.body.id}`, { version: 1, notes: 'конфлікт' })).status, 409);
});

test('фонова перевірка ресурсів: мінімальні запаси, строки придатності, ТО — без дублів', async () => {
  const s1 = await resourcesJob(getPool(), new Date());
  assert.ok(s1.low_stock >= 1, JSON.stringify(s1));
  assert.ok(s1.expiry >= 1);
  const s2 = await resourcesJob(getPool(), new Date());
  assert.deepEqual(s2, { low_stock: 0, expiry: 0, maintenance: 0 });
  const rows = await query("SELECT DISTINCT user_id FROM notifications WHERE category = 'resources' AND type = 'stock_low'");
  const ids = rows.map((r) => r.user_id);
  assert.ok(ids.includes(env.s.users.manager) && !ids.includes(env.s.users.student), 'студентам складські сповіщення не надходять');
});
