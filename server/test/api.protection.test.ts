// Захист рослин (ТЗ §9.1–9.2, §27.2): довідник реєстру з редакціями, імпорт CSV з перевіркою рядків,
// «чотири очі» (редактор перевіряє, адміністратор публікує), журнал обробок зі звіркою регламенту.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, login, query, setup, getPool, type TestEnv } from './helpers.js';
import { uuid } from '../../shared/src/ids.js';
import { registryJob } from '../src/modules/protection/registry.jobs.js';
import { DEMO_REGISTRY_CSV } from '../src/db/seed-v2.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());

const nowIso = (minAgo = 60) => new Date(Date.now() - minAgo * 60000).toISOString();
async function regIds(c: Client, number: string, crop: string) {
  const r = await c.get(`/api/v1/registry/products?q=${encodeURIComponent(number)}`);
  const p = r.body.items.find((x: any) => x.registration_number === number);
  return { product: p.id as string, use: p.uses.find((u: any) => u.crop_id === crop)?.id as string, p };
}
const treat = (cycle: string, ext: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: uuid(), type: 'protection', crop_cycle_id: cycle, performed_from: nowIso(90), performed_to: nowIso(30), area_ha: 5,
  weather: { source: 'manual', temp_c: 12, wind_ms: 2 }, params: { product_name: 'з довідника', target: 'бур’яни', product_rate: { value: 0.9, unit: 'l_ha' }, bbch: 13 },
  ext, ...extra
});

test('довідник: чинна редакція з джерелом і датою перевірки; пошук; чинність реєстрації на сьогодні', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  const info = await st.get('/api/v1/registry');
  assert.equal(info.status, 200);
  assert.equal(info.body.edition.status, 'published');
  assert.ok(info.body.edition.source_url.startsWith('https://'));
  assert.ok(info.body.edition.checked_at);
  assert.equal(info.body.edition.is_demo, true);
  assert.equal(info.body.products, 5);
  const wheat = await st.get('/api/v1/registry/products?crop_id=winter_wheat');
  assert.deepEqual(wheat.body.items.map((p: any) => p.registration_number).sort(), ['НАВЧ-0001', 'НАВЧ-0002', 'НАВЧ-0003', 'НАВЧ-0004']);
  const old = wheat.body.items.find((p: any) => p.registration_number === 'НАВЧ-0004');
  assert.equal(old.validity.valid, false);
  assert.match(old.validity.reason, /2026-06-30/);
  const byName = await st.get('/api/v1/registry/products?q=фунгіцид');
  assert.equal(byName.body.items.length, 2);
  const card = await st.get(`/api/v1/registry/products/${old.id}`);
  assert.equal(card.body.is_current, true);
  assert.equal(card.body.product.uses[0].rate_max, 0.7);
  assert.equal((await st.get('/api/v1/registry/by-number/НАВЧ-0003')).body.product.name.includes('І-демо'), true);
  // студент не бачить редакцій і не імпортує
  assert.equal((await st.get('/api/v1/registry/editions')).status, 403);
});

test('обробка за реєстром: знімок запису реєстру, документ підставляється, звірка «відповідає»', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const { product, use } = await regIds(s1, 'НАВЧ-0002', 'winter_wheat');
  const r = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: product, registry_use_id: use }, { params: { product_name: 'будь-що', target: 'септоріоз', product_rate: { value: 0.6, unit: 'l_ha' } } }));
  assert.equal(r.status, 201, r.text);
  const p = r.body.fact.params;
  assert.equal(p.product_name, 'Фунгіцид навчальний «Ф-демо» (умовний препарат)', 'назва — з реєстру, не з введення');
  assert.equal(p.registry_snapshot.registration_number, 'НАВЧ-0002');
  assert.equal(p.registry_snapshot.check_status, 'verified');
  assert.equal(p.compliance.status, 'ok', JSON.stringify(p.compliance));
  assert.match(r.body.fact.official_doc_ref, /НАВЧ-0002/);
  // фунгіцид на ріпаку — регламент іншої культури для пшениці не підходить
  const rape = await regIds(s1, 'НАВЧ-0002', 'winter_rapeseed');
  const wrongCrop = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: rape.product, registry_use_id: rape.use }));
  assert.equal(wrongCrop.status, 201);
  assert.equal(wrongCrop.body.fact.params.compliance.status, 'violation');
  assert.ok(wrongCrop.body.fact.params.compliance.checks.some((c: any) => c.id === 'crop' && c.status === 'violation'));
  // чужий регламент (від іншого препарату) — помилка запиту
  const other = await regIds(s1, 'НАВЧ-0001', 'winter_wheat');
  const mismatch = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: product, registry_use_id: other.use }));
  assert.equal(mismatch.status, 422);
});

test('порушення: норма понад регламент, кратність, протермінована реєстрація — запис зберігається, агроном отримує на перевірку', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const { product, use } = await regIds(s1, 'НАВЧ-0003', 'winter_wheat');
  const high = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: product, registry_use_id: use }, { params: { product_name: 'з реєстру', target: 'попелиці', product_rate: { value: 0.3, unit: 'l_ha' } } }));
  assert.equal(high.status, 201, high.text);
  const rate = high.body.fact.params.compliance.checks.find((c: any) => c.id === 'rate');
  assert.equal(rate.status, 'violation');
  assert.match(rate.text, /перевищує/);
  assert.ok(high.body.warnings.some((w: string) => /перевищує/.test(w)));
  const n = await query("SELECT user_id FROM notifications WHERE type = 'protection_review' AND dedupe_key = $1", [`protection_review:${high.body.fact.id}`]);
  const ids = n.map((x) => x.user_id);
  assert.ok(ids.includes(env.s.users.agronomist) && ids.includes(env.s.users.teacher) && !ids.includes(env.s.users.student));
  // друга обробка — у межах кратності (2), третя — порушення
  const second = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: product, registry_use_id: use }, { params: { product_name: 'з реєстру', target: 'попелиці', product_rate: { value: 0.12, unit: 'l_ha' } } }));
  assert.equal(second.body.fact.params.compliance.checks.find((c: any) => c.id === 'applications').status, 'ok');
  const third = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: product, registry_use_id: use }, { params: { product_name: 'з реєстру', target: 'попелиці', product_rate: { value: 0.12, unit: 'l_ha' } } }));
  assert.equal(third.body.fact.params.compliance.checks.find((c: any) => c.id === 'applications').status, 'violation');
  // виправлення першого запису не рахується як ще одна обробка
  const fix = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: product, registry_use_id: use }, { supersedes_id: high.body.fact.id, params: { product_name: 'з реєстру', target: 'попелиці', product_rate: { value: 0.12, unit: 'l_ha' } } }));
  assert.equal(fix.status, 201, fix.text);
  const app = fix.body.fact.params.compliance.checks.find((c: any) => c.id === 'applications');
  assert.match(app.text, /Обробка 3 з 2|3-та/);
  assert.equal(fix.body.fact.params.compliance.checks.find((c: any) => c.id === 'rate').status, 'ok');

  const old = await regIds(s1, 'НАВЧ-0004', 'winter_wheat');
  const expired = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: old.product, registry_use_id: old.use }, { params: { product_name: 'з реєстру', target: 'бур’яни', product_rate: { value: 0.6, unit: 'l_ha' } } }));
  assert.equal(expired.body.fact.params.compliance.checks.find((c: any) => c.id === 'registration').status, 'violation');
  // сильний вітер — застереження
  const windy = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: old.product, registry_use_id: old.use }, { weather: { source: 'manual', temp_c: 12, wind_ms: 7 } }));
  assert.ok(windy.body.fact.params.compliance.checks.some((c: any) => c.id === 'weather' && c.status === 'warning'));
});

test('без довідника: потрібен офіційний документ; запис «не перевірено» йде на перевірку', async () => {
  const s1 = await login(env.base, 'student@rodiva.local');
  const noDoc = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, {}));
  assert.equal(noDoc.status, 422);
  const ok = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, {}, { official_doc_ref: 'Етикетка препарату, фото в архіві кафедри №12' }));
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.fact.params.compliance.status, 'unverified');
  const n = await query("SELECT count(*)::int AS n FROM notifications WHERE dedupe_key = $1", [`protection_review:${ok.body.fact.id}`]);
  assert.ok(n[0].n >= 1);
  // офлайн-синхронізація того самого — однаковий результат, повтор не дублює
  const cid = uuid();
  const ev = { client_event_id: cid, entity: 'operation.fact', payload: treat(env.s.cycles.wheat3, {}, { official_doc_ref: 'Етикетка препарату (офлайн)' }) };
  const r1 = await s1.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(r1.body.results[0].status, 'applied');
  assert.ok(r1.body.results[0].warnings.some((w: string) => /не з довідника/.test(w)));
  assert.equal((await s1.post('/api/v1/sync/push', { events: [ev] })).body.results[0].status, 'duplicate');
});

test('журнал обробок господарства: поля доступу, звірка, партія зі складу, CSV з усіма полями ТЗ §9.2', async () => {
  const agro = await login(env.base, 'agronomist@rodiva.local');
  const r = await agro.get(`/api/v1/farms/${env.s.farmId}/treatments`);
  assert.equal(r.status, 200);
  const seeded = r.body.items.find((t: any) => t.id === (env.s.extra as any).treatmentFactId);
  assert.equal(seeded.registration_number, 'НАВЧ-0001');
  assert.equal(seeded.compliance.status, 'ok');
  assert.deepEqual(seeded.lots.map((l: any) => l.lot_code), ['ЗЗР-2026-004'], 'прострочена партія пропущена FIFO');
  assert.equal(seeded.zone, 'північна половина поля');
  const csv = await agro.req('GET', `/api/v1/farms/${env.s.farmId}/treatments?format=csv`);
  const head = csv.text.replace(/^﻿/, '').split('\r\n')[0];
  for (const col of ['Дата й час', 'Поле', 'Зона', 'Культура', 'Фаза BBCH', 'Препарат', '№ реєстрації', 'Партія (склад)', 'Оператор', 'Техніка', 'Погода', 'Буферні зони / примітки', 'Документ']) assert.ok(head.includes(col), col);
  assert.ok(csv.text.includes('порушення регламенту'));
  // студент 2 бачить лише свої поля
  const s2 = await login(env.base, 'student2@rodiva.local');
  const r2 = await s2.get(`/api/v1/farms/${env.s.farmId}/treatments`);
  assert.equal(r2.body.items.length, 0);
});

test('редакції: імпорт CSV з перевіркою рядків, порівняння, перевірка редактором, публікація адміністратором', async () => {
  const agro = await login(env.base, 'agronomist@rodiva.local');
  const admin = await login(env.base, 'admin@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  const e = await agro.post('/api/v1/registry/editions', { title: 'Редакція 15.10.2026 (тест)', source_url: 'https://example.org/registry', published_at: '2026-10-15', copy_current: true });
  assert.equal(e.status, 201, e.text);
  assert.equal(e.body.copied, 5);
  const csvUp = (c: Client, id: string, body: string, qs = '') => c.req('POST', `/api/v1/registry/editions/${id}/import${qs}`, undefined, { raw: Buffer.from(body, 'utf8'), headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
  assert.equal((await csvUp(st, e.body.id, DEMO_REGISTRY_CSV)).status, 403);
  // помилки по рядках — нічого не записується
  const bad = DEMO_REGISTRY_CSV + '\nНАВЧ-0009;Тест;pesticide;herbicide;;;;31.12.2027;active;;;;wheat_x;Пшениця;Бур’яни;2;1;l_m2;0;-1;';
  const rep = await csvUp(agro, e.body.id, bad, '?mode=replace');
  assert.equal(rep.status, 200, rep.text);
  assert.equal(rep.body.written, false);
  assert.equal(rep.body.errors_total, 1);
  assert.equal(rep.body.errors[0].line, 10);
  for (const part of ['РРРР-ММ-ДД', 'wheat_x', 'l_m2', 'мінімальна норма більша', 'кратність', 'строк очікування']) assert.ok(rep.body.errors[0].message.includes(part), part);
  // нова редакція: НАВЧ-0003 продовжено, НАВЧ-0005 вилучено, додано НАВЧ-0006
  const next = DEMO_REGISTRY_CSV.split('\n').filter((l) => !l.startsWith('НАВЧ-0005')).map((l) => (l.startsWith('НАВЧ-0003') ? l.replace('2027-12-31', '2030-12-31') : l)).join('\n')
    + '\nНАВЧ-0006;Протруйник навчальний «П-демо»;pesticide;seed_treatment;речовина Е;ТН;Вигаданий;2031-01-01;active;3;https://example.org/label;;sunflower;Соняшник;Ґрунтові шкідники;0,5;0,6;kg_ha;1;;Обробка насіння';
  const dry = await csvUp(agro, e.body.id, next, '?dry_run=1');
  assert.equal(dry.body.written, false);
  assert.equal(dry.body.products, 5);
  const ok = await csvUp(agro, e.body.id, next);
  assert.equal(ok.body.written, true, ok.text);
  const d = await agro.get(`/api/v1/registry/editions/${e.body.id}/diff`);
  assert.deepEqual(d.body.added.map((x: any) => x.registration_number), ['НАВЧ-0006']);
  assert.deepEqual(d.body.removed.map((x: any) => x.registration_number), ['НАВЧ-0005']);
  assert.ok(d.body.changed.some((x: any) => x.registration_number === 'НАВЧ-0003' && x.changes.some((c: string) => c.includes('2030-12-31'))));
  // чернетку не видно в загальному пошуку
  assert.ok(!(await st.get('/api/v1/registry/products?q=П-демо')).body.items.length);
  // публікувати може лише адміністратор і лише перевірену редакцію
  assert.equal((await agro.post(`/api/v1/registry/editions/${e.body.id}/publish`, { checked_at: '2026-10-05' })).status, 403);
  assert.equal((await admin.post(`/api/v1/registry/editions/${e.body.id}/publish`, { checked_at: '2026-10-05' })).status, 409);
  const rv = await agro.post(`/api/v1/registry/editions/${e.body.id}/review`, { note: 'Звірено з наказами' });
  assert.equal(rv.body.status, 'reviewed', rv.text);
  const pub = await admin.post(`/api/v1/registry/editions/${e.body.id}/publish`, { checked_at: new Date().toISOString().slice(0, 10) });
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.body.status, 'published');
  const all = await agro.get('/api/v1/registry/editions');
  assert.equal(all.body.items.filter((x: any) => x.status === 'published').length, 1);
  assert.equal(all.body.items.find((x: any) => x.id === (env.s.extra as any).registryEditionId).status, 'retired');
  // опубліковане незмінне: ні імпорт, ні пряма зміна в БД, ні видалення
  assert.equal((await csvUp(agro, e.body.id, next)).status, 409);
  await assert.rejects(query("UPDATE registry_products SET name = 'x' WHERE edition_id = $1", [e.body.id]), /не можна змінювати/);
  assert.equal((await agro.del(`/api/v1/registry/editions/${e.body.id}`)).status, 409);
  // і навіть напряму в базі: опубліковану не повернути в чернетку, виведену — не відновити, жодну — не видалити
  await assert.rejects(query("UPDATE registry_editions SET status = 'draft' WHERE id = $1", [e.body.id]), /не можна повернути в чернетку/);
  await assert.rejects(query("UPDATE registry_editions SET status = 'published' WHERE id = $1", [(env.s.extra as any).registryEditionId]), /не можна повернути/);
  await assert.rejects(query('DELETE FROM registry_editions WHERE id = $1', [e.body.id]), /не можна видалити/);
  // старі записи журналу зберігають знімок попередньої редакції; новий запис зі старої редакції — застереження
  const s1 = await login(env.base, 'student@rodiva.local');
  const t = await query("SELECT params->'registry_snapshot'->>'edition_id' AS e FROM operations WHERE id = $1", [(env.s.extra as any).treatmentFactId]);
  assert.equal(t[0].e, (env.s.extra as any).registryEditionId);
  const oldUse = await query("SELECT u.id, p.id AS pid FROM registry_uses u JOIN registry_products p ON p.id = u.product_id WHERE p.edition_id = $1 AND p.registration_number = 'НАВЧ-0001' AND u.crop_id = 'winter_wheat'", [(env.s.extra as any).registryEditionId]);
  const fromOld = await s1.post('/api/v1/operations', treat(env.s.cycles.wheat3, { registry_product_id: oldUse[0].pid, registry_use_id: oldUse[0].id }));
  assert.ok(fromOld.body.fact.params.compliance.checks.some((c: any) => c.id === 'edition' && c.status === 'warning'));
  assert.equal(fromOld.body.fact.params.registry_snapshot.check_status, 'outdated_edition');
});

test('нагадування: давно не звіряли реєстр — адміністраторам; препарат на складі без чинної реєстрації — комірнику', async () => {
  await query("UPDATE registry_editions SET checked_at = '2026-01-01' WHERE status = 'published'");
  await query("UPDATE products SET registry_number = 'НАВЧ-0005' WHERE farm_id = $1 AND category = 'pesticide'", [env.s.farmId]);
  const r = await registryJob(getPool(), new Date());
  assert.equal(r.stale, 1);
  assert.equal(r.stock, 2, 'НАВЧ-0005 немає в чинній редакції — сповіщення керівнику й агроному');
  const again = await registryJob(getPool(), new Date());
  assert.deepEqual(again, { stale: 0, stock: 0 });
  const admin = await login(env.base, 'admin@rodiva.local');
  const cur = (await admin.get('/api/v1/registry')).body.edition;
  assert.equal(cur.stale, true);
  const chk = await admin.post(`/api/v1/registry/editions/${cur.id}/checked`, { checked_at: new Date().toISOString().slice(0, 10) });
  assert.equal(chk.status, 200, chk.text);
  assert.equal(chk.body.stale, false);
});
