// Склад і техніка: FIFO, строки придатності, стан машини, мотогодини (ТЗ §10.1–10.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocateFifo, expiryStatus, fifoOrder, stockStatus, type FifoLot } from '../src/inventory.js';
import { checkHoursReading, deriveMachineStatus, nextPlannedService, serviceDue } from '../src/machinery.js';

const lot = (id: string, balance: number, received: string | null, extra: Partial<FifoLot> = {}): FifoLot => ({
  id, lot_code: id, balance, unit: 'kg', received_at: received, created_at: '2026-01-01T00:00:00Z', expires_at: null, ...extra
});

test('FIFO: старіша партія першою, прострочені й порожні пропускаються, нестача рахується', () => {
  const lots = [lot('B', 50, '2026-03-01'), lot('A', 30, '2026-02-01'), lot('X', 0, '2026-01-01'), lot('E', 100, '2025-06-01', { expires_at: '2026-05-01' })];
  assert.deepEqual(fifoOrder(lots).map((l) => l.id), ['E', 'X', 'A', 'B']);
  const r = allocateFifo(lots, { value: 60, unit: 'kg' }, '2026-06-01');
  assert.deepEqual(r.allocations.map((a) => [a.lot_id, a.quantity.value]), [['A', 30], ['B', 30]]);
  assert.equal(r.shortfall, null);
  assert.deepEqual(r.skipped.map((s) => [s.lot_id, s.reason]), [['E', 'expired'], ['X', 'empty']]);
  const short = allocateFifo(lots, { value: 0.1, unit: 't' }, '2026-06-01');
  assert.deepEqual(short.shortfall, { value: 0.02, unit: 't' });
  assert.equal(short.allocations.reduce((s, a) => s + a.quantity.value, 0), 80);
  // партія в тоннах — частка в одиницях партії
  const t = allocateFifo([lot('T', 1.5, '2026-01-01', { unit: 't' })], { value: 250, unit: 'kg' }, '2026-06-01');
  assert.deepEqual(t.allocations[0].quantity, { value: 0.25, unit: 't' });
  // несумісні одиниці не змішуються
  const u = allocateFifo([lot('L', 10, null, { unit: 'l' })], { value: 5, unit: 'kg' }, '2026-06-01');
  assert.equal(u.skipped[0].reason, 'unit');
  assert.deepEqual(u.shortfall, { value: 5, unit: 'kg' });
  // без дати надходження — за датою внесення
  assert.deepEqual(fifoOrder([lot('N', 1, null, { created_at: '2026-04-01T00:00:00Z' }), lot('M', 1, '2026-03-15')]).map((l) => l.id), ['M', 'N']);
});

test('строки придатності й статус запасу', () => {
  assert.equal(expiryStatus(null, '2026-10-06'), null);
  assert.equal(expiryStatus('2026-10-05', '2026-10-06'), 'expired');
  assert.equal(expiryStatus('2026-10-06', '2026-10-06'), 'soon');
  assert.equal(expiryStatus('2026-11-05', '2026-10-06'), 'soon');
  assert.equal(expiryStatus('2026-11-06', '2026-10-06'), 'ok');
  assert.equal(stockStatus(0, 10), 'out');
  assert.equal(stockStatus(5, 10), 'low');
  assert.equal(stockStatus(5, null), 'ok');
});

test('ТО: строк за датою або мотогодинами — що раніше; стан машини виводиться з фактів', () => {
  assert.equal(serviceDue({ due_date: '2026-10-01', due_hours: null }, 0, '2026-10-06'), 'overdue');
  assert.equal(serviceDue({ due_date: '2026-10-10', due_hours: null }, 0, '2026-10-06'), 'soon');
  assert.equal(serviceDue({ due_date: '2027-01-01', due_hours: 500 }, 495, '2026-10-06'), 'soon');
  assert.equal(serviceDue({ due_date: '2027-01-01', due_hours: 500 }, 500, '2026-10-06'), 'overdue');
  assert.equal(serviceDue({ due_date: null, due_hours: 500 }, 100, '2026-10-06'), 'ok');
  const plans = [
    { id: '1', title: 'ТО-3', due_date: null, due_hours: 3800, status: 'planned' as const },
    { id: '2', title: 'Огляд', due_date: '2026-10-10', due_hours: null, status: 'planned' as const },
    { id: '3', title: 'Старе', due_date: '2026-01-01', due_hours: null, status: 'done' as const }
  ];
  assert.equal(nextPlannedService(plans, 3420, '2026-10-06')!.id, '2');
  assert.deepEqual(deriveMachineStatus({ retired: false, hours: 3420, today: '2026-10-06', openFaults: [], plans }), { status: 'ready', reasons: [] });
  assert.equal(deriveMachineStatus({ retired: false, hours: 3800, today: '2026-10-06', openFaults: [], plans }).status, 'maintenance_due');
  const broken = deriveMachineStatus({ retired: false, hours: 1, today: '2026-10-06', openFaults: [{ severity: 'blocking', description: 'Не заводиться' }], plans });
  assert.equal(broken.status, 'broken');
  assert.match(broken.reasons[0], /Не заводиться/);
  const minor = deriveMachineStatus({ retired: false, hours: 1, today: '2026-10-06', openFaults: [{ severity: 'minor', description: 'Скрип' }], plans: [] });
  assert.equal(minor.status, 'ready');
  assert.equal(minor.reasons.length, 1);
  assert.equal(deriveMachineStatus({ retired: true, hours: 1, today: '2026-10-06', openFaults: [{ severity: 'blocking', description: 'x' }], plans }).status, 'retired');
});

test('мотогодини: не менше попереднього, не більше пізнішого, без неймовірних стрибків', () => {
  assert.equal(checkHoursReading(100, null, null), null);
  assert.match(checkHoursReading(99, 100, null)!, /менший/);
  assert.equal(checkHoursReading(99.97, 100, null), null, 'допуск на округлення лічильника');
  assert.match(checkHoursReading(130, 100, 120)!, /пізніший/);
  assert.match(checkHoursReading(2500, 100, null)!, /2000/);
  assert.match(checkHoursReading(-1, null, null)!, /невід’ємне/);
});
