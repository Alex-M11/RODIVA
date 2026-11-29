// Модульні тести супутникового модуля без БД: проєкція UTM, читання COG (DEFLATE/LZW, предиктор,
// геоприв’язка), NDVI поля з маскою SCL і зонами, зсув відбиття, аномалії, розбір сцени STAC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectAnomalies, detectBoaOffset, fieldNdviStats, lonLatToUtm, ndviColor, projectPolygon, qualityOf, sclClass, trend,
  utmZoneFromEpsg, windowFor, type RasterWindow, type SeriesPoint
} from '../../shared/src/satellite.js';
import type { Polygon } from '../../shared/src/geo.js';
import { bytesSource, GeoTiff, lzwDecode } from '../src/modules/satellite/cog.js';
import { parseItem } from '../src/modules/satellite/stac.js';
import { processScene, setSourceFactory } from '../src/modules/satellite/satellite.service.js';
import { lzwEncode, makeTiff } from './tiff-writer.js';

test('UTM: збіг з незалежною формулою (Снайдер) до міліметрів; зона з EPSG', () => {
  const cases: Array<[number, number, number, number, number]> = [
    [30.5234, 50.4501, 36, 324182.209, 5591607.608],
    [33.0, 49.0, 36, 500000.0, 5427455.782],
    [24.0, 48.9, 35, 280147.029, 5420678.523],
    [-73.5, 40.5, 18, 627103.087, 4484335.402]
  ];
  for (const [lon, lat, zone, e, n] of cases) {
    const [x, y] = lonLatToUtm(lon, lat, zone);
    assert.ok(Math.abs(x - e) < 0.01 && Math.abs(y - n) < 0.01, `${lon},${lat}: ${x},${y}`);
  }
  assert.deepEqual(utmZoneFromEpsg(32636), { zone: 36, south: false });
  assert.deepEqual(utmZoneFromEpsg(32719), { zone: 19, south: true });
  assert.equal(utmZoneFromEpsg(4326), null);
});

test('COG: тайли DEFLATE з предиктором 2, вікно через межі тайлів, геоприв’язка, EPSG, nodata', async () => {
  const value = (c: number, r: number) => (c * 7 + r * 13) % 4000 + 1000;
  for (const bigEndian of [false, true]) {
    const tif = makeTiff({ width: 300, height: 200, tile: 128, bits: 16, value, grid: { x0: 400000, y0: 5500000, dx: 10, dy: -10 }, epsg: 32636, predictor: 2, nodata: 0, bigEndian });
    const g = await GeoTiff.open(bytesSource(tif));
    assert.equal(g.info.width, 300);
    assert.equal(g.info.tileWidth, 128);
    assert.equal(g.info.epsg, 32636);
    assert.equal(g.info.nodata, 0);
    assert.deepEqual(g.info.grid, { x0: 400000, y0: 5500000, dx: 10, dy: -10 });
    const w = await g.readWindow(120, 120, 20, 15);
    for (let r = 0; r < 15; r++) for (let c = 0; c < 20; c++) assert.equal(w[r * 20 + c], value(120 + c, 120 + r));
    // вікно за межею растру — нулі (nodata)
    const edge = await g.readWindow(295, 195, 10, 10);
    assert.equal(edge[0], value(295, 195));
    assert.equal(edge[9], 0);
  }
});

test('COG: LZW і 8-бітні дані без стиснення', async () => {
  const data = Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) % 7);
  assert.deepEqual(lzwDecode(lzwEncode(data)), data);
  const value = (c: number, r: number) => (c + r) % 12;
  for (const compression of [5, 1] as const) {
    const tif = makeTiff({ width: 100, height: 70, tile: 64, bits: 8, value, grid: { x0: 0, y0: 0, dx: 20, dy: -20 }, epsg: 32635, compression });
    const g = await GeoTiff.open(bytesSource(tif));
    const w = await g.readWindow(60, 60, 10, 10);
    assert.equal(w[0], value(60, 60));
    assert.equal(w[9 * 10 + 3], value(63, 69));
  }
});

function rect(x0: number, y0: number, w: number, h: number): number[][][] {
  return [[[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h], [x0, y0]]];
}

function bandWindow(dx: number, w: number, h: number, f: (x: number, y: number) => number): RasterWindow {
  const data = new Uint16Array(w * h);
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) data[r * w + c] = f(c * dx + dx / 2, 1000 - (r * dx + dx / 2));
  return { grid: { x0: 0, y0: 1000, dx, dy: -dx }, col0: 0, row0: 0, width: w, height: h, data };
}

test('NDVI поля: пікселі в межах, маска хмар і води, зони 3 × 3, якість кадру', () => {
  // поле 300 × 300 м у точці (100..400, 500..800); NDVI 0,6, на північному заході 0,3; хмара на півдні
  const rings = rect(100, 500, 300, 300);
  const ndviAt = (x: number, y: number) => (x < 200 && y > 700 ? 0.3 : 0.6);
  const red = bandWindow(10, 50, 100, () => 0.05 * 10000 + 1000);
  const nir = bandWindow(10, 50, 100, (x, y) => Math.round(((0.05 * (1 + ndviAt(x, y))) / (1 - ndviAt(x, y))) * 10000) + 1000);
  const scl = bandWindow(20, 25, 50, (_x, y) => (y < 560 ? 9 : y < 580 ? 6 : 4));
  const s = fieldNdviStats(rings, red, nir, scl, { scale: 0.0001, offset: -0.1, nodata: 0 });
  assert.equal(s.pixels_total, 900);
  assert.equal(s.pixels_cloud, 180); // 60 м хмари з півдня (6 рядів по 30)
  assert.equal(s.pixels_water, 60);
  assert.equal(s.pixels_valid, 660);
  assert.equal(s.field_cloud_pct, 20);
  assert.equal(s.quality, 'partial');
  const nw = s.zones.find((z) => z.id === 'nw')!;
  const c = s.zones.find((z) => z.id === 'c')!;
  assert.ok(Math.abs((nw.mean ?? 0) - 0.3) < 0.005, String(nw.mean));
  assert.ok(Math.abs((c.mean ?? 0) - 0.6) < 0.005, String(c.mean));
  assert.ok(s.ndvi && s.ndvi.median > 0.59 && s.ndvi.p10 < 0.31);
  assert.equal(qualityOf(95), 'good');
  assert.equal(qualityOf(20), 'poor');
  assert.equal(sclClass(8), 'cloud');
  assert.equal(sclClass(3), 'shadow');
  assert.equal(sclClass(0), 'nodata');
  // без зсуву: якщо його не відняти, NDVI помітно нижчий — тому зсув визначається за пікселями
  const wrong = fieldNdviStats(rings, red, nir, null, { scale: 0.0001, offset: 0, nodata: 0 });
  assert.ok(wrong.ndvi!.mean < 0.35);
  assert.match(ndviColor(0.7), /^rgb\(/);
});

test('вікно растру для поля з запасом і зсув відбиття L2A за пікселями', () => {
  const win = windowFor({ x0: 1000, y0: 2000, dx: 10, dy: -10 }, [1100, 1500, 1300, 1800], 500, 500, 5);
  assert.deepEqual(win, { col0: 5, row0: 15, width: 30, height: 40 });
  assert.equal(windowFor({ x0: 0, y0: 0, dx: 10, dy: -10 }, [5000, -10, 5100, 0], 100, 100), null);
  const dark = Array.from({ length: 5000 }, (_, i) => (i % 10 === 0 ? 150 : 600 + (i % 400)));
  assert.deepEqual(detectBoaOffset(dark, '05.11'), { offsetDn: 0, mode: 'pixels' });
  const shifted = dark.map((v) => v + 1000);
  assert.deepEqual(detectBoaOffset(shifted, '05.11'), { offsetDn: 1000, mode: 'pixels' });
  assert.deepEqual(detectBoaOffset(shifted, '02.09'), { offsetDn: 0, mode: 'baseline' });
  assert.deepEqual(detectBoaOffset([0, 0, 1200], '05.11'), { offsetDn: 1000, mode: 'assumed' });
});

test('аномалії: падіння NDVI між придатними кадрами й слабка зона; хмарні кадри не враховуються', () => {
  const zones = (nw: number, rest: number) =>
    ['nw', 'n', 'ne', 'w', 'c', 'e', 'sw', 's', 'se'].map((id) => ({ id: id as any, label: id, mean: id === 'nw' ? nw : rest, count: 300 }));
  const p = (date: string, mean: number, quality: SeriesPoint['quality'] = 'good', z = zones(mean, mean)): SeriesPoint => ({ scene_id: date, date, quality, mean, median: mean, zones: z });
  const drop = detectAnomalies([p('2026-05-01', 0.72), p('2026-05-06', 0.4, 'poor'), p('2026-05-11', 0.5)]);
  assert.equal(drop.scene_id, '2026-05-11');
  assert.equal(drop.anomalies.length, 1);
  assert.equal(drop.anomalies[0].kind, 'drop');
  assert.match(drop.anomalies[0].text, /з 0,72 \(01\.05\) до 0,50 \(11\.05\).*потрібен огляд/);
  // голий ґрунт → посів: зростання, а падіння з низького рівня не рахується
  assert.equal(detectAnomalies([p('2026-09-01', 0.25), p('2026-09-11', 0.08)]).anomalies.length, 0);
  // надто давній попередній кадр
  assert.equal(detectAnomalies([p('2026-04-01', 0.8), p('2026-05-11', 0.5)]).anomalies.length, 0);
  const zone = detectAnomalies([p('2026-10-01', 0.55), { ...p('2026-10-07', 0.58, 'good', zones(0.38, 0.6)), median: 0.6 }]);
  assert.equal(zone.anomalies.length, 1);
  assert.equal(zone.anomalies[0].zone, 'nw');
  assert.match(zone.anomalies[0].text, /північн|nw/);
  // частково закритий кадр — зони не порівнюються
  assert.equal(detectAnomalies([{ ...p('2026-10-07', 0.58, 'partial', zones(0.38, 0.6)), median: 0.6 }]).anomalies.length, 0);
  assert.deepEqual(trend([p('2026-10-01', 0.5), p('2026-10-06', 0.56)]), { delta: 0.06, days: 5, text: '+0,06 за 5 дн.' });
});

const ITEM = {
  type: 'Feature',
  id: 'S2B_36UUA_20260601_0_L2A',
  collection: 'sentinel-2-l2a',
  bbox: [29.5, 49.5, 31.0, 50.5],
  properties: { datetime: '2026-06-01T09:12:00Z', platform: 'sentinel-2b', 'eo:cloud_cover': 12.345, 'proj:epsg': 32636, 's2:processing_baseline': '05.11' },
  assets: {
    red: { href: 'https://example.org/B04.tif', 'proj:transform': [10, 0, 300000, 0, -10, 5600040], 'proj:shape': [10980, 10980], 'raster:bands': [{ scale: 0.0001, offset: -0.1, nodata: 0 }] },
    nir: { href: 'https://example.org/B08.tif', 'raster:bands': [{ scale: 0.0001, offset: -0.1, nodata: 0 }] },
    scl: { href: 'https://example.org/SCL.tif' },
    thumbnail: { href: 'https://example.org/preview.jpg' },
    'red-jp2': { href: 's3://bucket/B04.jp2' }
  },
  links: [{ rel: 'self', href: 'https://example.org/items/S2B' }]
};

test('STAC: розбір сцени — канали, перетворення, EPSG, базова лінія; s3:// без підпису пропускається', () => {
  const it = parseItem(ITEM)!;
  assert.equal(it.epsg, 32636);
  assert.equal(it.cloud_pct, 12.35);
  assert.deepEqual(it.red.transform, [10, 0, 300000, 0, -10, 5600040]);
  assert.equal(it.red.scale, 0.0001);
  assert.equal(it.scl?.href, 'https://example.org/SCL.tif');
  assert.equal(it.thumbnail, 'https://example.org/preview.jpg');
  const noProj = parseItem({ ...ITEM, properties: { ...ITEM.properties, 'proj:epsg': undefined, 'mgrs:utm_zone': 35, 'mgrs:latitude_band': 'U' } })!;
  assert.equal(noProj.epsg, 32635);
  assert.equal(parseItem({ ...ITEM, assets: { red: { href: 's3://b/B04.tif' }, nir: ITEM.assets.nir } }), null);
});

test('обробка сцени: лише тайли навколо поля, зсув +1000 DN визначено за пікселями, NDVI поля', async () => {
  const lon0 = 30.1, lat0 = 49.8;
  const polygon: Polygon = { type: 'Polygon', coordinates: [[[lon0, lat0], [lon0 + 0.006, lat0], [lon0 + 0.006, lat0 + 0.004], [lon0, lat0 + 0.004], [lon0, lat0]]] };
  const rings = projectPolygon(polygon, 32636);
  const [minX, minY, maxX, maxY] = [Math.min(...rings[0].map((p) => p[0])), Math.min(...rings[0].map((p) => p[1])), Math.max(...rings[0].map((p) => p[0])), Math.max(...rings[0].map((p) => p[1]))];
  const x0 = Math.floor(minX / 20) * 20 - 5000;
  const y0 = Math.ceil(maxY / 20) * 20 + 5000;
  const W = Math.ceil((maxX - x0 + 5000) / 10);
  const H = Math.ceil((y0 - minY + 5000) / 10);
  const inField = (c: number, r: number) => {
    const x = x0 + (c + 0.5) * 10, y = y0 - (r + 0.5) * 10;
    return x > minX + 20 && x < maxX - 20 && y > minY + 20 && y < maxY - 20;
  };
  const files: Record<string, Buffer> = {
    red: makeTiff({ width: W, height: H, tile: 256, bits: 16, epsg: 32636, nodata: 0, predictor: 2, grid: { x0, y0, dx: 10, dy: -10 }, value: (c, r) => (inField(c, r) ? 500 : c % 5 ? 300 : 100) + 1000 }),
    nir: makeTiff({ width: W, height: H, tile: 256, bits: 16, epsg: 32636, nodata: 0, predictor: 2, grid: { x0, y0, dx: 10, dy: -10 }, value: (c, r) => (inField(c, r) ? 2000 : 2500) + 1000 }),
    scl: makeTiff({ width: Math.ceil(W / 2), height: Math.ceil(H / 2), tile: 256, bits: 8, epsg: 32636, nodata: 0, grid: { x0, y0, dx: 20, dy: -20 }, value: () => 4 })
  };
  const reads: string[] = [];
  setSourceFactory((url, stats) => {
    const key = url.split('/').pop()!;
    const src = bytesSource(files[key]);
    return { url, read: async (o, l) => { reads.push(key); stats.bytes += l; stats.requests++; return src.read(o, l); } };
  });
  try {
    const item = parseItem({ ...ITEM, assets: { red: { href: 'https://x/red' }, nir: { href: 'https://x/nir' }, scl: { href: 'https://x/scl' } } })!;
    const p = await processScene(polygon, item);
    assert.equal(p.meta.boa_offset_dn, 1000);
    assert.equal(p.meta.epsg, 32636);
    assert.equal(p.stats.quality, 'good');
    // NDVI усередині: (0,2 − 0,05) / (0,2 + 0,05) = 0,6
    assert.ok(Math.abs(p.stats.ndvi!.median - 0.6) < 0.001, JSON.stringify(p.stats.ndvi));
    assert.ok(p.stats.pixels_total > 1500 && p.stats.pixels_total < 2500, String(p.stats.pixels_total));
    // растр ~1 000 × 1 000 пікселів (25 тайлів на канал), а прочитано заголовок і кілька тайлів навколо поля
    const redReads = reads.filter((k) => k === 'red').length;
    assert.ok(redReads < 25, String(redReads));
  } finally {
    setSourceFactory(null);
  }
});
