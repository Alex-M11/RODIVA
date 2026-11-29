// Супутниковий моніторинг (ТЗ §5.12, §11.3): метадані сцен Sentinel-2, NDVI поля з маскою хмар SCL,
// зони поля, часовий ряд і правила «аномалія → потрібен огляд». Кожен показник має походження, дату,
// метод і обмеження; аномалія означає «огляньте», а не «хворобу підтверджено».
import type { Polygon } from './geo.js';

export const SATELLITE_SOURCE = {
  id: 'earth-search',
  title: 'Copernicus Sentinel-2 L2A (каталог Earth Search, Element 84)',
  url: 'https://earth-search.aws.element84.com/v1',
  license: 'Дані Copernicus Sentinel (ЄКА) — вільне використання з зазначенням джерела',
  license_url: 'https://sentinel.esa.int/documents/247904/690755/Sentinel_Data_Legal_Notice'
} as const;

export const DEMO_SATELLITE_SOURCE = {
  id: 'demo',
  title: 'Навчальний синтетичний ряд RODIVA (не справжні знімки)',
  url: null,
  license: 'Демонстраційні дані для навчання',
  license_url: null
} as const;

export const NDVI_METHOD = {
  id: 'ndvi-s2l2a-scl-v1',
  index: 'NDVI',
  formula: 'NDVI = (NIR − Red) / (NIR + Red)',
  bands: 'B08 (ближній інфрачервоний, 10 м) і B04 (червоний, 10 м), відбиття поверхні L2A',
  mask: 'Хмари, тіні хмар і рельєфу, сніг, вода та пікселі без даних виключено за класифікацією сцени SCL (20 м).',
  aggregation: 'Статистика пікселів 10 м, центр яких лежить усередині межі поля; зони — 3 × 3 частини поля.',
  limitations: [
    'Знімок 10 м усереднює рослини, міжряддя й ґрунт; дрібні осередки (менше ~30 × 30 м) не видно.',
    'Залишки хмар і серпанок, не розпізнані маскою, занижують NDVI.',
    'NDVI залежить від фази розвитку, сорту, густоти й вологості — порівнюйте поле з ним самим у динаміці.',
    'Після ~0,8 індекс «насичується» й погано розрізняє густі посіви.',
    'Низький NDVI — не діагноз: причиною можуть бути збирання, обробіток ґрунту, полягання, посуха, шкідники чи хвороби.'
  ]
} as const;

export const SATELLITE_DISCLAIMER =
  'Супутниковий індекс підказує, де варто подивитися, але не ставить діагноз і не гарантує врожайність. Рішення — після огляду поля агрономом.';

// ── Класифікація сцени Sentinel-2 L2A (SCL) ──────────────────────────────────
export type SclClass = 'clear' | 'cloud' | 'shadow' | 'snow' | 'water' | 'nodata';

/** 0 немає даних, 1 насичені/дефектні, 2 темні/тінь рельєфу, 3 тінь хмари, 4 рослинність, 5 без рослин,
 *  6 вода, 7 некласифіковані, 8–9 хмари, 10 тонкі перисті, 11 сніг/лід. */
export function sclClass(v: number): SclClass {
  switch (v) {
    case 4:
    case 5:
    case 7:
      return 'clear';
    case 8:
    case 9:
    case 10:
      return 'cloud';
    case 2:
    case 3:
      return 'shadow';
    case 11:
      return 'snow';
    case 6:
      return 'water';
    default:
      return 'nodata';
  }
}

// ── Проєкція WGS 84 → UTM (EPSG:326xx / 327xx) ───────────────────────────────
export function utmZoneFromEpsg(epsg: number): { zone: number; south: boolean } | null {
  if (epsg >= 32601 && epsg <= 32660) return { zone: epsg - 32600, south: false };
  if (epsg >= 32701 && epsg <= 32760) return { zone: epsg - 32700, south: true };
  return null;
}

export function utmEpsg(lon: number, lat: number): number {
  const zone = Math.min(60, Math.max(1, Math.floor((lon + 180) / 6) + 1));
  return (lat < 0 ? 32700 : 32600) + zone;
}

const WGS_A = 6378137;
const WGS_F = 1 / 298.257223563;
const K0 = 0.9996;

/** Поперечна проєкція Меркатора (ряди Крюгера, точність ≪ 1 м у межах зони й поруч). Повертає [E, N], м. */
export function lonLatToUtm(lon: number, lat: number, zone: number, south = false): [number, number] {
  const n = WGS_F / (2 - WGS_F);
  const A = (WGS_A / (1 + n)) * (1 + (n * n) / 4 + (n ** 4) / 64);
  const alpha = [
    0,
    n / 2 - (2 * n * n) / 3 + (5 * n ** 3) / 16,
    (13 * n * n) / 48 - (3 * n ** 3) / 5,
    (61 * n ** 3) / 240
  ];
  const lon0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const phi = lat * (Math.PI / 180);
  const dl = lon * (Math.PI / 180) - lon0;
  const e = Math.sqrt(WGS_F * (2 - WGS_F));
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)));
  const xiP = Math.atan2(t, Math.cos(dl));
  const etaP = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let xi = xiP;
  let eta = etaP;
  for (let j = 1; j <= 3; j++) {
    xi += alpha[j] * Math.sin(2 * j * xiP) * Math.cosh(2 * j * etaP);
    eta += alpha[j] * Math.cos(2 * j * xiP) * Math.sinh(2 * j * etaP);
  }
  const E = 500000 + K0 * A * eta;
  const N = (south ? 10000000 : 0) + K0 * A * xi;
  return [E, N];
}

/** Полігон поля (GeoJSON, WGS 84) у координатах UTM сцени. */
export function projectPolygon(p: Polygon, epsg: number): number[][][] {
  const z = utmZoneFromEpsg(epsg);
  if (!z) throw new Error(`Непідтримувана система координат сцени EPSG:${epsg}`);
  return p.coordinates.map((ring) => ring.map(([lon, lat]) => lonLatToUtm(lon, lat, z.zone, z.south)));
}

export function ringsBbox(rings: number[][][]): [number, number, number, number] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of rings[0]) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function inRing(x: number, y: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function inRings(x: number, y: number, rings: number[][][]): boolean {
  if (!inRing(x, y, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) if (inRing(x, y, rings[i])) return false;
  return true;
}

// ── Растрові вікна й статистика поля ────────────────────────────────────────
/** Прив’язка растру як у STAC proj:transform: x = x0 + col·dx, y = y0 + row·dy (dy < 0). */
export interface GeoGrid {
  x0: number;
  y0: number;
  dx: number;
  dy: number;
}

/** Прочитане вікно растру: пікселі [row0, row0+height) × [col0, col0+width) повного растру. */
export interface RasterWindow {
  grid: GeoGrid;
  col0: number;
  row0: number;
  width: number;
  height: number;
  data: ArrayLike<number>;
}

/** Вікно (у пікселях повного растру), що покриває прямокутник у координатах проєкції, з запасом. */
export function windowFor(grid: GeoGrid, bboxXY: [number, number, number, number], rasterW: number, rasterH: number, marginPx = 0): { col0: number; row0: number; width: number; height: number } | null {
  const [minX, minY, maxX, maxY] = bboxXY;
  const c1 = Math.floor((minX - grid.x0) / grid.dx) - marginPx;
  const c2 = Math.ceil((maxX - grid.x0) / grid.dx) + marginPx;
  const r1 = Math.floor((maxY - grid.y0) / grid.dy) - marginPx;
  const r2 = Math.ceil((minY - grid.y0) / grid.dy) + marginPx;
  const col0 = Math.max(0, c1);
  const row0 = Math.max(0, r1);
  const col1 = Math.min(rasterW, c2);
  const row1 = Math.min(rasterH, r2);
  if (col1 <= col0 || row1 <= row0) return null;
  return { col0, row0, width: col1 - col0, height: row1 - row0 };
}

export type ZoneId = 'nw' | 'n' | 'ne' | 'w' | 'c' | 'e' | 'sw' | 's' | 'se';
export const ZONES: Array<{ id: ZoneId; label: string }> = [
  { id: 'nw', label: 'північний захід' },
  { id: 'n', label: 'північ' },
  { id: 'ne', label: 'північний схід' },
  { id: 'w', label: 'захід' },
  { id: 'c', label: 'центр' },
  { id: 'e', label: 'схід' },
  { id: 'sw', label: 'південний захід' },
  { id: 's', label: 'південь' },
  { id: 'se', label: 'південний схід' }
];

export interface ZoneStat {
  id: ZoneId;
  label: string;
  mean: number | null;
  count: number;
}

export interface NdviSummary {
  mean: number;
  median: number;
  p10: number;
  p90: number;
  min: number;
  max: number;
  std: number;
}

export type SceneQuality = 'good' | 'partial' | 'poor';

export interface FieldNdviStats {
  pixels_total: number;
  pixels_valid: number;
  pixels_cloud: number;
  pixels_shadow: number;
  pixels_snow: number;
  pixels_water: number;
  pixels_nodata: number;
  valid_pct: number;
  field_cloud_pct: number;
  ndvi: NdviSummary | null;
  zones: ZoneStat[];
  quality: SceneQuality;
}

export const QUALITY_TEXT: Record<SceneQuality | 'failed' | 'pending', string> = {
  good: 'якісний',
  partial: 'частково закритий',
  poor: 'непридатний (хмари)',
  failed: 'не оброблено',
  pending: 'очікує обробки'
};

/** Частка чистих пікселів поля → якість кадру для аналізу. */
export function qualityOf(validPct: number): SceneQuality {
  if (validPct >= 80) return 'good';
  if (validPct >= 40) return 'partial';
  return 'poor';
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r1 = (v: number) => Math.round(v * 10) / 10;

function quantile(sorted: Float32Array, q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export interface Reflectance {
  /** відбиття = DN · scale + offset */
  scale: number;
  offset: number;
  nodata: number | null;
}

/**
 * NDVI поля за вікнами червоного й NIR каналів (однакова сітка) і SCL (власна сітка, зазвичай 20 м).
 * rings — полігон поля в координатах проєкції сцени.
 */
export function fieldNdviStats(rings: number[][][], red: RasterWindow, nir: RasterWindow, scl: RasterWindow | null, refl: Reflectance): FieldNdviStats {
  const [minX, minY, maxX, maxY] = ringsBbox(rings);
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);
  const values: number[] = [];
  const zoneSum = new Float64Array(9);
  const zoneCnt = new Uint32Array(9);
  let total = 0, cloud = 0, shadow = 0, snow = 0, water = 0, nodata = 0;
  const g = red.grid;
  for (let r = 0; r < red.height; r++) {
    const y = g.y0 + (red.row0 + r + 0.5) * g.dy;
    if (y < minY || y > maxY) continue;
    for (let c = 0; c < red.width; c++) {
      const x = g.x0 + (red.col0 + c + 0.5) * g.dx;
      if (x < minX || x > maxX || !inRings(x, y, rings)) continue;
      total++;
      let cls: SclClass = 'clear';
      if (scl) {
        const sc = Math.floor((x - scl.grid.x0) / scl.grid.dx) - scl.col0;
        const sr = Math.floor((y - scl.grid.y0) / scl.grid.dy) - scl.row0;
        cls = sc >= 0 && sr >= 0 && sc < scl.width && sr < scl.height ? sclClass(scl.data[sr * scl.width + sc]) : 'nodata';
      }
      const nc = Math.floor((x - nir.grid.x0) / nir.grid.dx) - nir.col0;
      const nr = Math.floor((y - nir.grid.y0) / nir.grid.dy) - nir.row0;
      const redDn = red.data[r * red.width + c];
      const nirDn = nc >= 0 && nr >= 0 && nc < nir.width && nr < nir.height ? nir.data[nr * nir.width + nc] : refl.nodata ?? 0;
      if (cls === 'clear' && (redDn === refl.nodata || nirDn === refl.nodata)) cls = 'nodata';
      if (cls === 'cloud') { cloud++; continue; }
      if (cls === 'shadow') { shadow++; continue; }
      if (cls === 'snow') { snow++; continue; }
      if (cls === 'water') { water++; continue; }
      if (cls === 'nodata') { nodata++; continue; }
      const rr = Math.max(redDn * refl.scale + refl.offset, 0.0001);
      const nn = Math.max(nirDn * refl.scale + refl.offset, 0.0001);
      const v = (nn - rr) / (nn + rr);
      if (!Number.isFinite(v)) { nodata++; continue; }
      values.push(v);
      const zx = Math.min(2, Math.max(0, Math.floor(((x - minX) / spanX) * 3)));
      const zy = Math.min(2, Math.max(0, Math.floor(((maxY - y) / spanY) * 3)));
      zoneSum[zy * 3 + zx] += v;
      zoneCnt[zy * 3 + zx]++;
    }
  }
  const valid = values.length;
  const validPct = total ? (valid / total) * 100 : 0;
  let ndvi: NdviSummary | null = null;
  if (valid) {
    const sorted = Float32Array.from(values).sort();
    let sum = 0;
    for (const v of values) sum += v;
    const mean = sum / valid;
    let sq = 0;
    for (const v of values) sq += (v - mean) ** 2;
    ndvi = {
      mean: r3(mean),
      median: r3(quantile(sorted, 0.5)),
      p10: r3(quantile(sorted, 0.1)),
      p90: r3(quantile(sorted, 0.9)),
      min: r3(sorted[0]),
      max: r3(sorted[sorted.length - 1]),
      std: r3(Math.sqrt(sq / valid))
    };
  }
  return {
    pixels_total: total,
    pixels_valid: valid,
    pixels_cloud: cloud,
    pixels_shadow: shadow,
    pixels_snow: snow,
    pixels_water: water,
    pixels_nodata: nodata,
    valid_pct: r1(validPct),
    field_cloud_pct: total ? r1(((cloud + shadow) / total) * 100) : 0,
    ndvi,
    zones: ZONES.map((z, i) => ({ id: z.id, label: z.label, mean: zoneCnt[i] ? r3(zoneSum[i] / zoneCnt[i]) : null, count: zoneCnt[i] })),
    quality: total ? qualityOf(validPct) : 'poor'
  };
}

/**
 * Зсув відбиття Sentinel-2 L2A (базова лінія обробки ≥ 04.00 додає +1000 до DN). Метадані каталогів
 * про це не завжди однозначні, тому вирішують самі пікселі: з зсувом темних пікселів (вода, ліс, тіні)
 * нижче ~1000 DN практично немає, без зсуву їх багато.
 */
export function detectBoaOffset(redDn: ArrayLike<number>, baseline: string | null, nodata: number | null = 0): { offsetDn: number; mode: 'baseline' | 'pixels' | 'assumed' } {
  const b = baseline ? Number.parseFloat(baseline) : NaN;
  if (Number.isFinite(b) && b < 4) return { offsetDn: 0, mode: 'baseline' };
  const sample: number[] = [];
  const step = Math.max(1, Math.floor(redDn.length / 50000));
  for (let i = 0; i < redDn.length; i += step) {
    const v = redDn[i];
    if (v !== nodata && v > 0) sample.push(v);
  }
  if (sample.length >= 200) {
    sample.sort((x, y) => x - y);
    const p1 = sample[Math.floor(sample.length * 0.01)];
    return { offsetDn: p1 < 800 ? 0 : 1000, mode: 'pixels' };
  }
  return { offsetDn: Number.isFinite(b) ? 1000 : 0, mode: 'assumed' };
}

// ── Часовий ряд і аномалії ──────────────────────────────────────────────────
export interface SeriesPoint {
  scene_id: string;
  date: string; // YYYY-MM-DD
  quality: SceneQuality | 'failed' | 'pending';
  mean: number | null;
  median: number | null;
  zones: ZoneStat[] | null;
  valid_pct?: number | null;
}

export interface Anomaly {
  kind: 'drop' | 'zone';
  zone: ZoneId | null;
  value: number;
  reference: number;
  delta: number;
  text: string;
}

/** Падіння середнього NDVI поля між придатними кадрами (не довше за DROP_WINDOW_DAYS). */
export const DROP_THRESHOLD = 0.15;
export const DROP_WINDOW_DAYS = 30;
/** Мінімальний NDVI попереднього кадру: падіння на голому ґрунті не має сенсу. */
export const DROP_MIN_REFERENCE = 0.3;
/** Зона нижча за медіану поля щонайменше на це значення. */
export const ZONE_THRESHOLD = 0.15;
export const ZONE_MIN_FIELD_NDVI = 0.25;
export const ZONE_MIN_SHARE = 0.05;

export function fmtNdvi(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : v.toFixed(2).replace('.', ',');
}

function fmtDay(d: string): string {
  return `${d.slice(8, 10)}.${d.slice(5, 7)}`;
}

function daysBetweenIso(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

export function usable(p: SeriesPoint): boolean {
  return (p.quality === 'good' || p.quality === 'partial') && p.mean !== null;
}

/** Правила для останнього придатного кадру ряду (ряд — за зростанням дати). */
export function detectAnomalies(series: SeriesPoint[]): { scene_id: string | null; anomalies: Anomaly[] } {
  const ok = series.filter(usable);
  const latest = ok[ok.length - 1];
  if (!latest) return { scene_id: null, anomalies: [] };
  const out: Anomaly[] = [];
  const prev = ok.length > 1 ? ok[ok.length - 2] : null;
  if (prev && prev.mean !== null && latest.mean !== null) {
    const days = daysBetweenIso(prev.date, latest.date);
    const delta = prev.mean - latest.mean;
    if (days > 0 && days <= DROP_WINDOW_DAYS && prev.mean >= DROP_MIN_REFERENCE && delta >= DROP_THRESHOLD) {
      out.push({
        kind: 'drop',
        zone: null,
        value: latest.mean,
        reference: prev.mean,
        delta: r3(delta),
        text:
          `Середній NDVI поля знизився з ${fmtNdvi(prev.mean)} (${fmtDay(prev.date)}) до ${fmtNdvi(latest.mean)} (${fmtDay(latest.date)}) — ` +
          `на ${fmtNdvi(delta)} за ${days} дн. Причини можуть бути різні (стрес, ушкодження, полягання, збирання, залишки хмар): потрібен огляд поля.`
      });
    }
  }
  if (latest.quality === 'good' && latest.zones && latest.median !== null && latest.median >= ZONE_MIN_FIELD_NDVI) {
    const counted = latest.zones.reduce((s, z) => s + z.count, 0);
    for (const z of latest.zones) {
      if (z.mean === null || z.count < Math.max(20, counted * ZONE_MIN_SHARE)) continue;
      const delta = latest.median - z.mean;
      if (delta >= ZONE_THRESHOLD) {
        out.push({
          kind: 'zone',
          zone: z.id,
          value: z.mean,
          reference: latest.median,
          delta: r3(delta),
          text:
            `Зона «${z.label}» має NDVI ${fmtNdvi(z.mean)} — на ${fmtNdvi(delta)} нижче за середину поля (${fmtNdvi(latest.median)}) на знімку ${fmtDay(latest.date)}. ` +
            'Огляньте цю частину поля: це підказка, а не діагноз.'
        });
      }
    }
  }
  return { scene_id: latest.scene_id, anomalies: out };
}

/** Зміна середнього NDVI відносно попереднього придатного кадру. */
export function trend(series: SeriesPoint[]): { delta: number; days: number; text: string } | null {
  const ok = series.filter(usable);
  if (ok.length < 2) return null;
  const a = ok[ok.length - 2];
  const b = ok[ok.length - 1];
  const delta = r3((b.mean as number) - (a.mean as number));
  const days = daysBetweenIso(a.date, b.date);
  const sign = delta > 0 ? '+' : delta < 0 ? '−' : '±';
  return { delta, days, text: `${sign}${fmtNdvi(Math.abs(delta))} за ${days} дн.` };
}

/** Контекст значення NDVI (без діагнозу; ТЗ §11.3 «індекси не трактуються без контексту»). */
export function ndviContext(v: number | null): string {
  if (v === null) return 'Немає придатних пікселів.';
  if (v < 0.15) return 'Майже немає зеленої рослинності: відкритий ґрунт, стерня, вода або щойно засіяне поле.';
  if (v < 0.35) return 'Мало зеленої маси: сходи, розріджений посів, початок відновлення вегетації або пригнічення.';
  if (v < 0.6) return 'Помірна зелена маса: активний ріст або нерівномірний посів.';
  if (v < 0.8) return 'Густа зелена маса: розвинений посів.';
  return 'Дуже густа зелена маса; індекс близький до насичення й погано розрізняє відмінності.';
}

/** Колір для значення NDVI (від коричневого до темно-зеленого). */
export function ndviColor(v: number | null): string {
  if (v === null) return '#9aa39a';
  const stops: Array<[number, [number, number, number]]> = [
    [0, [166, 97, 26]],
    [0.2, [223, 194, 125]],
    [0.4, [199, 233, 140]],
    [0.6, [98, 174, 76]],
    [0.8, [26, 110, 52]],
    [1, [10, 70, 30]]
  ];
  const x = Math.max(0, Math.min(1, v));
  for (let i = 1; i < stops.length; i++) {
    if (x <= stops[i][0]) {
      const [a, ca] = stops[i - 1];
      const [b, cb] = stops[i];
      const t = (x - a) / (b - a);
      const c = ca.map((q, k) => Math.round(q + (cb[k] - q) * t));
      return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
    }
  }
  return 'rgb(10, 70, 30)';
}
