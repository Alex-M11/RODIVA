// Підкладка Google Maps у картах RODIVA (Leaflet + Google Map Tiles API).
// Чому так, а не Maps JavaScript API: плитки — це лише зображення й два запити до API, тож сувора CSP лишається
// без чужих скриптів і 'unsafe-eval'; уся логіка мапи (межі, малювання, маршрути, офлайн) працює однаково
// з Google і з безкоштовною мапою; безкоштовний обсяг Map Tiles API — 100 000 плиток на місяць.
// Правила Google: показуємо «Google Maps» і рядок авторських прав з /tile/v1/viewport; плитки не зберігаємо
// в кеші застосунку (service worker їх не перехоплює), браузер кешує їх сам за заголовками Cache-Control.
import * as L from 'leaflet';
import { getCached } from './api.js';
import { createStore } from './store.js';
import { PREVIEW, STANDALONE } from './standalone.js';

export interface MapsConfig {
  provider: 'google' | 'free';
  google_key: string | null;
  reason: 'standalone' | 'no_key' | 'offline' | null;
}

const FREE = (reason: MapsConfig['reason']): MapsConfig => ({ provider: 'free', google_key: null, reason });

export const mapsConfigStore = createStore<MapsConfig | null>(null);
let loading: Promise<MapsConfig> | null = null;

/** Налаштування мапи з сервера (після входу). Без мережі — останні збережені; без них — безкоштовна мапа. */
export function loadMapsConfig(force = false): Promise<MapsConfig> {
  if (STANDALONE || PREVIEW) {
    const c = FREE('standalone');
    mapsConfigStore.set(c);
    return Promise.resolve(c);
  }
  if (force || !loading) {
    loading = getCached<MapsConfig>('/api/v1/maps/config')
      .then((r) => r.data)
      .catch(() => FREE('offline'))
      .then((c) => {
        mapsConfigStore.set(c);
        return c;
      });
  }
  return loading;
}

export type GoogleKind = 'roadmap' | 'hybrid';

export class GoogleMapsError extends Error {
  constructor(message: string, readonly status: number, readonly detail: string | null) {
    super(message);
  }
}

const API = 'https://tile.googleapis.com';
const REQ: RequestInit = { credentials: 'omit', referrerPolicy: 'strict-origin-when-cross-origin', cache: 'no-store' };

function explain(status: number, detail: string | null): string {
  const d = (detail ?? '').toLowerCase();
  if (status === 0) return 'немає зв’язку з Google Maps';
  if (d.includes('not valid') || d.includes('invalid')) return 'ключ недійсний — перевірте, чи скопійовано його повністю';
  if (d.includes('billing')) return 'у проєкті Google Cloud не підключено платіжний рахунок (без нього Google не видає мапу, навіть у безкоштовному обсязі)';
  if (d.includes('not been used') || d.includes('disabled') || d.includes('not enabled')) return 'у проєкті Google Cloud не ввімкнено Map Tiles API';
  if (d.includes('referer') || d.includes('referrer') || d.includes('blocked')) return 'ключ не дозволяє цю адресу сайту — додайте її в обмеженнях ключа';
  if (status === 429) return 'вичерпано ліміт запитів Google Maps';
  if (status === 403) return 'Google відмовив у доступі для цього ключа';
  return `Google Maps відповіли помилкою ${status}`;
}

const sessions = new Map<string, Promise<string>>();
const storeKey = (key: string, kind: GoogleKind, hd: boolean) => `rodiva:gmaps:${kind}:${hd ? 2 : 1}:${key.slice(-10)}`;
const hiDpi = () => typeof window !== 'undefined' && window.devicePixelRatio >= 1.5;

/** Сесія плиток (діє ~2 тижні): зберігаємо токен сесії, щоб не створювати нову під час кожного відкриття мапи. */
export function googleSession(key: string, kind: GoogleKind, opts: { fresh?: boolean } = {}): Promise<string> {
  const hd = hiDpi();
  const id = storeKey(key, kind, hd);
  if (!opts.fresh) {
    try {
      const saved = JSON.parse(localStorage.getItem(id) ?? 'null') as { session: string; expiry: number } | null;
      if (saved && saved.expiry * 1000 > Date.now() + 3600_000) return Promise.resolve(saved.session);
    } catch {
      /* сховище недоступне — просто створимо сесію */
    }
  }
  if (opts.fresh) sessions.delete(id);
  if (!sessions.has(id)) {
    const body: Record<string, unknown> =
      kind === 'roadmap'
        ? { mapType: 'roadmap', language: 'uk-UA', region: 'UA' }
        : { mapType: 'satellite', language: 'uk-UA', region: 'UA', layerTypes: ['layerRoadmap'] };
    if (hd) Object.assign(body, { scale: 'scaleFactor2x', highDpi: true });
    const p = (async () => {
      let res: Response;
      try {
        res = await fetch(`${API}/v1/createSession?key=${encodeURIComponent(key)}`, { ...REQ, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      } catch {
        throw new GoogleMapsError(explain(0, null), 0, null);
      }
      const j = (await res.json().catch(() => null)) as { session?: string; expiry?: string; error?: { message?: string; status?: string } } | null;
      if (!res.ok || !j?.session) {
        const detail = j?.error ? `${j.error.status ?? ''} ${j.error.message ?? ''}`.trim() : null;
        throw new GoogleMapsError(explain(res.status, detail), res.status, detail);
      }
      try {
        localStorage.setItem(id, JSON.stringify({ session: j.session, expiry: Number(j.expiry) || Math.floor(Date.now() / 1000) + 86400 }));
      } catch {
        /* не збереглося — наступного разу створимо ще одну */
      }
      return j.session;
    })();
    p.catch(() => sessions.delete(id));
    sessions.set(id, p);
  }
  return sessions.get(id)!;
}

/** Перевірка ключа з цього браузера (для сторінки налаштувань): так само, як його використовуватиме мапа. */
export async function checkGoogleKey(key: string): Promise<{ ok: true } | { ok: false; message: string; detail: string | null }> {
  try {
    await googleSession(key, 'roadmap', { fresh: true });
    return { ok: true };
  } catch (e) {
    const g = e as GoogleMapsError;
    return { ok: false, message: g.message, detail: g.detail ?? null };
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const clampLat = (x: number) => Math.max(-89.9, Math.min(89.9, x));
const wrapLon = (x: number) => ((((x + 180) % 360) + 360) % 360) - 180;

/**
 * Базовий шар Google для Leaflet. Сесія створюється, коли шар уперше показують; атрибуція — «Google Maps» і
 * авторські права для поточної ділянки. Якщо Google відмовив — викликається onFail (карта перемикається на безкоштовну).
 */
export function googleBaseLayer(key: string, kind: GoogleKind, onFail: (layer: L.Layer, e: GoogleMapsError) => void): L.LayerGroup {
  const group = L.layerGroup();
  let tiles: L.TileLayer | null = null;
  let session: string | null = null;
  let map: L.Map | null = null;
  let attribution = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let errors = 0;
  let renewed = false;

  const setAttribution = (text: string) => {
    const ctl = map?.attributionControl;
    if (!ctl) return;
    if (attribution) ctl.removeAttribution(attribution);
    attribution = `<span aria-label="Google Maps">${esc(text)}</span>`;
    ctl.addAttribution(attribution);
  };

  const refreshCopyright = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!map || !session) return;
      const b = map.getBounds();
      const q = new URLSearchParams({
        session,
        key,
        zoom: String(Math.round(map.getZoom())),
        north: String(clampLat(b.getNorth())),
        south: String(clampLat(b.getSouth())),
        east: String(wrapLon(b.getEast())),
        west: String(wrapLon(b.getWest()))
      });
      try {
        const r = await fetch(`${API}/tile/v1/viewport?${q}`, REQ);
        if (!r.ok) return;
        const j = (await r.json()) as { copyright?: string };
        if (map) setAttribution(`Google Maps${j.copyright ? ` · ${j.copyright}` : ''}`);
      } catch {
        /* без мережі лишаємо «Google Maps» */
      }
    }, 400);
  };

  const start = async (fresh = false) => {
    try {
      session = await googleSession(key, kind, { fresh });
    } catch (e) {
      onFail(group, e as GoogleMapsError);
      return;
    }
    if (!map) return;
    const url = `${API}/v1/2dtiles/{z}/{x}/{y}?session=${encodeURIComponent(session)}&key=${encodeURIComponent(key)}`;
    if (tiles) {
      tiles.setUrl(url);
    } else {
      tiles = L.tileLayer(url, { maxZoom: 21, maxNativeZoom: kind === 'roadmap' ? 21 : 19, referrerPolicy: 'strict-origin-when-cross-origin', className: 'google-tiles' } as L.TileLayerOptions);
      tiles.on('tileload', () => (errors = 0));
      tiles.on('tileerror', () => {
        errors++;
        if (errors < 6) return;
        errors = 0;
        // сесія могла закінчитися — одна спроба нової, далі безкоштовна мапа
        if (!renewed) {
          renewed = true;
          void start(true);
        } else onFail(group, new GoogleMapsError('плитки Google Maps не завантажуються', 0, null));
      });
      group.addLayer(tiles);
    }
    refreshCopyright();
  };

  group.on('add', () => {
    map = (group as unknown as { _map: L.Map })._map;
    setAttribution('Google Maps');
    map.on('moveend', refreshCopyright);
    if (!tiles || !session) void start();
    else refreshCopyright();
  });
  group.on('remove', () => {
    clearTimeout(timer);
    map?.off('moveend', refreshCopyright);
    if (attribution) map?.attributionControl?.removeAttribution(attribution);
    attribution = '';
    map = null;
  });
  return group;
}

/** Посилання «Маршрут» у Google Maps (без ключа): на телефоні відкриває застосунок з навігацією. */
export function routeUrl(lat: number, lon: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat.toFixed(6)},${lon.toFixed(6)}&travelmode=driving`;
}
