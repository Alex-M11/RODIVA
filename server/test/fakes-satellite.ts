// Фейковий каталог STAC і сховище COG для тестів супутникового модуля: синтетичні сцени Sentinel-2
// навколо поля (червоний/NIR 10 м зі зсувом +1000 DN, SCL 20 м), читання частинами (HTTP Range).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Polygon } from '../../shared/src/geo.js';
import { projectPolygon, ringsBbox, inRings, utmEpsg } from '../../shared/src/satellite.js';
import { makeTiff } from './tiff-writer.js';

export interface FakeSceneSpec {
  id: string;
  date: string; // YYYY-MM-DD
  cloud: number; // хмарність сцени (метадані)
  /** NDVI усередині поля */
  ndvi: number;
  /** NDVI у північно-західній третині поля (для перевірки зон) */
  ndviNw?: number;
  /** частка поля під хмарою (SCL 9), смуга з півдня */
  cloudShare?: number;
  baseline?: string;
  /** true — значення без зсуву +1000 DN (старі базові лінії або гармонізовані дані) */
  noOffset?: boolean;
}

export interface FakeSatellite {
  server: Server;
  url: string;
  requests: string[];
  bytesServed: number;
  scenes: FakeSceneSpec[];
  close(): Promise<void>;
}

const RED_REFL = 0.05;

export async function startFakeSatellite(polygon: Polygon, scenes: FakeSceneSpec[]): Promise<FakeSatellite> {
  const epsg = utmEpsg(polygon.coordinates[0][0][0], polygon.coordinates[0][0][1]);
  const rings = projectPolygon(polygon, epsg);
  const [minX, minY, maxX, maxY] = ringsBbox(rings);
  const x0 = Math.floor(minX / 20) * 20 - 2000;
  const y0 = Math.ceil(maxY / 20) * 20 + 2000;
  const width = Math.ceil((maxX - x0 + 2000) / 10);
  const height = Math.ceil((y0 - minY + 2000) / 10);
  const files = new Map<string, Buffer>();
  const spanX = maxX - minX;
  const spanY = maxY - minY;

  const build = (s: FakeSceneSpec) => {
    const off = s.noOffset ? 0 : 1000;
    const center = (col: number, row: number, d: number): [number, number] => [x0 + (col + 0.5) * d, y0 - (row + 0.5) * d];
    const ndviAt = (x: number, y: number): number | null => {
      if (!inRings(x, y, rings)) return null;
      if (s.ndviNw !== undefined && x < minX + spanX / 3 && y > maxY - spanY / 3) return s.ndviNw;
      return s.ndvi;
    };
    const red = makeTiff({
      width, height, tile: 256, bits: 16, epsg, nodata: 0, predictor: 2,
      grid: { x0, y0, dx: 10, dy: -10 },
      value: (c, r) => {
        const [x, y] = center(c, r, 10);
        const v = ndviAt(x, y);
        // поза полем — темна рослинність і вода (для визначення зсуву за пікселями)
        return Math.round((v === null ? (c % 7 === 0 ? 0.01 : 0.03) : RED_REFL) * 10000) + off;
      }
    });
    const nir = makeTiff({
      width, height, tile: 256, bits: 16, epsg, nodata: 0, predictor: 2,
      grid: { x0, y0, dx: 10, dy: -10 },
      value: (c, r) => {
        const [x, y] = center(c, r, 10);
        const v = ndviAt(x, y);
        const n = v === null ? 0.25 : (RED_REFL * (1 + v)) / (1 - v);
        return Math.round(n * 10000) + off;
      }
    });
    const scl = makeTiff({
      width: Math.ceil(width / 2), height: Math.ceil(height / 2), tile: 256, bits: 8, epsg, nodata: 0, compression: 8,
      grid: { x0, y0, dx: 20, dy: -20 },
      value: (c, r) => {
        const [, y] = center(c, r, 20);
        if (s.cloudShare && y < minY + spanY * s.cloudShare) return 9;
        return 4;
      }
    });
    files.set(`/cog/${s.id}/B04.tif`, red);
    files.set(`/cog/${s.id}/B08.tif`, nir);
    files.set(`/cog/${s.id}/SCL.tif`, scl);
  };
  for (const s of scenes) build(s);

  const state: FakeSatellite = {
    server: null as unknown as Server,
    url: '',
    requests: [],
    bytesServed: 0,
    scenes,
    close: () => new Promise((r) => state.server.close(() => r()))
  };

  const item = (s: FakeSceneSpec) => {
    const asset = (band: string, scale: number, res: number, w: number, h: number, extra: Record<string, unknown> = {}) => ({
      href: `${state.url}/cog/${s.id}/${band}.tif`,
      type: 'image/tiff; application=geotiff; profile=cloud-optimized',
      'proj:shape': [h, w],
      'proj:transform': [res, 0, x0, 0, -res, y0, 0, 0, 1],
      'raster:bands': [{ data_type: band === 'SCL' ? 'uint8' : 'uint16', nodata: 0, ...(band === 'SCL' ? {} : { scale, offset: -0.1 }) }],
      roles: ['data'],
      ...extra
    });
    const [w0, s0] = [polygon.coordinates[0][0][0] - 0.3, polygon.coordinates[0][0][1] - 0.3];
    return {
      type: 'Feature',
      stac_version: '1.0.0',
      id: s.id,
      collection: 'sentinel-2-l2a',
      bbox: [w0, s0, w0 + 0.8, s0 + 0.8],
      geometry: { type: 'Polygon', coordinates: [[[w0, s0], [w0 + 0.8, s0], [w0 + 0.8, s0 + 0.8], [w0, s0 + 0.8], [w0, s0]]] },
      properties: {
        datetime: `${s.date}T09:15:30.123Z`,
        platform: 'sentinel-2b',
        'eo:cloud_cover': s.cloud,
        'proj:epsg': epsg,
        's2:processing_baseline': s.baseline ?? '05.11',
        'earthsearch:boa_offset_applied': true
      },
      assets: {
        red: asset('B04', 0.0001, 10, width, height),
        nir: asset('B08', 0.0001, 10, width, height),
        scl: asset('SCL', 1, 20, Math.ceil(width / 2), Math.ceil(height / 2)),
        thumbnail: { href: `https://example.org/thumb/${s.id}.jpg`, type: 'image/jpeg', roles: ['thumbnail'] }
      },
      links: [{ rel: 'self', href: `${state.url}/stac/collections/sentinel-2-l2a/items/${s.id}` }]
    };
  };

  state.server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    // CORS — щоб автономну версію (браузер, file://) можна було перевіряти з цим самим сервером
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    state.requests.push(`${req.method} ${url.pathname}${req.headers.range ? ` ${req.headers.range}` : ''}`);
    if (url.pathname === '/stac/search' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const q = JSON.parse(body || '{}');
        const max = q.query?.['eo:cloud_cover']?.lte ?? 100;
        const [from, to] = String(q.datetime ?? '/').split('/');
        const features = state.scenes
          .filter((s) => s.cloud <= max && (!from || `${s.date}T09:15:30Z` >= from) && (!to || `${s.date}T09:15:30Z` <= to))
          .sort((a, b) => (a.date < b.date ? 1 : -1))
          .map(item);
        res.writeHead(200, { 'Content-Type': 'application/geo+json' });
        res.end(JSON.stringify({ type: 'FeatureCollection', features }));
      });
      return;
    }
    const file = files.get(url.pathname);
    if (!file) {
      res.writeHead(404);
      res.end();
      return;
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
    if (!m) {
      res.writeHead(200, { 'Content-Length': file.length });
      res.end(file);
      state.bytesServed += file.length;
      return;
    }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), file.length - 1);
    const part = file.subarray(start, end + 1);
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${file.length}`, 'Content-Length': part.length });
    res.end(part);
    state.bytesServed += part.length;
  });
  await new Promise<void>((r) => state.server.listen(0, '127.0.0.1', () => r()));
  state.url = `http://127.0.0.1:${(state.server.address() as AddressInfo).port}`;
  return state;
}
