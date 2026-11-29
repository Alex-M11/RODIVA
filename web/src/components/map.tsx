// Карта полів (Leaflet): шари «Схема»/«Супутник», легенда, масштаб; малювання меж дотиком і за GPS.
// Карта — допоміжний засіб: усі дії доступні також кнопками й списком (доступність, ТЗ §20).
import * as L from 'leaflet';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Polygon, Position } from '../../../shared/src/geo.js';
import { polygonAreaHa, ringSelfIntersects, closeRing, distanceM, pointInPolygon, polygonCentroid } from '../../../shared/src/geo.js';
import { prefsStore, setPrefs } from '../lib/prefs.js';
import { getPosition, type GeoFix } from '../lib/media.js';
import { currentProfile } from '../lib/session.js';
import { googleBaseLayer, loadMapsConfig, mapsConfigStore, routeUrl, type MapsConfig } from '../lib/maps.js';
import { Button, toast } from './ui.js';
import { Icon } from './icons.js';
import { PREVIEW, STANDALONE } from '../lib/standalone.js';

export interface MapFeature {
  id: string;
  name: string;
  boundary?: Polygon | null;
  point?: Position | null;
  color?: string;
  dashed?: boolean;
  href?: string;
  label?: string;
}

const COLORS = { field: '#1d5c36', zone: '#b45309', problem: '#b3261e', selected: '#1f5a96', approx: '#8a5a00' };
const LEGEND: Array<{ color: string; text: string; dashed?: boolean }> = [
  { color: COLORS.field, text: 'Поле' },
  { color: COLORS.zone, text: 'Проблемна зона' },
  { color: COLORS.problem, text: 'Межа з помилкою' },
  { color: COLORS.approx, text: 'Приблизне розташування', dashed: true }
];

function baseLayers() {
  // Автономна версія відкривається з диска (file://) і не надсилає Referer, без якого сервери тайлів
  // OpenStreetMap відмовляють; тому там схема — від Esri (на основі даних OpenStreetMap)
  const scheme = STANDALONE
    ? L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19,
        attribution: 'Карта © Esri, HERE, Garmin, © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
      })
    : L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
      });
  const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Знімки © Esri, Maxar, Earthstar Geographics'
  });
  return { scheme, sat };
}

const LAYER_NAMES = { 'google-hybrid': 'Google: супутник', 'google-roadmap': 'Google: карта', satellite: 'Супутник (Esri)', scheme: 'Схема (OpenStreetMap)' } as const;
type LayerPref = keyof typeof LAYER_NAMES;
const LAYER_ORDER = Object.values(LAYER_NAMES) as string[];
let googleFailNotified = false;
/** Після зміни ключа в налаштуваннях — знову пробувати Google Maps. */
export function resetGoogleFailure(): void {
  googleFailNotified = false;
}

/** Початковий вигляд: центр господарства з налаштувань, інакше — вся Україна. */
function defaultView(): { center: L.LatLngTuple; zoom: number } {
  const farm = currentProfile()?.farms.find((f) => f.center_lat != null && f.center_lon != null);
  return farm ? { center: [farm.center_lat!, farm.center_lon!], zoom: 15 } : { center: [48.6, 31.2], zoom: 6 };
}

export interface MapOptions {
  /** Кнопка «Де я»: синя точка з точністю; колбек отримує кожне оновлення місця (або null, коли вимкнено). */
  onLocate?: (fix: GeoFix | null, error?: string) => void;
}

function createMap(el: HTMLElement, opts: MapOptions = {}): { map: L.Map; layers: ReturnType<typeof baseLayers> } {
  const map = L.map(el, { zoomControl: true, attributionControl: true, fadeAnimation: false, markerZoomAnimation: false, zoomAnimation: false, keyboard: true });
  const layers = baseLayers();
  const v = defaultView();
  map.setView(v.center, v.zoom);
  if (PREVIEW) {
    // онлайн-перегляд не може завантажувати тайли з інших сайтів — межі полів на нейтральному тлі
    map.attributionControl.setPrefix('Підкладка мапи вимкнена в онлайн-перегляді');
    el.classList.add('no-tiles');
  } else {
    map.attributionControl.setPrefix(false);
    const control = L.control
      .layers({ [LAYER_NAMES.scheme]: layers.scheme, [LAYER_NAMES.satellite]: layers.sat }, {}, {
        position: 'topright',
        sortLayers: true,
        sortFunction: (_a, _b, na, nb) => LAYER_ORDER.indexOf(na) - LAYER_ORDER.indexOf(nb)
      })
      .addTo(map);
    const pref = prefsStore.get().mapLayer as LayerPref | 'auto';
    let current: L.Layer = pref === 'satellite' || pref === 'google-hybrid' ? layers.sat : layers.scheme;
    current.addTo(map);
    const google: Partial<Record<LayerPref, L.Layer>> = {};
    const fail = (_layer: L.Layer, e: Error) => {
      // Google відмовив (ключ, білінг, ліміт, мережа) — безкоштовна мапа, без повторних спроб на цій сторінці
      for (const l of Object.values(google)) {
        control.removeLayer(l);
        if (map.hasLayer(l)) map.removeLayer(l);
      }
      if (!map.hasLayer(layers.scheme) && !map.hasLayer(layers.sat)) layers.sat.addTo(map);
      if (!googleFailNotified) {
        googleFailNotified = true;
        toast(`Google Maps недоступні: ${e.message}. Показано безкоштовну мапу.`, 'error');
      }
    };
    let alive = true;
    map.on('unload', () => (alive = false));
    const withGoogle = (cfg: MapsConfig) => {
      if (!cfg.google_key || !alive || googleFailNotified) return;
      google['google-hybrid'] = googleBaseLayer(cfg.google_key, 'hybrid', fail);
      google['google-roadmap'] = googleBaseLayer(cfg.google_key, 'roadmap', fail);
      control.addBaseLayer(google['google-hybrid'], LAYER_NAMES['google-hybrid']);
      control.addBaseLayer(google['google-roadmap'], LAYER_NAMES['google-roadmap']);
      // за замовчуванням (або якщо людина вже вибрала Google) — Google: супутник з дорогами й назвами
      const want: LayerPref = pref === 'google-roadmap' ? 'google-roadmap' : pref === 'auto' || pref === 'google-hybrid' ? 'google-hybrid' : (pref as LayerPref);
      if (want.startsWith('google')) {
        map.removeLayer(current);
        current = google[want]!;
        current.addTo(map);
      }
    };
    const cfg = mapsConfigStore.get();
    if (cfg) withGoogle(cfg);
    else void loadMapsConfig().then(withGoogle);
    map.on('baselayerchange', (e: L.LayersControlEvent) => {
      const name = (Object.keys(LAYER_NAMES) as LayerPref[]).find((k) => LAYER_NAMES[k] === e.name);
      if (name) setPrefs({ mapLayer: name });
    });
  }
  L.control.scale({ imperial: false, metric: true }).addTo(map);
  addLocateControl(map, opts.onLocate);
  return { map, layers };
}

/** Leaflet вставляє рядок у підказку як HTML — назви полів (їх вводять люди) передаємо лише як текст. */
function textNode(s: string): HTMLElement {
  const el = document.createElement('span');
  el.textContent = s;
  return el;
}

const LOCATE_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3.5"/><circle cx="12" cy="12" r="7.5"/><path d="M12 1.5v3M12 19.5v3M1.5 12h3M19.5 12h3"/></svg>';

/** «Де я»: стежить за місцем, поки кнопку ввімкнено; синя точка й коло точності. */
function addLocateControl(map: L.Map, onLocate?: MapOptions['onLocate']): void {
  let watchId: number | null = null;
  let dot: L.CircleMarker | null = null;
  let ring: L.Circle | null = null;
  let first = true;
  let btn: HTMLButtonElement;
  let firstTimer: ReturnType<typeof setTimeout> | undefined;
  const fail = (msg: string) => {
    toast(msg, 'error');
    stop();
    onLocate?.(null, msg);
  };
  const stop = () => {
    clearTimeout(firstTimer);
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    dot?.remove();
    ring?.remove();
    dot = ring = null;
    btn?.setAttribute('aria-pressed', 'false');
    btn?.classList.remove('active', 'busy');
  };
  const start = () => {
    if (!('geolocation' in navigator) || !window.isSecureContext) {
      const msg = !('geolocation' in navigator)
        ? 'Цей браузер не визначає місцезнаходження'
        : 'Місцезнаходження працює лише за захищеною адресою (https://) або на цьому комп’ютері (localhost)';
      toast(msg, 'error');
      onLocate?.(null, msg);
      return;
    }
    first = true;
    btn.setAttribute('aria-pressed', 'true');
    btn.classList.add('active', 'busy');
    watchId = navigator.geolocation.watchPosition(
      (p) => {
        btn.classList.remove('busy');
        const fix: GeoFix = { lat: p.coords.latitude, lon: p.coords.longitude, accuracy: Math.round(p.coords.accuracy) };
        const ll: L.LatLngTuple = [fix.lat, fix.lon];
        if (!dot) {
          ring = L.circle(ll, { radius: fix.accuracy, color: '#1a73e8', weight: 1, fillColor: '#1a73e8', fillOpacity: 0.12, interactive: false }).addTo(map);
          dot = L.circleMarker(ll, { radius: 8, color: '#ffffff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1, className: 'me-dot' }).bindTooltip('Ви тут').addTo(map);
        } else {
          dot.setLatLng(ll);
          ring!.setLatLng(ll).setRadius(fix.accuracy);
        }
        if (first) {
          first = false;
          map.setView(ll, Math.max(map.getZoom(), 16), { animate: false });
        }
        onLocate?.(fix);
      },
      (e) => {
        // після першої точки тимчасові збої (нерухомий пристрій, слабкий сигнал) не вимикають стеження
        if (dot && e.code !== 1) return;
        fail(e.code === 1 ? 'Доступ до місцезнаходження заборонено — дозвольте його в налаштуваннях браузера' : 'Не вдалося визначити місце — спробуйте на відкритій місцевості');
      },
      // без timeout: браузер надсилає нове місце, лише коли воно змінилося; на першу точку чекаємо самі
      { enableHighAccuracy: true, maximumAge: 5000 }
    );
    clearTimeout(firstTimer);
    firstTimer = setTimeout(() => {
      if (watchId !== null && !dot) fail('Не вдалося визначити місце за 30 секунд — спробуйте на відкритій місцевості');
    }, 30_000);
  };
  const Locate = L.Control.extend({
    options: { position: 'topleft' },
    onAdd() {
      btn = L.DomUtil.create('button', 'leaflet-bar map-locate') as HTMLButtonElement;
      btn.type = 'button';
      btn.title = 'Де я';
      btn.setAttribute('aria-label', 'Показати моє місцезнаходження');
      btn.setAttribute('aria-pressed', 'false');
      btn.innerHTML = LOCATE_SVG;
      L.DomEvent.disableClickPropagation(btn);
      L.DomEvent.on(btn, 'click', (ev) => {
        L.DomEvent.preventDefault(ev);
        if (watchId !== null) {
          stop();
          onLocate?.(null);
        } else start();
      });
      return btn;
    }
  });
  new Locate().addTo(map);
  map.on('unload', stop);
}

function toLatLngs(p: Polygon): L.LatLngExpression[][] {
  return p.coordinates.map((ring) => ring.map(([lon, lat]) => [lat, lon] as L.LatLngTuple));
}

export function FieldsMap({ features, height = 'normal', label, onSelect }: { features: MapFeature[]; height?: 'normal' | 'tall'; label: string; onSelect?: (id: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const groupRef = useRef<L.FeatureGroup | null>(null);
  const [me, setMe] = useState<{ fix: GeoFix | null; error?: string } | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    const { map } = createMap(ref.current, { onLocate: (fix, error) => setMe(fix || error ? { fix, error } : null) });
    mapRef.current = map;
    groupRef.current = L.featureGroup().addTo(map);
    const ro = new ResizeObserver(() => {
      if (mapRef.current) mapRef.current.invalidateSize();
    });
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      mapRef.current = null;
      map.remove();
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const group = groupRef.current;
    if (!map || !group) return;
    group.clearLayers();
    for (const f of features) {
      const color = f.color ?? COLORS.field;
      let layer: L.Layer | null = null;
      if (f.boundary) {
        layer = L.polygon(toLatLngs(f.boundary), { color, weight: 3, fillOpacity: 0.18, dashArray: f.dashed ? '6 6' : undefined });
      } else if (f.point) {
        layer = L.circleMarker([f.point[1], f.point[0]], { radius: 9, color, weight: 3, fillOpacity: 0.35, dashArray: f.dashed ? '4 4' : undefined });
      }
      if (!layer) continue;
      const html = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = f.name;
      html.appendChild(strong);
      if (f.label) {
        const d = document.createElement('div');
        d.textContent = f.label;
        html.appendChild(d);
      }
      if (f.href) {
        const a = document.createElement('a');
        a.href = f.href;
        a.textContent = 'Відкрити поле →';
        html.appendChild(a);
        const c = featureCenter(f);
        if (c && !PREVIEW) {
          const r = document.createElement('a');
          r.href = routeUrl(c[1], c[0]);
          r.target = '_blank';
          r.rel = 'noopener noreferrer external';
          r.className = 'popup-route';
          r.textContent = 'Маршрут у Google Maps ↗';
          html.appendChild(r);
        }
      }
      (layer as L.Path).bindPopup(html);
      (layer as L.Path).bindTooltip(textNode(f.name), { direction: 'center', permanent: false });
      if (onSelect) layer.on('click', () => onSelect(f.id));
      group.addLayer(layer);
    }
    const b = group.getBounds();
    if (b.isValid()) map.fitBounds(b.pad(0.15), { maxZoom: 16, animate: false });
  }, [features]);

  return (
    <div>
      <div class="map-wrap">
        <div ref={ref} class={`map ${height === 'tall' ? 'tall' : ''}`} role="region" aria-label={label} />
        <p class="small map-me" aria-live="polite">{me && <WhereAmI fix={me.fix} error={me.error} features={features} />}</p>
      </div>
      <div class="map-legend" aria-label="Легенда карти">
        {LEGEND.filter((l) => l.color === COLORS.field || features.some((f) => (f.color ?? COLORS.field) === l.color)).map((l) => (
          <span><i class="swatch" style={l.dashed ? `border-color:${l.color};border-style:dashed` : `border-color:${l.color};background:${l.color}33`} /> {l.text}</span>
        ))}
      </div>
    </div>
  );
}

export const MAP_COLORS = COLORS;

function featureCenter(f: MapFeature): Position | null {
  if (f.boundary) return polygonCentroid(f.boundary);
  return f.point ?? null;
}

const fmtDistance = (m: number) => (m < 1000 ? `${Math.round(m / 10) * 10} м` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0).replace('.', ',')} км`);

/** Де я відносно полів: на якому полі стою, або найближче поле й відстань до нього. */
function WhereAmI({ fix, error, features }: { fix: GeoFix | null; error?: string; features: MapFeature[] }) {
  if (!fix) return error ? <>{error}</> : null;
  const pt: Position = [fix.lon, fix.lat];
  const acc = `точність ±${fix.accuracy} м${fix.accuracy > 100 ? ' — низька, вийдіть на відкрите місце' : ''}`;
  const inside = features.find((f) => f.boundary && pointInPolygon(pt, f.boundary));
  if (inside) return <><Icon name="location" size={16} /> Ви на полі {inside.href ? <a href={inside.href}>{inside.name}</a> : <strong>{inside.name}</strong>} · {acc}</>;
  let best: { f: MapFeature; d: number } | null = null;
  for (const f of features) {
    const c = featureCenter(f);
    if (!c || !f.href) continue;
    const d = distanceM(pt, c);
    if (!best || d < best.d) best = { f, d };
  }
  if (best) return <><Icon name="location" size={16} /> Ви поза полями · найближче — <a href={best.f.href}>{best.f.name}</a>, ≈ {fmtDistance(best.d)} · {acc}</>;
  return <><Icon name="location" size={16} /> Ви тут · {acc}</>;
}

export interface DrawResult {
  polygon: Polygon | null;
  areaHa: number | null;
  selfIntersects: boolean;
  source: 'drawn' | 'gps';
  accuracy: number | null;
}

/** Малювання меж: дотик додає точку, точки можна перетягувати, GPS додає поточну позицію. */
export function DrawMap({ initial, onChange, context }: { initial?: Polygon | null; onChange: (r: DrawResult) => void; context?: MapFeature[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const contextRef = useRef<L.FeatureGroup | null>(null);
  const fittedRef = useRef(false);
  const [points, setPoints] = useState<Position[]>(() => (initial ? initial.coordinates[0].slice(0, -1) : []));
  const [source, setSource] = useState<'drawn' | 'gps'>('drawn');
  const [gpsBusy, setGpsBusy] = useState(false);
  const [gpsMsg, setGpsMsg] = useState<string | null>(null);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const pointsRef = useRef(points);
  pointsRef.current = points;

  useEffect(() => {
    if (!ref.current) return;
    const { map } = createMap(ref.current);
    mapRef.current = map;
    contextRef.current = L.featureGroup().addTo(map);
    layerRef.current = L.layerGroup().addTo(map);
    if (initial) {
      map.fitBounds(L.polygon(toLatLngs(initial)).getBounds().pad(0.3), { animate: false });
      fittedRef.current = true;
    }
    map.on('click', (e: L.LeafletMouseEvent) => {
      setPoints((p) => [...p, [Math.round(e.latlng.lng * 1e7) / 1e7, Math.round(e.latlng.lat * 1e7) / 1e7]]);
    });
    const ro = new ResizeObserver(() => mapRef.current?.invalidateSize());
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      mapRef.current = null;
      map.remove();
    };
  }, []);

  // сусідні поля — сірим контуром; поки нічого не намальовано, мапа показує їх (список приходить асинхронно)
  useEffect(() => {
    const map = mapRef.current;
    const g = contextRef.current;
    if (!map || !g) return;
    g.clearLayers();
    for (const f of context ?? []) if (f.boundary) L.polygon(toLatLngs(f.boundary), { color: '#5d665a', weight: 1.5, fillOpacity: 0.05, interactive: false }).addTo(g);
    if (!fittedRef.current && !pointsRef.current.length && g.getBounds().isValid()) {
      map.fitBounds(g.getBounds().pad(0.2), { animate: false });
      fittedRef.current = true;
    }
  }, [context]);

  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    layer.clearLayers();
    const latlngs = points.map(([lon, lat]) => [lat, lon] as L.LatLngTuple);
    if (points.length >= 3) L.polygon(latlngs, { color: COLORS.selected, weight: 3, fillOpacity: 0.2 }).addTo(layer);
    else if (points.length === 2) L.polyline(latlngs, { color: COLORS.selected, weight: 3 }).addTo(layer);
    points.forEach(([lon, lat], i) => {
      const m = L.marker([lat, lon], {
        draggable: true,
        keyboard: true,
        title: `Точка ${i + 1}`,
        alt: `Точка межі ${i + 1}`,
        icon: L.divIcon({ className: 'draw-vertex', html: '', iconSize: [18, 18], iconAnchor: [9, 9] })
      });
      m.on('dragend', () => {
        const ll = m.getLatLng();
        setPoints((p) => p.map((pt, j) => (j === i ? [Math.round(ll.lng * 1e7) / 1e7, Math.round(ll.lat * 1e7) / 1e7] : pt)));
      });
      m.addTo(layer);
    });
    let polygon: Polygon | null = null;
    let area: number | null = null;
    let selfX = false;
    if (points.length >= 3) {
      const ring = closeRing(points);
      polygon = { type: 'Polygon', coordinates: [ring] };
      selfX = ringSelfIntersects(ring);
      area = selfX ? null : polygonAreaHa(polygon);
    }
    onChange({ polygon, areaHa: area, selfIntersects: selfX, source, accuracy });
  }, [points, source, accuracy]);

  const addGps = async () => {
    setGpsBusy(true);
    setGpsMsg(null);
    try {
      const fix = await getPosition();
      setPoints((p) => [...p, [Math.round(fix.lon * 1e7) / 1e7, Math.round(fix.lat * 1e7) / 1e7]]);
      setSource('gps');
      setAccuracy((a) => Math.max(a ?? 0, fix.accuracy));
      mapRef.current?.setView([fix.lat, fix.lon], Math.max(mapRef.current.getZoom(), 16), { animate: false });
      setGpsMsg(`Додано точку з точністю ±${fix.accuracy} м. Пройдіть до наступного кута поля.`);
    } catch (e) {
      setGpsMsg((e as Error).message);
    } finally {
      setGpsBusy(false);
    }
  };

  return (
    <div>
      <p class="hint muted" id="draw-help">
        Торкніться карти, щоб додати кути поля по черзі (щонайменше 3). Точки можна перетягувати. У полі — обходьте межу й натискайте «Додати мою позицію» на кожному куті.
      </p>
      <div ref={ref} class="map tall" role="region" aria-label="Карта для малювання меж поля" aria-describedby="draw-help" />
      <div class="row" style="margin-top:8px">
        <Button small icon="back" disabled={!points.length} onClick={() => setPoints((p) => p.slice(0, -1))}>Скасувати точку</Button>
        <Button small icon="trash" disabled={!points.length} onClick={() => { setPoints([]); setAccuracy(null); setSource('drawn'); }}>Очистити</Button>
        <Button small icon="flag" busy={gpsBusy} onClick={addGps}>Додати мою позицію (GPS)</Button>
      </div>
      <p class="small" aria-live="polite">
        <Icon name="map" size={16} /> Точок: {points.length}
        {gpsMsg && <span> · {gpsMsg}</span>}
      </p>
    </div>
  );
}

/** Вибір точки на карті (геоточка спостереження, зона проблеми). */
export function PointPicker({ value, onChange, context, start }: { value: Position | null; onChange: (p: Position | null) => void; context?: Polygon | null; start?: { lat: number; lon: number } | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerRef = useRef<L.CircleMarker | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    const { map } = createMap(ref.current);
    mapRef.current = map;
    if (context) {
      const poly = L.polygon(toLatLngs(context), { color: COLORS.field, weight: 2, fillOpacity: 0.1 }).addTo(map);
      map.fitBounds(poly.getBounds().pad(0.2), { animate: false });
    } else if (value) map.setView([value[1], value[0]], 15, { animate: false });
    else if (start) map.setView([start.lat, start.lon], 14, { animate: false });
    map.on('click', (e: L.LeafletMouseEvent) => onChange([Math.round(e.latlng.lng * 1e6) / 1e6, Math.round(e.latlng.lat * 1e6) / 1e6]));
    return () => {
      mapRef.current = null;
      map.remove();
    };
  }, []);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    markerRef.current?.remove();
    markerRef.current = null;
    if (value) markerRef.current = L.circleMarker([value[1], value[0]], { radius: 10, color: COLORS.selected, weight: 3, fillOpacity: 0.4 }).addTo(map);
  }, [value]);
  const [busy, setBusy] = useState(false);
  const here = async () => {
    setBusy(true);
    try {
      const fix = await getPosition();
      onChange([Math.round(fix.lon * 1e6) / 1e6, Math.round(fix.lat * 1e6) / 1e6]);
      mapRef.current?.setView([fix.lat, fix.lon], Math.max(mapRef.current.getZoom(), 17), { animate: false });
      toast(`Позначено ваше місце (точність ±${fix.accuracy} м)`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div ref={ref} class="map" style="height:260px" role="region" aria-label="Карта для вибору точки" />
      <Button small icon="location" busy={busy} onClick={here} style="margin-top:8px">Позначити моє місце</Button>
    </div>
  );
}

export interface RoutePoint {
  id: string;
  label: string;
  lat: number;
  lon: number;
  state?: 'pending' | 'visited' | 'skipped';
}

/** Маршрут огляду: межі поля й контрольні точки з номерами; у редакторі клік додає точку. */
export function RoutePointsMap({ boundary, points, onAdd, me }: { boundary: Polygon | null; points: RoutePoint[]; onAdd?: (p: { lat: number; lon: number }) => void; me?: { lat: number; lon: number } | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const fitted = useRef(false);
  const addRef = useRef(onAdd);
  addRef.current = onAdd;
  useEffect(() => {
    if (!ref.current) return;
    const { map } = createMap(ref.current);
    mapRef.current = map;
    layerRef.current = L.layerGroup().addTo(map);
    if (boundary) {
      const poly = L.polygon(toLatLngs(boundary), { color: COLORS.field, weight: 2, fillOpacity: 0.08, interactive: false }).addTo(map);
      map.fitBounds(poly.getBounds().pad(0.15), { animate: false });
      fitted.current = true;
    }
    map.on('click', (e: L.LeafletMouseEvent) => addRef.current?.({ lat: Math.round(e.latlng.lat * 1e6) / 1e6, lon: Math.round(e.latlng.lng * 1e6) / 1e6 }));
    return () => {
      mapRef.current = null;
      map.remove();
    };
  }, []);
  useEffect(() => {
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!map || !layer) return;
    layer.clearLayers();
    const color = { pending: COLORS.selected, visited: COLORS.field, skipped: '#6b6b6b' } as const;
    for (const p of points) {
      const c = color[p.state ?? 'pending'];
      L.circleMarker([p.lat, p.lon], { radius: 11, color: c, weight: 3, fillColor: c, fillOpacity: p.state === 'visited' ? 0.6 : 0.2 })
        .bindTooltip(textNode(p.label), { permanent: true, direction: 'top', offset: [0, -10] })
        .addTo(layer);
    }
    if (me) L.circleMarker([me.lat, me.lon], { radius: 6, color: '#000', weight: 2, fillColor: '#fff', fillOpacity: 1 }).bindTooltip('Ви тут').addTo(layer);
    if (!fitted.current && points.length) {
      map.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lon] as L.LatLngTuple)).pad(0.3), { animate: false, maxZoom: 17 });
      fitted.current = true;
    }
  }, [points, me]);
  return (
    <div>
      <div ref={ref} class="map" role="region" aria-label={onAdd ? 'Карта маршруту: натисніть на поле, щоб додати точку' : 'Карта маршруту огляду'} />
      <div class="map-legend" aria-label="Легенда">
        <span><i class="swatch" style={`border-color:${COLORS.selected}`} /> Не пройдено</span>
        <span><i class="swatch" style={`border-color:${COLORS.field};background:${COLORS.field}99`} /> Відвідано</span>
        <span><i class="swatch" style="border-color:#6b6b6b" /> Пропущено</span>
      </div>
    </div>
  );
}
