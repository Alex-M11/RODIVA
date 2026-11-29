// Офлайн-синхронізація (ТЗ §18.1, §19, Додаток Г «Офлайн-черга не дублює записи після retry»).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, query, setup, type TestEnv } from './helpers.js';
import { uuid } from '../../shared/src/ids.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

test('повторна відправка тієї самої події не створює дубліката', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const ev = { client_event_id: uuid(), entity: 'observation.create', payload: { id: uuid(), field_id: env.s.fieldIds.f3, category: 'weed', description: 'Амброзія по краю', observed_at: '2026-10-04T10:00:00Z' } };
  const r1 = await s1.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.body.results[0].status, 'applied');
  assert.ok(r1.body.results[0].server_version >= 1);
  const r2 = await s1.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(r2.body.results[0].status, 'duplicate');
  assert.equal(r2.body.results[0].entity_id, r1.body.results[0].entity_id);
  const n = await query('SELECT count(*)::int AS n FROM observations WHERE client_event_id = $1', [ev.client_event_id]);
  assert.equal(n[0].n, 1);
});

test('пачка: відхилена подія не блокує інші; конфлікт плану повертає серверну версію', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const plan = (await s1.get(`/api/v1/cycles/${env.s.cycles.wheat3}`)).body.plans[0];
  const t = await login(env.base, 'teacher@rodiva.local');
  // план пшениці №1 студента 2 — конфліктне оновлення
  const p1 = (await t.get(`/api/v1/cycles/${env.s.cycles.wheat1}`)).body.plans[0];
  const s2 = await login(env.base, 'student2@rodiva.local');
  const ok1 = await s2.post('/api/v1/sync/push', { events: [{ client_event_id: uuid(), entity: 'plan.update', payload: { id: p1.id, version: p1.version, planned_date: '2026-10-09' } }] });
  assert.equal(ok1.body.results[0].status, 'applied', JSON.stringify(ok1.body));
  const res = await s2.post('/api/v1/sync/push', {
    events: [
      { client_event_id: uuid(), entity: 'plan.update', payload: { id: p1.id, version: p1.version, planned_date: '2026-10-10' } },
      { client_event_id: uuid(), entity: 'observation.create', payload: { field_id: env.s.fieldIds.f3, category: 'other', description: 'Не моє поле', observed_at: '2026-10-04T10:00:00Z' } },
      { client_event_id: uuid(), entity: 'observation.create', payload: { field_id: env.s.fieldIds.f1, category: 'emergence', description: 'Сходи ще не з’явилися', observed_at: '2026-10-04T10:00:00Z' } }
    ]
  });
  const [conflict, rejected, applied] = res.body.results;
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.server.planned_date, '2026-10-09');
  assert.equal(rejected.status, 'rejected');
  assert.equal(applied.status, 'applied');
  void plan;
  const receipts = await query("SELECT status, count(*)::int AS n FROM sync_receipts GROUP BY status");
  assert.ok(receipts.some((r) => r.status === 'conflict'));
});

test('офлайн-факт посіву через чергу генерує календар так само, як онлайн', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  const cy = await t.post(`/api/v1/fields/${env.s.fieldIds.f1}/cycles`, { season_year: 2028, crop_id: 'winter_rapeseed', predecessor_status: 'unknown' });
  const ev = {
    client_event_id: uuid(), entity: 'operation.fact',
    payload: { id: uuid(), type: 'sowing', crop_cycle_id: cy.body.id, performed_from: '2026-09-30T07:00:00Z', device_created_at: '2026-09-30T07:30:00Z', weather: { source: 'manual', temp_c: 10 }, params: { seeding_rate: { value: 4.5, unit: 'mln_seeds_ha' }, depth_points: [{ label: 'Т1', depth: { value: 3, unit: 'cm' } }] } }
  };
  const r = await t.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(r.body.results[0].status, 'applied', JSON.stringify(r.body));
  const cyc = await t.get(`/api/v1/cycles/${cy.body.id}`);
  assert.equal(cyc.body.cycle.status, 'sown');
  assert.equal(cyc.body.cycle.harvest_from, '2027-07-20'); // ріпак озимий: 293–335 днів від сівби (FiBL + CCC)
  const retry = await t.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(retry.body.results[0].status, 'duplicate');
});

test('pull: зміни лише доступних полів з курсором', async () => {
  const s2 = await login(env.base, 'student2@rodiva.local');
  const r = await s2.post('/api/v1/sync/pull', {});
  assert.equal(r.status, 200);
  assert.ok(r.body.fields.every((f: any) => f.id === env.s.fieldIds.f1));
  assert.ok(r.body.observations.every((o: any) => o.field_id === env.s.fieldIds.f1));
  const r2 = await s2.post('/api/v1/sync/pull', { since: r.body.cursor });
  assert.equal(r2.body.fields.length, 0);
});

test('чужий client_event_id не перехоплюється іншим користувачем', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const id = uuid();
  await s1.post('/api/v1/sync/push', { events: [{ client_event_id: id, entity: 'observation.create', payload: { field_id: env.s.fieldIds.f3, category: 'other', description: 'Перевірка', observed_at: '2026-10-04T10:00:00Z' } }] });
  const s2 = await login(env.base, 'student2@rodiva.local');
  const r = await s2.post('/api/v1/sync/push', { events: [{ client_event_id: id, entity: 'observation.create', payload: { field_id: env.s.fieldIds.f1, category: 'other', description: 'Спроба', observed_at: '2026-10-04T10:00:00Z' } }] });
  assert.equal(r.body.results[0].status, 'rejected');
});
