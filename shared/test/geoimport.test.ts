// Імпорт і експорт меж полів: GeoJSON (Feature/Collection/MultiPolygon), KML (простори імен, CDATA,
// внутрішні межі), перевірка полігонів, системи координат, зворотне перетворення.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBoundaryFile, parseGeoJson, parseKml, toGeoJson, toKml } from '../src/geoimport.js';

const sq = (x: number, y: number, d = 0.004) => [[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]];

test('GeoJSON: полігони, мультиполігон, назви з властивостей, висота відкидається, точки пропускаються', () => {
  const fc = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'Поле біля ставу' }, geometry: { type: 'Polygon', coordinates: [sq(30.1, 49.8).map(([x, y]) => [x, y, 152.3])] } },
      { type: 'Feature', properties: { Назва: 'Ділянки' }, geometry: { type: 'MultiPolygon', coordinates: [[sq(30.2, 49.8)], [sq(30.3, 49.8)]] } },
      { type: 'Feature', properties: { name: 'Колодязь' }, geometry: { type: 'Point', coordinates: [30.1, 49.8] } },
      { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[30, 49], [30.01, 49.01], [30.01, 49], [30, 49.01], [30, 49]]] } }
    ]
  };
  const r = parseGeoJson(JSON.stringify(fc));
  assert.equal(r.errors.length, 0);
  assert.equal(r.shapes.length, 4);
  assert.equal(r.shapes[0].name, 'Поле біля ставу');
  assert.equal(r.shapes[0].had_z, true);
  assert.equal(r.shapes[0].polygon!.coordinates[0][0].length, 2);
  assert.ok(r.shapes[0].area_ha! > 10 && r.shapes[0].area_ha! < 15, String(r.shapes[0].area_ha));
  assert.deepEqual(r.shapes.slice(1, 3).map((s) => s.name), ['Ділянки (частина 1)', 'Ділянки (частина 2)']);
  assert.match(r.shapes[3].problems.join(), /перетинає сама себе/);
  assert.ok(r.warnings.some((w) => /Колодязь.*Point/.test(w)));
});

test('GeoJSON: інша система координат — зрозуміла помилка; метри замість градусів — підказка', () => {
  const crs = parseGeoJson(JSON.stringify({ type: 'FeatureCollection', crs: { type: 'name', properties: { name: 'urn:ogc:def:crs:EPSG::3857' } }, features: [] }));
  assert.match(crs.errors[0], /3857.*WGS 84/);
  const meters = parseGeoJson(JSON.stringify({ type: 'Polygon', coordinates: [sq(3350000, 6400000, 500)] }));
  assert.ok(meters.warnings.some((w) => /метрах/.test(w)));
  assert.match(parseBoundaryFile('просто текст').errors[0], /GeoJSON.*KML/);
  assert.match(parseGeoJson('{bad').errors[0], /JSON/);
});

test('KML: простори імен, CDATA, сутності, внутрішні межі; експорт і зворотний розбір', () => {
  const kml = `<?xml version="1.0"?><kml:kml xmlns:kml="http://www.opengis.net/kml/2.2"><kml:Document>
    <kml:Placemark><kml:name><![CDATA[Поле «Південне» & ко]]></kml:name>
      <kml:Polygon><kml:outerBoundaryIs><kml:LinearRing><kml:coordinates>
        30.1,49.8,0 30.11,49.8,0 30.11,49.81,0 30.1,49.81,0 30.1,49.8,0
      </kml:coordinates></kml:LinearRing></kml:outerBoundaryIs>
      <kml:innerBoundaryIs><kml:LinearRing><kml:coordinates>30.104,49.804 30.106,49.804 30.106,49.806 30.104,49.806 30.104,49.804</kml:coordinates></kml:LinearRing></kml:innerBoundaryIs>
      </kml:Polygon></kml:Placemark>
    <kml:Placemark><kml:name>Точка &amp; дорога</kml:name><kml:Point><kml:coordinates>30,49</kml:coordinates></kml:Point></kml:Placemark>
  </kml:Document></kml:kml>`;
  const r = parseKml(kml);
  assert.equal(r.shapes.length, 1);
  assert.equal(r.shapes[0].name, 'Поле «Південне» & ко');
  assert.equal(r.shapes[0].polygon!.coordinates.length, 2);
  assert.equal(r.shapes[0].problems.length, 0);
  assert.ok(r.warnings.some((w) => /Точка & дорога/.test(w)));

  const fields = [{ id: 'a', name: 'Поле <№1>', area_ha: 12.5, boundary: r.shapes[0].polygon!, crop: 'Пшениця', farm: 'Коледж' }];
  const back = parseKml(toKml(fields));
  assert.equal(back.shapes[0].name, 'Поле <№1>');
  assert.deepEqual(back.shapes[0].polygon, r.shapes[0].polygon);
  const gj = parseBoundaryFile(toGeoJson(fields));
  assert.equal(gj.format, 'geojson');
  assert.deepEqual(gj.shapes[0].polygon, r.shapes[0].polygon);
});
