// Геометрія полів (ТЗ §5.2, §11.2, §22.1 GIS tests): GeoJSON Polygon у WGS 84 (EPSG:4326),
// геодезична площа, перевірка самоперетину, центроїд, загрублення координат для приватності.

export type Position = [number, number]; // [lon, lat]

export interface Polygon {
  type: 'Polygon';
  coordinates: Position[][];
}

export interface Point {
  type: 'Point';
  coordinates: Position;
}

export const EARTH_RADIUS_M = 6378137; // WGS 84, як у Leaflet/Turf для геодезичної площі
export const MAX_FIELD_HA = 20000;
export const MIN_FIELD_HA = 0.01;
export const MAX_VERTICES = 2000;

const toRad = (d: number) => (d * Math.PI) / 180;

/** Площа кільця на сфері (формула Chamberlain & Duquette, NASA JPL 2007), м². */
export function ringAreaM2(ring: Position[]): number {
  const n = ring.length;
  if (n < 4) return 0;
  let total = 0;
  for (let i = 0; i < n - 1; i++) {
    const [lon1, lat1] = ring[i];
    const [lon2, lat2] = ring[i + 1];
    total += toRad(lon2 - lon1) * (2 + Math.sin(toRad(lat1)) + Math.sin(toRad(lat2)));
  }
  return Math.abs((total * EARTH_RADIUS_M * EARTH_RADIUS_M) / 2);
}

export function polygonAreaHa(p: Polygon): number {
  if (!p.coordinates.length) return 0;
  let m2 = ringAreaM2(p.coordinates[0]);
  for (let i = 1; i < p.coordinates.length; i++) m2 -= ringAreaM2(p.coordinates[i]);
  return Math.max(0, m2) / 10000;
}

export function closeRing(ring: Position[]): Position[] {
  if (!ring.length) return ring;
  const [a, b] = [ring[0], ring[ring.length - 1]];
  return a[0] === b[0] && a[1] === b[1] ? ring : [...ring, [a[0], a[1]]];
}

function orient(a: Position, b: Position, c: Position): number {
  const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return Math.abs(v) < 1e-15 ? 0 : v > 0 ? 1 : -1;
}

function onSegment(a: Position, b: Position, c: Position): boolean {
  return (
    Math.min(a[0], b[0]) - 1e-12 <= c[0] && c[0] <= Math.max(a[0], b[0]) + 1e-12 &&
    Math.min(a[1], b[1]) - 1e-12 <= c[1] && c[1] <= Math.max(a[1], b[1]) + 1e-12
  );
}

export function segmentsIntersect(p1: Position, p2: Position, p3: Position, p4: Position): boolean {
  const d1 = orient(p3, p4, p1);
  const d2 = orient(p3, p4, p2);
  const d3 = orient(p1, p2, p3);
  const d4 = orient(p1, p2, p4);
  if (d1 !== d2 && d3 !== d4) return true;
  if (d1 === 0 && onSegment(p3, p4, p1)) return true;
  if (d2 === 0 && onSegment(p3, p4, p2)) return true;
  if (d3 === 0 && onSegment(p1, p2, p3)) return true;
  if (d4 === 0 && onSegment(p1, p2, p4)) return true;
  return false;
}

/** Самоперетин кільця: несуміжні ребра не повинні перетинатися. */
export function ringSelfIntersects(ring: Position[]): boolean {
  const n = ring.length - 1; // кількість ребер (кільце замкнене)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue; // суміжні ребра
      if (segmentsIntersect(ring[i], ring[i + 1], ring[j], ring[j + 1])) return true;
    }
  }
  return false;
}

export interface GeometryCheck {
  ok: boolean;
  problems: string[];
  polygon?: Polygon;
  areaHa?: number;
}

/** Нормалізація й перевірка полігона поля. Повертає людські повідомлення про проблеми. */
export function validateFieldPolygon(input: unknown): GeometryCheck {
  const problems: string[] = [];
  if (!input || typeof input !== 'object') return { ok: false, problems: ['Немає меж поля'] };
  const g = input as { type?: unknown; coordinates?: unknown };
  if (g.type !== 'Polygon' || !Array.isArray(g.coordinates) || !g.coordinates.length) {
    return { ok: false, problems: ['Межі поля мають бути полігоном'] };
  }
  const rings: Position[][] = [];
  for (const rawRing of g.coordinates as unknown[]) {
    if (!Array.isArray(rawRing)) return { ok: false, problems: ['Неправильний формат координат'] };
    const ring: Position[] = [];
    for (const pt of rawRing as unknown[]) {
      if (!Array.isArray(pt) || pt.length < 2) return { ok: false, problems: ['Неправильний формат координат'] };
      const lon = Number(pt[0]);
      const lat = Number(pt[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) {
        return { ok: false, problems: ['Координати поза межами WGS 84 (довгота −180…180, широта −90…90)'] };
      }
      ring.push([Math.round(lon * 1e7) / 1e7, Math.round(lat * 1e7) / 1e7]);
    }
    // прибрати послідовні дублікати
    const dedup = ring.filter((p, i) => i === 0 || p[0] !== ring[i - 1][0] || p[1] !== ring[i - 1][1]);
    rings.push(closeRing(dedup));
  }
  const outer = rings[0];
  if (outer.length < 4) problems.push('Потрібно щонайменше 3 різні точки межі');
  const total = rings.reduce((s, r) => s + r.length, 0);
  if (total > MAX_VERTICES) problems.push(`Забагато точок межі (понад ${MAX_VERTICES}) — спростіть контур`);
  if (!problems.length) {
    for (const r of rings) {
      if (ringSelfIntersects(r)) {
        problems.push('Межа перетинає сама себе — перемістіть точки так, щоб контур не перехрещувався');
        break;
      }
    }
  }
  const polygon: Polygon = { type: 'Polygon', coordinates: rings };
  const areaHa = problems.length ? 0 : polygonAreaHa(polygon);
  if (!problems.length) {
    if (areaHa < MIN_FIELD_HA) problems.push('Площа поля замала (менше 0,01 га) — перевірте межі');
    if (areaHa > MAX_FIELD_HA) problems.push(`Площа поля завелика (понад ${MAX_FIELD_HA} га) — перевірте межі`);
  }
  return { ok: problems.length === 0, problems, polygon, areaHa };
}

/** Центроїд за площею (планарне наближення — достатньо для погоди й підписів на карті). */
export function polygonCentroid(p: Polygon): Position {
  const ring = p.coordinates[0];
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    const f = x1 * y2 - x2 * y1;
    a += f;
    cx += (x1 + x2) * f;
    cy += (y1 + y2) * f;
  }
  if (Math.abs(a) < 1e-14) {
    const n = ring.length - 1 || 1;
    return [ring.slice(0, n).reduce((s, p2) => s + p2[0], 0) / n, ring.slice(0, n).reduce((s, p2) => s + p2[1], 0) / n];
  }
  a *= 0.5;
  return [cx / (6 * a), cy / (6 * a)];
}

export function bbox(p: Polygon): [number, number, number, number] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of p.coordinates[0]) {
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  return [minX, minY, maxX, maxY];
}

export function pointInPolygon(pt: Position, p: Polygon): boolean {
  const inRing = (ring: Position[]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  if (!inRing(p.coordinates[0])) return false;
  for (let i = 1; i < p.coordinates.length; i++) if (inRing(p.coordinates[i])) return false;
  return true;
}

/** Відстань між точками (гаверсинус), м. */
export function distanceM(a: Position, b: Position): number {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Загрублене представлення для режиму без доступу до точних меж (ТЗ §3.2, §14.1 coarse/public view):
 * лише центр, округлений до ~1 км, без контуру.
 */
export function coarsePoint(p: Polygon, decimals = 2): Position {
  const [x, y] = polygonCentroid(p);
  const f = 10 ** decimals;
  return [Math.round(x * f) / f, Math.round(y * f) / f];
}

export function isPoint(input: unknown): input is Point {
  if (!input || typeof input !== 'object') return false;
  const g = input as Point;
  return (
    g.type === 'Point' && Array.isArray(g.coordinates) && g.coordinates.length >= 2 &&
    Number.isFinite(g.coordinates[0]) && Number.isFinite(g.coordinates[1]) &&
    Math.abs(g.coordinates[0]) <= 180 && Math.abs(g.coordinates[1]) <= 90
  );
}
