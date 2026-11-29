// Визначник і ШІ-підказки: ранжування за ознаками, зіставлення наукових назв, top-3 з порогом, метрики якості.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiQuality, illustrationSvg, isRecognized, matchGuideEntry, rankGuide, sciKey, toHypotheses, type GuideKind } from '../src/guide.js';

const E = (id: string, kind: GuideKind, name: string, latin: string, traits: string[], aliases: string[] = [], crops: string[] = []) =>
  ({ id, kind, name, latin, traits, aliases, crops, status: 'demo' as const });
const entries = [
  E('cirsium', 'weed', 'Осот рожевий', 'Cirsium arvense (L.) Scop.', ['broadleaf', 'spiny_leaves', 'pink_flowers']),
  E('chenopodium', 'weed', 'Лобода біла', 'Chenopodium album L.', ['broadleaf', 'mealy_coating'], ['Лобода'], ['maize']),
  E('setaria', 'weed', 'Мишій', 'Setaria spp.', ['grass', 'bristly_panicle'], ['Setaria viridis']),
  E('blumeria', 'disease', 'Борошниста роса', 'Blumeria graminis (DC.) Speer', ['white_coating', 'on_leaf'], ['Erysiphe graminis'])
];

test('визначник: частка збігу ознак, фільтри типу й культури, пошук за синонімом', () => {
  const r = rankGuide(entries, { traits: ['broadleaf', 'spiny_leaves'] });
  assert.deepEqual(r.map((e) => [e.id, e.score]), [['cirsium', 1], ['chenopodium', 0.5]]);
  assert.deepEqual(r[1].matched, ['broadleaf']);
  assert.deepEqual(rankGuide(entries, { kind: 'disease' }).map((e) => e.id), ['blumeria']);
  assert.deepEqual(rankGuide(entries, { crop: 'maize', kind: 'weed' }).map((e) => e.id), ['chenopodium', 'setaria', 'cirsium'], 'без ознак — за назвою; записи без культур підходять будь-якій')
  assert.ok(rankGuide(entries, { crop: 'maize' }).every((e) => !e.crops.length || e.crops.includes('maize')), 'записи без культур — для будь-якої');
  assert.deepEqual(rankGuide(entries, { q: 'erysiphe' }).map((e) => e.id), ['blumeria']);
  assert.equal(rankGuide([{ ...entries[0], status: 'retired' as any }], {}).length, 0);
});

test('наукові назви: без авторів і дужок; вид або рід для записів «spp.»', () => {
  assert.deepEqual(sciKey('Cirsium arvense (L.) Scop.'), { genus: 'cirsium', species: 'arvense' });
  assert.deepEqual(sciKey('Setaria spp.'), { genus: 'setaria', species: null });
  assert.equal(matchGuideEntry('Cirsium arvense', entries)?.id, 'cirsium');
  assert.equal(matchGuideEntry('Setaria pumila', entries)?.id, 'setaria', 'рід для запису «spp.»');
  assert.equal(matchGuideEntry('Erysiphe graminis', entries)?.id, 'blumeria', 'синонім');
  assert.equal(matchGuideEntry('лобода', entries)?.id, 'chenopodium', 'українська назва');
  assert.equal(matchGuideEntry('Cirsium vulgare', entries), null, 'інший вид того ж роду — не збіг');
});

test('гіпотези: дублікати одного запису об’єднуються, мізерні відкидаються, максимум 3, поріг', () => {
  const h = toHypotheses([
    { name: 'Blumeria graminis', score: 0.5 }, { name: 'Erysiphe graminis', score: 0.2 }, { name: 'Cirsium arvense', score: 0.15 },
    { name: 'Невідомий гриб', latin: 'Fungus ignotus', score: 0.1 }, { name: 'Setaria viridis', score: 0.04 }, { name: 'Шум', score: 0.01 }
  ], entries);
  assert.deepEqual(h.map((x) => [x.guide_id, x.confidence]), [['blumeria', 0.7], ['cirsium', 0.15], [null, 0.1]]);
  assert.deepEqual(h.map((x) => x.rank), [1, 2, 3]);
  assert.equal(isRecognized(h, 0.6), true);
  assert.equal(isRecognized(h, 0.75), false);
  assert.equal(isRecognized([], 0.6), false);
  assert.deepEqual(toHypotheses([{ name: 'x', score: 0.9, refs: ['http://insecure/a.jpg', 'https://ok/b.jpg'] }], entries)[0].refs, ['https://ok/b.jpg'], 'лише https-посилання');
});

test('якість ШІ: частка підтверджених, top-1 і top-3 за висновком агронома', () => {
  const q = aiQuality([
    { status: 'confirmed', verified_class: 'a', top: [{ guide_id: 'a' }, { guide_id: 'b' }] },
    { status: 'corrected', verified_class: 'b', top: [{ guide_id: 'a' }, { guide_id: 'b' }] },
    { status: 'corrected', verified_class: 'c', top: [{ guide_id: 'a' }] },
    { status: 'rejected', verified_class: null, top: [{ guide_id: 'a' }] },
    { status: 'needs_review', verified_class: null, top: [] }
  ]);
  assert.deepEqual(q, { verified: 4, confirmed_share: 25, top1: 33.3, top3: 66.7 });
  assert.deepEqual(aiQuality([]), { verified: 0, confirmed_share: null, top1: null, top3: null });
});

test('схематичні малюнки: коректний SVG без скриптів, кольори лише як #rrggbb', () => {
  const svg = illustrationSvg({ type: 'beetle_striped', main: '#e9d48a', accent: '#1d1d1d' }, 'Колорадський <жук>');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.doesNotMatch(svg, /<script|on\w+=/i);
  assert.match(svg, /aria-label="Колорадський жук"/);
  const evil = illustrationSvg({ type: 'leaf_spots', main: '"/><script>alert(1)</script>', accent: '#000000' } as any);
  assert.doesNotMatch(evil, /script/);
});
