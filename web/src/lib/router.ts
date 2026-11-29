// Простий маршрутизатор на History API з анонсом зміни сторінки для програм зчитування з екрана.
// В автономній версії (index.html, відкритий як файл) адреса сторінки — у хеші: index.html#/fields?tab=…
import { useEffect, useState } from 'preact/hooks';
import { createStore } from './store.js';
import { STANDALONE } from './standalone.js';

const HASH_MODE = STANDALONE;

export interface Loc {
  path: string;
  search: string;
  query: URLSearchParams;
}

/** «#якір» у внутрішньому посиланні (/settings#password) — не частина маршруту, а місце на сторінці. */
function splitAnchor(to: string): [string, string | null] {
  const i = to.indexOf('#');
  return i < 0 ? [to, null] : [to.slice(0, i), decodeURIComponent(to.slice(i + 1)) || null];
}

function parse(to: string): Loc {
  const [route] = splitAnchor(to);
  const i = route.indexOf('?');
  const path = i < 0 ? route : route.slice(0, i);
  const search = i < 0 ? '' : route.slice(i);
  return { path: path.startsWith('/') ? path : `/${path}`, search, query: new URLSearchParams(search) };
}

/** Прокрутити до блоку з якоря, щойно сторінка його покаже (дані сторінки можуть ще завантажуватися). */
function scrollToAnchor(id: string | null): void {
  if (!id || typeof document === 'undefined') return;
  const started = Date.now();
  const tick = () => {
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ block: 'start' });
      const focusable = el.querySelector<HTMLElement>('input, select, textarea, button');
      focusable?.focus({ preventScroll: true });
      return;
    }
    if (Date.now() - started < 3000) setTimeout(tick, 50);
  };
  setTimeout(tick, 0);
}

// Остання сторінка, на яку перейшов застосунок: якщо вбудоване вікно не дає змінити адресу, навігація
// все одно працює (адреса браузера тоді просто не оновлюється). Кнопки «Назад»/зміна хешу скидають її.
let memo: Loc | null = null;

function current(): Loc {
  return memo ?? fromUrl();
}

function fromUrl(): Loc {
  if (HASH_MODE) return parse(location.hash.replace(/^#/, '') || '/');
  return { path: location.pathname, search: location.search, query: new URLSearchParams(location.search) };
}

/**
 * Адреса для історії браузера: шлях застосунку → URL (у автономній версії — хеш). Хеш додається до повної адреси
 * документа: сторінка, вбудована як srcdoc чи blob:, має іншу «базову» адресу, і відносний URL туди не підходить.
 */
export function hrefFor(to: string): string {
  return HASH_MODE ? `${location.href.split('#')[0]}#${to}` : to;
}

/** Змінити адресу без перезавантаження; якщо вбудоване вікно забороняє History API — лише хеш. */
function setUrl(to: string, replace: boolean): void {
  try {
    if (replace) history.replaceState(null, '', hrefFor(to));
    else history.pushState(null, '', hrefFor(to));
  } catch {
    if (!HASH_MODE) throw new Error('Навігація недоступна');
    // лише сеттер хешу: location.replace('#…') у srcdoc розв'язався б від адреси батьківської сторінки
    try {
      location.hash = to;
    } catch {
      /* адреса лишається як є — застосунок усе одно показує потрібну сторінку */
    }
  }
}

export const locationStore = createStore<Loc>(typeof location === 'undefined' ? { path: '/', search: '', query: new URLSearchParams() } : current());

type Guard = () => boolean | Promise<boolean>;
let guard: Guard | null = null;
/** Попередження про незбережені зміни: false (або Promise<false>) — перехід скасовано. */
export function setNavigationGuard(fn: Guard | null): void {
  guard = fn;
}

export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  if (guard) {
    const g = guard;
    const r = g();
    if (r instanceof Promise) {
      void r.then((ok) => {
        if (ok && guard === g) {
          guard = null;
          go(to, opts);
        }
      });
      return;
    }
    if (!r) return;
  }
  guard = null;
  go(to, opts);
}

function go(to: string, opts: { replace?: boolean }): void {
  setUrl(to, Boolean(opts.replace));
  locationStore.set(memo = parse(to));
  window.scrollTo(0, 0);
  scrollToAnchor(splitAnchor(to)[1]);
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    memo = null;
    locationStore.set(current());
  });
  if (HASH_MODE) {
    window.addEventListener('hashchange', () => {
      memo = null;
      locationStore.set(current());
    });
  }
  // відкрито адресу з якорем (#/settings#password або /settings#password)
  scrollToAnchor(HASH_MODE ? splitAnchor(location.hash.replace(/^#/, ''))[1] : location.hash.replace(/^#/, '') || null);
  // делеговане перехоплення внутрішніх посилань
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element)?.closest?.('a');
    if (!a || a.hasAttribute('download') || a.getAttribute('rel') === 'external') return;
    let href = a.getAttribute('href');
    // автономна версія: внутрішні посилання мають вигляд #/шлях
    if (HASH_MODE && href?.startsWith('#/')) href = href.slice(1);
    if (!href || !href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) return;
    // нова вкладка в автономній версії призупинила б цю (дані — в одній вкладці), тож відкриваємо тут
    if (a.target && !HASH_MODE) return;
    e.preventDefault();
    navigate(href);
  });
}

export function useLocation(): Loc {
  const [loc, setLoc] = useState(locationStore.get());
  useEffect(() => locationStore.subscribe(setLoc), []);
  return loc;
}

export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/').filter(Boolean);
  const s = path.split('/').filter(Boolean);
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}

export function setQuery(key: string, value: string | null): void {
  const cur = current();
  const q = new URLSearchParams(cur.search);
  if (value === null) q.delete(key);
  else q.set(key, value);
  const qs = q.toString();
  const to = cur.path + (qs ? `?${qs}` : '');
  setUrl(to, true);
  locationStore.set(memo = parse(to));
}
