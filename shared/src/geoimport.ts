// Імпорт і експорт меж полів (ТЗ §11.2 «GeoJSON-представлення полігонів, координатна система, джерело
// геометрії»): GeoJSON (RFC 7946, WGS 84) і KML (Google Earth, GIS). Без залежностей — працює в браузері
// й на сервері. Кожен полігон перевіряється тими самими правилами, що й намальований вручну.
import { validateFieldPolygon, type Polygon, type Position } from './geo.js';

export interface ImportedShape {
  /** порядковий номер у файлі (для повідомлень) */
  index: number;
  name: string;
  polygon: Polygon | null;
  area_ha: number | null;
  problems: string[];
  /** межі містили висоту (Z) — її відкинуто */
  had_z: boolean;
}

export interface ImportResult {
  format: 'geojson' | 'kml';
  shapes: ImportedShape[];
  /** проблеми файлу загалом */
  errors: string[];
  warnings: string[];
}

export const MAX_IMPORT_SHAPES = 200;
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

function toPolygon(rings: number[][][]): { polygon: Polygon; hadZ: boolean } {
  let hadZ = false;
  const coords = rings.map((r) => r.map((p) => {
    if (p.length > 2) hadZ = true;
    return [Number(p[0]), Number(p[1])] as Position;
  }));
  return { polygon: { type: 'Polygon', coordinates: coords }, hadZ };
}

function shapeFrom(index: number, name: string, rings: number[][][]): ImportedShape {
  const { polygon, hadZ } = toPolygon(rings);
  const check = validateFieldPolygon(polygon);
  return {
    index,
    name: name.trim().slice(0, 80) || `Поле ${index}`,
    polygon: check.polygon ?? null,
    area_ha: check.ok ? Math.round((check.areaHa ?? 0) * 100) / 100 : null,
    problems: check.problems,
    had_z: hadZ
  };
}

const NAME_KEYS = ['name', 'Name', 'NAME', 'назва', 'Назва', 'title', 'field', 'field_name', 'label'];

// ── GeoJSON ─────────────────────────────────────────────────────────────────
export function parseGeoJson(text: string): ImportResult {
  const res: ImportResult = { format: 'geojson', shapes: [], errors: [], warnings: [] };
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    res.errors.push('Файл не є коректним JSON');
    return res;
  }
  const crs = data?.crs?.properties?.name;
  if (typeof crs === 'string' && !/(CRS84|4326)/i.test(crs)) {
    res.errors.push(`Система координат файлу ${crs} не підтримується: збережіть межі у WGS 84 (EPSG:4326) — у QGIS «Експорт → Зберегти як… → СК EPSG:4326»`);
    return res;
  }
  let n = 0;
  const addGeom = (g: any, name: string) => {
    if (!g || typeof g !== 'object') return;
    if (g.type === 'Polygon' && Array.isArray(g.coordinates)) res.shapes.push(shapeFrom(++n, name, g.coordinates));
    else if (g.type === 'MultiPolygon' && Array.isArray(g.coordinates)) {
      g.coordinates.forEach((poly: number[][][], i: number) => res.shapes.push(shapeFrom(++n, g.coordinates.length > 1 ? `${name} (частина ${i + 1})` : name, poly)));
    } else if (g.type === 'GeometryCollection' && Array.isArray(g.geometries)) g.geometries.forEach((x: any) => addGeom(x, name));
    else if (['Point', 'MultiPoint', 'LineString', 'MultiLineString'].includes(g.type)) res.warnings.push(`Об’єкт «${name || g.type}» не є полігоном (${g.type}) — пропущено`);
  };
  const nameOf = (props: any, fallback: string) => {
    for (const k of NAME_KEYS) if (props && typeof props[k] === 'string' && props[k].trim()) return props[k];
    return fallback;
  };
  if (data?.type === 'FeatureCollection' && Array.isArray(data.features)) {
    data.features.forEach((f: any, i: number) => addGeom(f?.geometry, nameOf(f?.properties, `Поле ${i + 1}`)));
  } else if (data?.type === 'Feature') addGeom(data.geometry, nameOf(data.properties, 'Поле'));
  else if (data?.type) addGeom(data, 'Поле');
  else res.errors.push('Не схоже на GeoJSON: немає поля «type»');
  if (!res.errors.length && !res.shapes.length) res.errors.push('У файлі немає полігонів меж полів');
  if (res.shapes.some((s) => s.problems.some((p) => /поза межами WGS 84/.test(p)))) {
    res.warnings.push('Схоже, координати в метрах (проєкція UTM чи Web Mercator) — потрібні градуси WGS 84');
  }
  if (res.shapes.length > MAX_IMPORT_SHAPES) {
    res.errors.push(`Забагато полігонів (${res.shapes.length}); за раз — до ${MAX_IMPORT_SHAPES}`);
    res.shapes = res.shapes.slice(0, MAX_IMPORT_SHAPES);
  }
  return res;
}

// ── KML ─────────────────────────────────────────────────────────────────────
function xmlText(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
    .trim();
}

function kmlCoords(s: string): number[][] {
  return xmlText(s).split(/\s+/).filter(Boolean).map((t) => t.split(',').map(Number)).filter((p) => p.length >= 2 && p.every(Number.isFinite));
}

/** Тег без простору імен або з будь-яким префіксом (kml:Polygon). */
const tag = (name: string, flags = 'g') => new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, flags);

export function parseKml(text: string): ImportResult {
  const res: ImportResult = { format: 'kml', shapes: [], errors: [], warnings: [] };
  if (!/<(?:[\w-]+:)?kml\b/i.test(text) && !/<(?:[\w-]+:)?Placemark\b/.test(text)) {
    res.errors.push('Не схоже на KML (немає елемента <kml> чи <Placemark>)');
    return res;
  }
  let n = 0;
  const placemarks = [...text.matchAll(tag('Placemark'))];
  placemarks.forEach((pm, pi) => {
    const body = pm[1];
    const nameMatch = tag('name', '').exec(body);
    const name = nameMatch ? xmlText(nameMatch[1]) : `Поле ${pi + 1}`;
    const polys = [...body.matchAll(tag('Polygon'))];
    if (!polys.length) {
      if (/<(?:[\w-]+:)?(Point|LineString)\b/.test(body)) res.warnings.push(`Об’єкт «${name}» не є полігоном — пропущено`);
      return;
    }
    polys.forEach((pg, i) => {
      const outer = tag('outerBoundaryIs', '').exec(pg[1]);
      const ring = outer && tag('coordinates', '').exec(outer[1]);
      if (!ring) return;
      const rings = [kmlCoords(ring[1])];
      for (const inner of pg[1].matchAll(tag('innerBoundaryIs'))) {
        const c = tag('coordinates', '').exec(inner[1]);
        if (c) rings.push(kmlCoords(c[1]));
      }
      res.shapes.push(shapeFrom(++n, polys.length > 1 ? `${name} (частина ${i + 1})` : name, rings));
    });
  });
  if (!res.shapes.length) res.errors.push('У файлі немає полігонів меж полів');
  if (res.shapes.length > MAX_IMPORT_SHAPES) {
    res.errors.push(`Забагато полігонів (${res.shapes.length}); за раз — до ${MAX_IMPORT_SHAPES}`);
    res.shapes = res.shapes.slice(0, MAX_IMPORT_SHAPES);
  }
  return res;
}

/** Формат за вмістом (не за розширенням). */
export function parseBoundaryFile(text: string): ImportResult {
  const t = text.replace(/^﻿/, '').trimStart();
  if (t.startsWith('{') || t.startsWith('[')) return parseGeoJson(t);
  if (t.startsWith('<')) return parseKml(t);
  return { format: 'geojson', shapes: [], errors: ['Підтримуються GeoJSON (.geojson, .json) і KML (.kml). Файл KMZ спершу розпакуйте або збережіть як KML.'], warnings: [] };
}

// ── Експорт ─────────────────────────────────────────────────────────────────
export interface ExportField {
  id: string;
  name: string;
  area_ha: number | null;
  boundary: Polygon;
  crop?: string | null;
  farm?: string | null;
}

export function toGeoJson(fields: ExportField[]): string {
  return JSON.stringify(
    {
      type: 'FeatureCollection',
      features: fields.map((f) => ({
        type: 'Feature',
        id: f.id,
        properties: { name: f.name, area_ha: f.area_ha, crop: f.crop ?? null, farm: f.farm ?? null, source: 'RODIVA' },
        geometry: f.boundary
      }))
    },
    null,
    2
  );
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function toKml(fields: ExportField[], title = 'RODIVA — межі полів'): string {
  const ring = (r: Position[]) => r.map(([x, y]) => `${x},${y},0`).join(' ');
  const pms = fields.map((f) => {
    const [outer, ...inner] = f.boundary.coordinates;
    const holes = inner.map((r) => `<innerBoundaryIs><LinearRing><coordinates>${ring(r)}</coordinates></LinearRing></innerBoundaryIs>`).join('');
    const desc = [f.area_ha !== null ? `Площа: ${f.area_ha} га` : null, f.crop ? `Культура: ${f.crop}` : null, f.farm ? `Господарство: ${f.farm}` : null].filter(Boolean).join('; ');
    return `  <Placemark>
    <name>${esc(f.name)}</name>
    <description>${esc(desc)}</description>
    <Polygon><outerBoundaryIs><LinearRing><coordinates>${ring(outer)}</coordinates></LinearRing></outerBoundaryIs>${holes}</Polygon>
  </Placemark>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
<Document>
  <name>${esc(title)}</name>
${pms.join('\n')}
</Document>
</kml>
`;
}
