// Налаштування інтерфейсу й доступності (зберігаються на пристрої): тема, польовий режим,
// розмір тексту, контраст, читабельний шрифт, підкреслення посилань, менше анімації.
import { createStore } from './store.js';

export interface Prefs {
  theme: 'system' | 'light' | 'dark';
  fieldMode: boolean;
  textSize: 'md' | 'lg' | 'xl';
  highContrast: boolean;
  readableFont: boolean;
  underlineLinks: boolean;
  reduceMotion: boolean;
  /** auto — Google: супутник, якщо адміністратор підключив Google Maps, інакше схема OpenStreetMap */
  mapLayer: 'auto' | 'scheme' | 'satellite' | 'google-hybrid' | 'google-roadmap';
}

const DEFAULTS: Prefs = {
  theme: 'system',
  fieldMode: false,
  textSize: 'md',
  highContrast: false,
  readableFont: false,
  underlineLinks: false,
  reduceMotion: false,
  mapLayer: 'auto'
};

function load(): Prefs {
  try {
    const raw = localStorage.getItem('rodiva:prefs');
    return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
  } catch {
    return { ...DEFAULTS };
  }
}

// load() сам перехоплює заборонене сховище (навіть `typeof localStorage` кидає помилку в ізольованому iframe)
export const prefsStore = createStore<Prefs>(typeof window === 'undefined' ? DEFAULTS : load());

// Тема, яку виставив сайт-хост (сторінку вбудовано, і в нього вибрано світлу чи темну) — для «як у системі»
const hostTheme = typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-theme');

export function applyPrefs(p: Prefs): void {
  const el = document.documentElement;
  if (p.theme === 'system') {
    if (hostTheme === 'light' || hostTheme === 'dark') el.setAttribute('data-theme', hostTheme);
    else el.removeAttribute('data-theme');
  } else el.setAttribute('data-theme', p.theme);
  el.setAttribute('data-field-mode', p.fieldMode ? 'on' : 'off');
  el.setAttribute('data-text-size', p.textSize);
  el.setAttribute('data-high-contrast', p.highContrast ? 'on' : 'off');
  el.setAttribute('data-readable-font', p.readableFont ? 'on' : 'off');
  el.setAttribute('data-underline-links', p.underlineLinks ? 'on' : 'off');
  el.setAttribute('data-reduce-motion', p.reduceMotion ? 'on' : 'off');
}

export function setPrefs(patch: Partial<Prefs>): void {
  const next = { ...prefsStore.get(), ...patch };
  prefsStore.set(next);
  try {
    localStorage.setItem('rodiva:prefs', JSON.stringify(next));
  } catch {
    /* приватний режим браузера */
  }
  applyPrefs(next);
}

export function resetPrefs(): void {
  setPrefs({ ...DEFAULTS });
}
