// Пошук сцен Sentinel-2 L2A у каталозі STAC (Earth Search за замовчуванням): метадані знімка — дата,
// супутник, хмарність, система координат, базова лінія обробки, посилання на канали COG (ТЗ §11.3).
import type { Polygon } from '../../../../shared/src/geo.js';
import { bbox } from '../../../../shared/src/geo.js';
import { utmEpsg } from '../../../../shared/src/satellite.js';

export class StacError extends Error {}

export interface AssetRef {
  href: string;
  /** proj:transform [dx, 0, x0, 0, dy, y0] */
  transform: number[] | null;
  shape: number[] | null;
  scale: number;
  offset: number;
  nodata: number | null;
}

export interface SceneItem {
  id: string;
  collection: string;
  datetime: string;
  platform: string | null;
  cloud_pct: number | null;
  epsg: number | null;
  processing_baseline: string | null;
  bbox: number[] | null;
  self_url: string | null;
  thumbnail: string | null;
  red: AssetRef;
  nir: AssetRef;
  scl: AssetRef | null;
}

const RED = ['red', 'B04', 'b04', 'B04_10m'];
const NIR = ['nir', 'B08', 'b08', 'B08_10m'];
const SCL = ['scl', 'SCL', 'SCL_20m'];

function asset(assets: Record<string, any>, keys: string[], item: any): AssetRef | null {
  for (const k of keys) {
    const a = assets?.[k];
    if (!a?.href || typeof a.href !== 'string') continue;
    if (!/^https?:\/\//.test(a.href)) continue; // s3:// без підпису недоступні
    const band = Array.isArray(a['raster:bands']) ? a['raster:bands'][0] ?? {} : {};
    const transform = Array.isArray(a['proj:transform']) ? a['proj:transform'] : Array.isArray(item.properties?.['proj:transform']) ? item.properties['proj:transform'] : null;
    const shape = Array.isArray(a['proj:shape']) ? a['proj:shape'] : null;
    return {
      href: a.href,
      transform: transform && transform.length >= 6 ? transform.map(Number) : null,
      shape: shape && shape.length >= 2 ? shape.map(Number) : null,
      scale: typeof band.scale === 'number' ? band.scale : 0.0001,
      offset: typeof band.offset === 'number' ? band.offset : 0,
      nodata: typeof band.nodata === 'number' ? band.nodata : 0
    };
  }
  return null;
}

function epsgOf(item: any): number | null {
  const p = item.properties ?? {};
  if (Number.isInteger(p['proj:epsg'])) return p['proj:epsg'];
  const code = typeof p['proj:code'] === 'string' ? /^EPSG:(\d+)$/.exec(p['proj:code']) : null;
  if (code) return Number(code[1]);
  const zone = Number(p['mgrs:utm_zone']);
  const band = typeof p['mgrs:latitude_band'] === 'string' ? p['mgrs:latitude_band'] : null;
  if (zone >= 1 && zone <= 60 && band) return (band >= 'N' ? 32600 : 32700) + zone;
  if (Array.isArray(item.bbox) && item.bbox.length >= 4) return utmEpsg((item.bbox[0] + item.bbox[2]) / 2, (item.bbox[1] + item.bbox[3]) / 2);
  return null;
}

export function parseItem(item: any): SceneItem | null {
  if (!item?.id || !item.properties?.datetime) return null;
  const red = asset(item.assets, RED, item);
  const nir = asset(item.assets, NIR, item);
  if (!red || !nir) return null;
  const p = item.properties;
  const self = Array.isArray(item.links) ? item.links.find((l: any) => l.rel === 'self')?.href ?? null : null;
  const thumb = item.assets?.thumbnail?.href ?? item.assets?.preview?.href ?? null;
  return {
    id: String(item.id),
    collection: String(item.collection ?? 'sentinel-2-l2a'),
    datetime: String(p.datetime),
    platform: typeof p.platform === 'string' ? p.platform : null,
    cloud_pct: typeof p['eo:cloud_cover'] === 'number' ? Math.round(p['eo:cloud_cover'] * 100) / 100 : null,
    epsg: epsgOf(item),
    processing_baseline: typeof p['s2:processing_baseline'] === 'string' ? p['s2:processing_baseline'] : null,
    bbox: Array.isArray(item.bbox) ? item.bbox.map(Number) : null,
    self_url: typeof self === 'string' ? self : null,
    thumbnail: typeof thumb === 'string' && /^https:\/\//.test(thumb) ? thumb : null,
    red,
    nir,
    scl: asset(item.assets, SCL, item)
  };
}

export interface SearchOptions {
  stacUrl: string;
  polygon: Polygon;
  from: string; // YYYY-MM-DD
  to: string;
  maxCloud: number;
  limit?: number;
  timeoutMs?: number;
}

async function postSearch(o: SearchOptions): Promise<any> {
  const r = await fetch(`${o.stacUrl.replace(/\/$/, '')}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/geo+json, application/json' },
    body: JSON.stringify({
      collections: ['sentinel-2-l2a'],
      intersects: { type: 'Polygon', coordinates: o.polygon.coordinates },
      datetime: `${o.from}T00:00:00Z/${o.to}T23:59:59Z`,
      limit: o.limit ?? 50,
      query: { 'eo:cloud_cover': { lte: o.maxCloud } },
      sortby: [{ field: 'properties.datetime', direction: 'desc' }]
    }),
    signal: AbortSignal.timeout(o.timeoutMs ?? 20_000)
  });
  if (r.status === 400 || r.status === 405 || r.status === 501) return null; // каталог без розширень — простіший запит нижче
  if (!r.ok) throw new StacError(`Каталог знімків відповів HTTP ${r.status}`);
  return r.json();
}

async function getSearch(o: SearchOptions): Promise<any> {
  const [w, s, e, n] = bbox(o.polygon);
  const qs = new URLSearchParams({
    collections: 'sentinel-2-l2a',
    bbox: [w, s, e, n].map((x) => x.toFixed(6)).join(','),
    datetime: `${o.from}T00:00:00Z/${o.to}T23:59:59Z`,
    limit: String(o.limit ?? 50)
  });
  const r = await fetch(`${o.stacUrl.replace(/\/$/, '')}/search?${qs}`, { headers: { Accept: 'application/geo+json, application/json' }, signal: AbortSignal.timeout(o.timeoutMs ?? 20_000) });
  if (!r.ok) throw new StacError(`Каталог знімків відповів HTTP ${r.status}`);
  return r.json();
}

/** Сцени, що перетинають поле, від найновішої; одна сцена на дату — та, що повністю покриває поле й менш хмарна. */
export async function searchScenes(o: SearchOptions): Promise<SceneItem[]> {
  let body: any;
  try {
    body = (await postSearch(o)) ?? (await getSearch(o));
  } catch (e) {
    if (e instanceof StacError) throw e;
    throw new StacError(`Каталог знімків недоступний (${(e as Error).message})`);
  }
  const items = (Array.isArray(body?.features) ? body.features : []).map(parseItem).filter((x: SceneItem | null): x is SceneItem => Boolean(x));
  const [w, s, e, n] = bbox(o.polygon);
  const covers = (it: SceneItem) => !it.bbox || (it.bbox[0] <= w && it.bbox[1] <= s && it.bbox[2] >= e && it.bbox[3] >= n);
  const byDate = new Map<string, SceneItem>();
  for (const it of items) {
    if (it.cloud_pct !== null && it.cloud_pct > o.maxCloud) continue;
    const day = it.datetime.slice(0, 10);
    const cur = byDate.get(day);
    const better = !cur || (covers(it) && !covers(cur)) || (covers(it) === covers(cur) && (it.cloud_pct ?? 100) < (cur.cloud_pct ?? 100));
    if (better) byDate.set(day, it);
  }
  return [...byDate.values()].sort((a, b) => (a.datetime < b.datetime ? 1 : -1));
}
