// Редактор довідників (ТЗ §27.2) і повна історія змін об’єктів (ТЗ §5.20): пропозиція → перевірка іншою
// людиною → публікація адміністратором нової версії; незмінні версії; конфлікт застарілої пропозиції.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { getPool, login, query, setup, type TestEnv } from './helpers.js';
import { ensureReferenceData } from '../src/db/reference.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  await env.close();
});

async function cropData(c: any, patch: Record<string, unknown> = {}) {
  const keys = ['name', 'name_genitive', 'latin', 'is_winter', 'base_temp_c', 'emergence_days_min', 'emergence_days_max', 'emergence_check_days', 'scouting_interval_days', 'veg_days_min', 'veg_days_max', 'gdd_required', 'spring_resume', 'source_id', 'review_note'];
  return { ...Object.fromEntries(keys.map((k) => [k, c[k] ?? null])), ...patch };
}

test('зміна культури: автор ≠ перевіряльник, публікує адміністратор, версія зростає, історія незмінна', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  const g = await login(env.base, 'agronomist@rodiva.local');
  const a = await login(env.base, 'admin@rodiva.local');
  const s = await login(env.base, 'student@rodiva.local');
  const cur = (await t.get('/api/v1/reference-editor/crop/winter_wheat')).body.item;
  assert.equal(cur.version, 1);
  assert.equal((await s.get('/api/v1/reference-editor/crop')).status, 403);

  const bad = await t.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'winter_wheat', data: await cropData(cur, { veg_days_min: 300, veg_days_max: 280 }), note: 'Тест' });
  assert.equal(bad.status, 422);
  const noSpring = await t.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'winter_wheat', data: await cropData(cur, { spring_resume: null }), note: 'Тест' });
  assert.equal(noSpring.status, 422);
  // чернетку без змін можна запропонувати затвердити «як є»; тут її відхиляють, бо далі змінюють значення
  const same = await t.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'winter_wheat', data: await cropData(cur), note: 'Звірено з джерелами — затвердити як є' });
  assert.equal(same.status, 200, same.text);
  assert.equal((await g.post(`/api/v1/reference-editor/revisions/${same.body.revision.id}/reject`, { note: 'Спершу уточнимо вегетацію' })).status, 200);

  const p = await t.post('/api/v1/reference-editor/revisions', {
    entity: 'crop', entity_id: 'winter_wheat', data: await cropData(cur, { veg_days_min: 280, veg_days_max: 300 }), note: 'Картка сорту «Демо», с. 3: 280–300 днів'
  });
  assert.equal(p.status, 200, p.text);
  const rid = p.body.revision.id;
  assert.equal((await t.post(`/api/v1/reference-editor/revisions/${rid}/review`)).status, 403); // автор
  assert.equal((await g.post(`/api/v1/reference-editor/revisions/${rid}/publish`)).status, 403); // не адміністратор
  assert.equal((await a.post(`/api/v1/reference-editor/revisions/${rid}/publish`)).status, 409); // ще не перевірено
  assert.equal((await g.post(`/api/v1/reference-editor/revisions/${rid}/review`)).status, 200);
  const pub = await a.post(`/api/v1/reference-editor/revisions/${rid}/publish`);
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.body.version, 2);

  const after = (await t.get('/api/v1/reference-editor/crop/winter_wheat')).body;
  assert.equal(after.item.version, 2);
  assert.equal(after.item.status, 'published');
  assert.equal(after.item.veg_days_min, 280);
  assert.deepEqual(after.history.map((h: any) => h.version), [2, 1]);
  assert.equal(after.history[1].data.veg_days_min, 300); // попередня версія (стартова, з джерелом) збережена як була
  // змінене значення більше не «підтверджує» стара цитата — джерелом стає обґрунтування пропозиції
  assert.match(after.param_sources.veg_days.note, /Змінено у версії 2: Картка сорту/);
  assert.equal(after.param_sources.base_temp_c.source_id, 'usda-fas-wheat-models');
  // опубліковану версію без змін «затвердити» вже не можна
  assert.equal((await t.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'winter_wheat', data: await cropData(after.item), note: 'Без змін' })).status, 422);
  assert.match(after.history[0].note, /Картка сорту/);
  // цикл, розрахований за версією 1, лишається з нею
  assert.ok(after.usage.some((u: any) => u.version === 1));
  await assert.rejects(query(`UPDATE reference_history SET status = 'x' WHERE entity_id = 'winter_wheat'`), /не можна змінити/);

  // дві пропозиції від однієї версії: друга після публікації першої — конфлікт
  const c2 = (await t.get('/api/v1/reference-editor/crop/winter_wheat')).body.item;
  const r1 = (await t.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'winter_wheat', data: await cropData(c2, { gdd_required: 1450 }), note: 'Уточнення GDD' })).body.revision.id;
  const r2 = (await g.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'winter_wheat', data: await cropData(c2, { base_temp_c: 5 }), note: 'Базова температура' })).body.revision.id;
  await g.post(`/api/v1/reference-editor/revisions/${r1}/review`);
  await t.post(`/api/v1/reference-editor/revisions/${r2}/review`);
  assert.equal((await a.post(`/api/v1/reference-editor/revisions/${r1}/publish`)).body.version, 3);
  const stale = await a.post(`/api/v1/reference-editor/revisions/${r2}/publish`);
  assert.equal(stale.status, 409);
  assert.match(stale.body.error.message, /змінено після пропозиції/);
  assert.equal((await g.post(`/api/v1/reference-editor/revisions/${r2}/reject`, { note: 'Застаріла' })).status, 200);
  const log = await query(`SELECT action FROM audit_logs WHERE action LIKE 'reference.%'`);
  assert.ok(['reference.propose', 'reference.review', 'reference.publish', 'reference.reject'].every((x) => log.some((l) => l.action === x)));
});

test('нова культура й джерело; виведення з ужитку без видалення', async () => {
  const t = await login(env.base, 'teacher@rodiva.local');
  const a = await login(env.base, 'admin@rodiva.local');
  const p = await a.post('/api/v1/reference-editor/revisions', {
    entity: 'crop', entity_id: 'winter_oats',
    data: { name: 'Овес озимий', is_winter: true, spring_resume: '03-20', veg_days_min: 280, veg_days_max: 295, base_temp_c: 4, source_id: 'rodiva-edu-crops-2026' },
    note: 'Навчальна культура для практики'
  });
  assert.equal(p.status, 200, p.text);
  await t.post(`/api/v1/reference-editor/revisions/${p.body.revision.id}/review`);
  assert.equal((await a.post(`/api/v1/reference-editor/revisions/${p.body.revision.id}/publish`)).body.version, 1);
  const ref = (await t.get('/api/v1/reference/crops')).body.crops;
  assert.ok(ref.some((c: any) => c.id === 'winter_oats' && c.status === 'published'));
  assert.equal((await a.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'Bad Id', data: { name: 'X', is_winter: false }, note: 'тест' })).status, 422);

  const src = (await t.get('/api/v1/reference-editor/source/gdd-wikipedia')).body.item;
  const sp = await t.post('/api/v1/reference-editor/revisions', { entity: 'source', entity_id: 'gdd-wikipedia', data: { ...src, id: undefined, version: undefined, checked_at: '2026-10-08' }, note: 'Повторна перевірка посилання' });
  assert.equal(sp.status, 200, sp.text);
  const ag = await login(env.base, 'agronomist@rodiva.local');
  await ag.post(`/api/v1/reference-editor/revisions/${sp.body.revision.id}/review`);
  assert.equal((await a.post(`/api/v1/reference-editor/revisions/${sp.body.revision.id}/publish`)).body.version, 2);

  const ret = await a.post('/api/v1/reference-editor/crop/peas/retire', { note: 'Не вирощується в навчальному господарстві' });
  assert.equal(ret.status, 200, ret.text);
  assert.ok(!(await t.get('/api/v1/reference/crops')).body.crops.some((c: any) => c.id === 'peas'));
  const peas = (await t.get('/api/v1/reference-editor/crop/peas')).body;
  assert.equal(peas.item.status, 'retired');
  assert.ok(peas.history.length >= 2);
  const open = (await t.get('/api/v1/reference-editor/revisions?status=open')).body.items;
  assert.equal(open.length, 0);
});

test('історія змін: поле з пов’язаними записами, техніка, партія; доступ за об’єктом', async () => {
  const g = await login(env.base, 'agronomist@rodiva.local');
  const h = await g.get(`/api/v1/history/field/${env.s.fieldIds.f3}`);
  assert.equal(h.status, 200, h.text);
  const actions = h.body.items.map((x: any) => x.action);
  assert.ok(actions.includes('observation.create') || actions.includes('cycle.create') || actions.includes('operation.fact'), actions.join(','));
  assert.ok(h.body.items.every((x: any) => typeof x.action_text === 'string' && x.at));
  const s2 = await login(env.base, 'student2@rodiva.local');
  assert.equal((await s2.get(`/api/v1/history/field/${env.s.fieldIds.f3}`)).status, 404);
  const s1 = await login(env.base, 'student@rodiva.local');
  const own = await s1.get(`/api/v1/history/field/${env.s.fieldIds.f3}`);
  assert.equal(own.status, 200);
  const m = Object.values(env.s.machinery)[0] as string;
  const mh = await g.get(`/api/v1/history/machinery/${m}`);
  assert.equal(mh.status, 200, mh.text);
  const lot = Object.values(env.s.lots)[0] as string;
  assert.equal((await g.get(`/api/v1/history/input_lot/${lot}`)).status, 200);
  assert.equal((await g.get(`/api/v1/history/unknown/${env.s.fieldIds.f3}`)).status, 400);
});

test('довідник культур: кожне число має джерело з посиланням і цитатою; агроном затверджує «як є»; оновлення не чіпає затверджене', async () => {
  const s = await login(env.base, 'student@rodiva.local');
  const r = (await s.get('/api/v1/reference/crops')).body;
  const sources = new Map(r.sources.map((x: any) => [x.id, x]));
  const keyOf: Record<string, string> = { base_temp_c: 'base_temp_c', emergence_days_min: 'emergence_days', veg_days_min: 'veg_days', gdd_required: 'gdd_required', spring_resume: 'spring_resume', emergence_check_days: 'emergence_check_days', scouting_interval_days: 'scouting_interval_days' };
  const seeded = ['winter_wheat', 'winter_barley', 'winter_rapeseed', 'spring_barley', 'maize', 'sunflower', 'soybean', 'peas'];
  assert.ok(seeded.every((id) => r.crops.some((c: any) => c.id === id) || id === 'peas'), 'усі стартові культури на місці');
  for (const c of r.crops.filter((x: any) => seeded.includes(x.id))) {
    for (const [col, key] of Object.entries(keyOf)) {
      if (c[col] === null || c[col] === undefined) continue;
      const p = c.param_sources?.[key];
      assert.ok(p, `${c.id}.${key}: немає джерела`);
      if (p.rule || p.revision_id) continue; // правило RODIVA або значення, змінене опублікованою пропозицією
      assert.ok(p.quote && p.quote.length > 10, `${c.id}.${key}: немає цитати`);
      const src = sources.get(p.source_id) as any;
      assert.ok(src, `${c.id}.${key}: джерело ${p.source_id} не повернуто`);
      assert.match(src.url, /^https:\/\//, `${c.id}.${key}: немає посилання`);
    }
  }
  // джерела без мінної мапи й без демо-сортів у списку параметрів
  assert.ok(!r.sources.some((x: any) => /dsns|mine/.test(x.id)));

  // затвердження без змін: агроном пропонує, викладач перевіряє, адміністратор публікує
  const g = await login(env.base, 'agronomist@rodiva.local');
  const t = await login(env.base, 'teacher@rodiva.local');
  const a = await login(env.base, 'admin@rodiva.local');
  const cur = (await g.get('/api/v1/reference-editor/crop/sunflower')).body.item;
  assert.equal(cur.status, 'draft');
  const rev = await g.post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: 'sunflower', data: await cropData(cur), note: 'Звірено з NDSU A1995 і НУБіП 2021 — затверджую як є' });
  assert.equal(rev.status, 200, rev.text);
  assert.equal((await t.post(`/api/v1/reference-editor/revisions/${rev.body.revision.id}/review`)).status, 200);
  assert.equal((await a.post(`/api/v1/reference-editor/revisions/${rev.body.revision.id}/publish`)).body.version, 2);
  const sun = (await g.get('/api/v1/reference-editor/crop/sunflower')).body;
  assert.equal(sun.item.status, 'published');
  assert.equal(sun.param_sources.veg_days.source_id, 'ndsu-a1995-sunflower', 'затвердження без змін зберігає джерела');

  // оновлення RODIVA: стартові значення попередньої версії (без джерел) замінюються, затверджене — ні
  await query("UPDATE crops SET veg_days_min = 110, param_sources = NULL WHERE id = 'soybean'");
  await query("UPDATE crops SET veg_days_min = 115 WHERE id = 'sunflower'");
  await ensureReferenceData(getPool());
  const soy = (await query("SELECT veg_days_min, param_sources FROM crops WHERE id = 'soybean'"))[0];
  assert.equal(soy.veg_days_min, 100);
  assert.equal(soy.param_sources.veg_days.source_id, 'fao-soybean');
  assert.equal((await query("SELECT veg_days_min FROM crops WHERE id = 'sunflower'"))[0].veg_days_min, 115);
});
