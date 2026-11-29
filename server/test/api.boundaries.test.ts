// Експорт меж полів (GeoJSON/KML) лише доступних полів; імпортоване поле позначається джерелом «імпорт».
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, setup, type TestEnv } from './helpers.js';
import { parseBoundaryFile } from '../../shared/src/geoimport.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  await env.close();
});

test('експорт: лише свої поля, GeoJSON і KML, фільтр за переліком; імпорт новим полем', async () => {
  const s2 = await login(env.base, 'student2@rodiva.local');
  const gj = await s2.get('/api/v1/boundaries/export?format=geojson');
  assert.equal(gj.status, 200);
  assert.match(gj.headers.get('content-type') ?? '', /application\/geo\+json/);
  assert.match(gj.headers.get('content-disposition') ?? '', /attachment; filename="rodiva-fields-\d{4}-\d{2}-\d{2}\.geojson"/);
  const own = gj.body.features.map((f: any) => f.id);
  assert.deepEqual(own, [env.s.fieldIds.f1]); // студент 2 бачить лише поле №1
  const a = await login(env.base, 'agronomist@rodiva.local');
  const kml = await a.get(`/api/v1/boundaries/export?format=kml&ids=${env.s.fieldIds.f3},${env.s.fieldIds.f7}`);
  assert.equal(kml.status, 200);
  const parsed = parseBoundaryFile(kml.text);
  assert.equal(parsed.shapes.length, 2);
  assert.ok(parsed.shapes.every((x) => x.problems.length === 0));
  assert.equal((await a.get('/api/v1/boundaries/export?format=shp')).status, 400);
  assert.equal((await a.get('/api/v1/boundaries/export?ids=abc')).status, 400);

  const shape = parsed.shapes[0];
  const shifted = { type: 'Polygon', coordinates: shape.polygon!.coordinates.map((r) => r.map(([x, y]) => [x + 0.05, y])) };
  const created = await a.post('/api/v1/fields', { name: 'Імпорт з KML', boundary: shifted, geometry_source: 'import' });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.field.geometry_source, 'import');
  assert.ok(Math.abs(created.body.field.area_ha - (shape.area_ha ?? 0)) < 0.5);
});
