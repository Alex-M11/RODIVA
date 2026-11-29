// Звірка обробки з реєстром (ТЗ §9.1): система не призначає — лише перевіряє факт.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTreatment, registrationValidOn, type RegistryUseLite } from '../src/protection.js';

const use: RegistryUseLite = { id: 'u', crop_id: 'winter_wheat', crop_text: 'Пшениця озима', target: 'Бур’яни', rate_min: 0.8, rate_max: 1, rate_unit: 'l_ha', max_applications: 1, phi_days: 60, timing: null };
const product = { status: 'active' as const, valid_until: '2027-12-31', edition_id: 'E1', name: 'Д-демо' };
const base = { product, use, currentEditionId: 'E1', cropId: 'winter_wheat', date: '2026-10-02', previousApplications: 0 };

test('чинність реєстрації на дату', () => {
  assert.deepEqual(registrationValidOn({ status: 'active', valid_until: '2026-10-02' }, '2026-10-02'), { valid: true, reason: null });
  assert.equal(registrationValidOn({ status: 'active', valid_until: '2026-10-01' }, '2026-10-02').valid, false);
  assert.match(registrationValidOn({ status: 'revoked', valid_until: null }, '2026-10-02').reason!, /скасовано/);
  assert.equal(registrationValidOn({ status: 'expired', valid_until: null }, '2026-10-02').valid, false);
});

test('звірка обробки: норма, культура, кратність, строк очікування, погода, редакція', () => {
  const ok = checkTreatment({ ...base, rate: { value: 0.9, unit: 'l_ha' }, expectedHarvestFrom: '2027-07-10', windMs: 2, tempC: 15 });
  assert.equal(ok.status, 'ok', JSON.stringify(ok));
  assert.equal(checkTreatment({ ...base, rate: { value: 1.2, unit: 'l_ha' } }).status, 'violation');
  const low = checkTreatment({ ...base, rate: { value: 0.5, unit: 'l_ha' } });
  assert.equal(low.status, 'warning');
  assert.match(low.checks.find((c) => c.id === 'rate')!.text, /резистентності/);
  assert.equal(checkTreatment({ ...base, rate: null }).checks.find((c) => c.id === 'rate')!.status, 'warning');
  assert.equal(checkTreatment({ ...base, rate: { value: 1, unit: 'kg_ha' } }).checks.find((c) => c.id === 'rate')!.status, 'warning', 'несумісні одиниці не порівнюються');
  assert.equal(checkTreatment({ ...base, cropId: 'maize', rate: { value: 0.9, unit: 'l_ha' } }).checks.find((c) => c.id === 'crop')!.status, 'violation');
  assert.equal(checkTreatment({ ...base, previousApplications: 1, rate: { value: 0.9, unit: 'l_ha' } }).checks.find((c) => c.id === 'applications')!.status, 'violation');
  const phi = checkTreatment({ ...base, date: '2027-06-01', rate: { value: 0.9, unit: 'l_ha' }, expectedHarvestFrom: '2027-07-10' });
  assert.match(phi.checks.find((c) => c.id === 'phi')!.text, /2027-07-31/);
  assert.equal(phi.status, 'warning');
  assert.equal(checkTreatment({ ...base, rate: { value: 0.9, unit: 'l_ha' }, windMs: 6 }).checks.find((c) => c.id === 'weather')!.status, 'warning');
  assert.equal(checkTreatment({ ...base, currentEditionId: 'E2', rate: { value: 0.9, unit: 'l_ha' } }).checks.find((c) => c.id === 'edition')!.status, 'warning');
  assert.equal(checkTreatment({ ...base, product: { ...product, valid_until: '2026-01-01' }, rate: { value: 0.9, unit: 'l_ha' } }).status, 'violation');
});
