// RODIVA для Android та iOS: автономна версія (index.html) у застосунку Capacitor. Цей скрипт підключається
// перед кодом RODIVA (apps/scripts/prepare-web.mjs) і замінює те, чого WebView телефона не вміє або вміє
// інакше, ніж браузер:
//  - завантаження файлів (<a download>, blob:) → системне «Зберегти як» / «Поділитися»;
//  - перегляд файлу в новому вікні (фото, звіт) → програма телефона (галерея, Quick Look);
//  - зовнішні посилання (джерела, «Маршрут до поля» в Google Maps) → браузер або програма мап;
//  - window.print() → системний друк сторінки;
//  - GPS («Де я», «Я на полі») → нативна геолокація з дозволом телефона;
//  - «Прослухати» на Android (у WebView немає speechSynthesis) → синтез мовлення телефона;
//  - кнопка «Назад» Android і збереження даних, коли застосунок згортають;
//  - робота зі спільним сервером RODIVA коледжу замість бази на телефоні (запити /api/… — нативним HTTP).
// Код RODIVA лише бачить прапорець window.__RODIVA_APP__ (тексти «Дані на цьому пристрої»).

interface PluginListener {
  remove(): Promise<void>;
}

interface CapacitorGlobal {
  isNativePlatform(): boolean;
  getPlatform(): string;
  registerPlugin<T>(name: string): T;
}

interface FileArgs {
  name: string;
  mimeType: string;
  data: string;
}

interface RodivaNativePlugin {
  print(o: { name: string }): Promise<void>;
  saveFile(o: FileArgs): Promise<{ saved: boolean; shared?: boolean }>;
  openFile(o: FileArgs): Promise<void>;
  openUrl(o: { url: string }): Promise<void>;
  speak(o: { text: string; lang: string; rate: number }): Promise<{ interrupted: boolean }>;
  stopSpeaking(): Promise<void>;
  getSpeechLanguages(): Promise<{ languages: string[] }>;
  httpRequest(o: { url: string; method: string; headers: Record<string, string>; body?: string; timeout?: number }): Promise<{ status: number; headers: Record<string, string | string[]>; body: string }>;
}

interface AppPlugin {
  addListener(ev: 'backButton', cb: (e: { canGoBack: boolean }) => void): Promise<PluginListener>;
  addListener(ev: 'pause' | 'resume', cb: () => void): Promise<PluginListener>;
  minimizeApp(): Promise<void>;
}

interface NativePosition {
  coords: { latitude: number; longitude: number; accuracy: number; altitude: number | null; altitudeAccuracy?: number | null; heading: number | null; speed: number | null };
  timestamp: number;
}

interface GeolocationPlugin {
  getCurrentPosition(o: PositionOptions): Promise<NativePosition>;
  watchPosition(o: PositionOptions, cb: (p: NativePosition | null, err?: unknown) => void): Promise<string>;
  clearWatch(o: { id: string }): Promise<void>;
}

const w = window as unknown as {
  Capacitor?: CapacitorGlobal;
  __RODIVA_APP__?: string;
  __RODIVA_LOCAL__?: { save(): Promise<void> };
  __RODIVA_NATIVE__?: unknown;
  __RODIVA_REMOTE__?: unknown;
};

/** Адреса сервера коледжу, з яким працює застосунок (порожньо — база на телефоні). */
const SERVER_KEY = 'rodiva-server-url';
/** cookie сесії автономної версії (standalone/src/bridge.ts): локальна сесія не має потрапити на сервер і навпаки */
const COOKIE_KEY = 'rodiva-standalone-cookies';

const cap = w.Capacitor;
if (cap?.isNativePlatform()) install(cap);

function install(cap: CapacitorGlobal): void {
  const platform = cap.getPlatform();
  w.__RODIVA_APP__ = platform;
  document.documentElement.setAttribute('data-native', platform);
  const native = cap.registerPlugin<RodivaNativePlugin>('RodivaNative');
  const app = cap.registerPlugin<AppPlugin>('App');
  const geo = cap.registerPlugin<GeolocationPlugin>('Geolocation');

  installFiles(native);
  installLinks(native);
  window.print = () => {
    native.print({ name: document.title || 'RODIVA' }).catch((e) => notify(message(e), 'error'));
  };
  installGeolocation(geo);
  if (!('speechSynthesis' in window)) installSpeech(native);
  installServer(native, platform);

  // «Назад» на Android: назад у застосунку, а з головної — згорнути (дані збережено)
  void app.addListener('backButton', ({ canGoBack }) => {
    if (canGoBack) history.back();
    else void app.minimizeApp();
  });
  // застосунок згорнули — система може його закрити, тож зберігаємо дані одразу
  void app.addListener('pause', () => {
    void w.__RODIVA_LOCAL__?.save();
  });
}

// ── сервер коледжу ────────────────────────────────────────────────────────────
function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** «192.168.1.20:8443», «https://rodiva.example.org/» → «https://…» без шляху. */
function normalizeServer(input: string): string {
  let t = input.trim();
  if (!t) throw new Error('Вкажіть адресу сервера');
  if (!/^[a-z]+:\/\//i.test(t)) t = `https://${t}`;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw new Error('Це не схоже на адресу сервера. Приклад: https://192.168.1.20:8443');
  }
  if (u.protocol !== 'https:') throw new Error('Потрібна захищена адреса https://… (у мережі коледжу — з портом 8443)');
  return u.origin;
}

function readStored(): string | null {
  try {
    return localStorage.getItem(SERVER_KEY);
  } catch {
    return null;
  }
}

function installServer(native: RodivaNativePlugin, platform: string): void {
  const serverUrl = readStored();
  const request = async (base: string, o: { method: string; path: string; headers: Record<string, string>; body: Uint8Array | null }) => {
    const r = await native.httpRequest({ url: base + o.path, method: o.method, headers: o.headers, body: o.body ? toB64(o.body) : undefined, timeout: 30000 });
    return { status: r.status, headers: r.headers, body: fromB64(r.body) };
  };
  if (serverUrl) w.__RODIVA_REMOTE__ = { url: serverUrl, request: (o: Parameters<typeof request>[1]) => request(serverUrl, o) };

  const switchTo = (url: string | null) => {
    try {
      if (url) localStorage.setItem(SERVER_KEY, url);
      else localStorage.removeItem(SERVER_KEY);
      localStorage.removeItem(COOKIE_KEY);
    } catch {
      throw new Error('Застосунок не може зберегти налаштування на цьому телефоні');
    }
    location.replace(`${location.href.split('#')[0]}#/login`);
    location.reload();
  };

  w.__RODIVA_NATIVE__ = {
    platform,
    serverUrl,
    async connect(input: string) {
      const url = normalizeServer(input);
      let r;
      try {
        r = await request(url, { method: 'GET', path: '/api/v1/setup/status', headers: { accept: 'application/json' }, body: null });
      } catch (e) {
        throw new Error(
          `Сервер ${url} не відповідає (${message(e)}). Перевірте, що телефон у мережі коледжу, RODIVA на комп’ютері запущено файлом -LAN, а сертифікат RODIVA встановлено й дозволено (на iPhone: Параметри → Загальні → Про пристрій → Довіра сертифікатам).`
        );
      }
      let st: { needed?: boolean } | null = null;
      try {
        st = JSON.parse(new TextDecoder().decode(r.body));
      } catch {
        /* не JSON */
      }
      if (r.status !== 200 || !st || typeof st.needed !== 'boolean') throw new Error(`За адресою ${url} не сервер RODIVA (відповідь ${r.status}).`);
      if (st.needed) throw new Error('На сервері ще не пройдено перше налаштування. Відкрийте RODIVA на комп’ютері коледжу й завершіть його.');
      switchTo(url);
    },
    async disconnect() {
      switchTo(null);
    }
  };
}

// ── повідомлення RODIVA (те саме, що й у bridge.ts) ───────────────────────────
function notify(text: string, tone: 'info' | 'error' = 'info'): void {
  window.dispatchEvent(new CustomEvent('rodiva:notice', { detail: { text, tone } }));
}

function message(e: unknown): string {
  const m = (e as { message?: string } | null)?.message ?? String(e);
  return m || 'Невідома помилка';
}

// ── файли ─────────────────────────────────────────────────────────────────────
const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/calendar': 'ics',
  'application/json': 'json',
  'application/geo+json': 'geojson',
  'application/vnd.google-earth.kml+xml': 'kml',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg'
};

function fileName(name: string | null, mime: string): string {
  const base = mime.split(';')[0].trim().toLowerCase();
  if (name && name !== 'true' && /\.[a-z0-9]{2,5}$/i.test(name)) return name;
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  return `${name && name !== 'true' ? name : `RODIVA-${stamp}`}.${EXT[base] ?? 'bin'}`;
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('Не вдалося прочитати файл'));
    r.readAsDataURL(blob);
  });
}

let fileBusy = false;

/** Файл з адреси blob:/data: — зберегти (завантаження) або відкрити програмою телефона (перегляд). */
async function handleFile(native: RodivaNativePlugin, url: string, name: string | null, mode: 'save' | 'open'): Promise<void> {
  // подвійне натискання не відкриває два системні вікна
  if (fileBusy) return;
  fileBusy = true;
  try {
    const blob = await (await fetch(url)).blob();
    const args = { name: fileName(name, blob.type), mimeType: blob.type || 'application/octet-stream', data: await toBase64(blob) };
    if (mode === 'open') await native.openFile(args);
    else await native.saveFile(args);
  } catch (e) {
    notify(`Файл не збережено: ${message(e)}`, 'error');
  } finally {
    fileBusy = false;
  }
}

function installFiles(native: RodivaNativePlugin): void {
  // RODIVA зберігає файли тимчасовим посиланням <a download> і програмним click()
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    if (/^(blob|data):/.test(this.href)) {
      void handleFile(native, this.href, this.hasAttribute('download') ? this.getAttribute('download') : null, this.hasAttribute('download') ? 'save' : 'open');
      return;
    }
    click.call(this);
  };
  // і звичайним натисканням на такі посилання на сторінці
  document.addEventListener(
    'click',
    (e) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = (e.target as Element | null)?.closest?.('a');
      if (!a || !/^(blob|data):/.test(a.href)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void handleFile(native, a.href, a.hasAttribute('download') ? a.getAttribute('download') : null, a.hasAttribute('download') ? 'save' : 'open');
    },
    true
  );

  // Перегляд файлу «в новому вікні»: RODIVA відкриває порожнє вікно й потім ставить йому адресу blob:.
  // У застосунку вікон немає — повертаємо замінник, який передає файл програмі телефона.
  window.open = ((url?: string | URL, target?: string, features?: string) => {
    const href = url ? String(url) : '';
    if (!href || href === 'about:blank') return pendingWindow(native);
    if (/^(blob|data):/.test(href)) {
      void handleFile(native, href, null, 'open');
      return null;
    }
    let abs: URL;
    try {
      abs = new URL(href, location.href);
    } catch {
      return null;
    }
    if (abs.origin === location.origin && abs.pathname === location.pathname) {
      location.hash = abs.hash;
      return window;
    }
    openExternal(native, abs.href);
    void target;
    void features;
    return null;
  }) as typeof window.open;
}

function pendingWindow(native: RodivaNativePlugin): Window {
  const fake = {
    closed: false,
    opener: window,
    close() {
      fake.closed = true;
    },
    focus() {},
    blur() {},
    location: {
      get href() {
        return 'about:blank';
      },
      set href(v: string) {
        go(v);
      },
      assign: (v: string) => go(v),
      replace: (v: string) => go(v)
    }
  };
  function go(v: string): void {
    if (fake.closed) return;
    fake.closed = true;
    if (/^(blob|data):/.test(v)) void handleFile(native, v, null, 'open');
    else openExternal(native, v);
  }
  return fake as unknown as Window;
}

// ── зовнішні посилання ────────────────────────────────────────────────────────
/** Зовні — лише звичайні посилання: сайт, пошта, телефон, мапа, SMS (не intent:, file:, content: тощо). */
const EXTERNAL_SCHEMES = /^(https?|mailto|tel|geo|sms):/i;

function openExternal(native: RodivaNativePlugin, url: string): void {
  if (!EXTERNAL_SCHEMES.test(url)) {
    notify('Це посилання RODIVA не відкриває', 'error');
    return;
  }
  native.openUrl({ url }).catch((e) => notify(message(e), 'error'));
}

function installLinks(native: RodivaNativePlugin): void {
  document.addEventListener(
    'click',
    (e) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = (e.target as Element | null)?.closest?.('a');
      const href = a?.getAttribute('href');
      if (!a || !href || href.startsWith('#') || href.startsWith('/')) return;
      let u: URL;
      try {
        u = new URL(href, location.href);
      } catch {
        return;
      }
      const external = /^(https?|mailto|tel|geo|sms):$/.test(u.protocol) && u.origin !== location.origin;
      if (!external) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      openExternal(native, u.href);
    },
    true
  );
}

// ── геолокація ────────────────────────────────────────────────────────────────
function toPosition(p: NativePosition): GeolocationPosition {
  const coords = {
    latitude: p.coords.latitude,
    longitude: p.coords.longitude,
    accuracy: p.coords.accuracy,
    altitude: p.coords.altitude ?? null,
    altitudeAccuracy: p.coords.altitudeAccuracy ?? null,
    heading: p.coords.heading ?? null,
    speed: p.coords.speed ?? null
  };
  return { coords: { ...coords, toJSON: () => coords }, timestamp: p.timestamp, toJSON: () => ({ coords, timestamp: p.timestamp }) } as GeolocationPosition;
}

function toError(e: unknown): GeolocationPositionError {
  const text = message(e);
  const code = /denied|permission|дозв/i.test(text) ? 1 : /timeout|timed out/i.test(text) ? 3 : 2;
  const msg =
    code === 1
      ? 'Застосунку RODIVA не дозволено визначати місце. Дозвольте доступ до геоданих у налаштуваннях телефона.'
      : code === 3
        ? 'Телефон не встиг визначити місце. Вийдіть на відкрите місце й спробуйте ще раз.'
        : 'Не вдалося визначити місце. Перевірте, чи ввімкнено геолокацію (GPS) на телефоні.';
  return { code, message: msg, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError;
}

function installGeolocation(geo: GeolocationPlugin): void {
  const opts = (o?: PositionOptions): PositionOptions => ({
    enableHighAccuracy: o?.enableHighAccuracy ?? true,
    timeout: o?.timeout ?? 30000,
    maximumAge: o?.maximumAge ?? 0
  });
  const watches = new Map<number, Promise<string>>();
  let nextId = 1;
  const poly: Geolocation = {
    getCurrentPosition(ok, fail, o) {
      geo.getCurrentPosition(opts(o)).then(
        (p) => ok(toPosition(p)),
        (e) => fail?.(toError(e))
      );
    },
    watchPosition(ok, fail, o) {
      const id = nextId++;
      watches.set(
        id,
        geo.watchPosition(opts(o), (p, err) => {
          if (!watches.has(id)) return;
          if (err || !p) fail?.(toError(err ?? 'unavailable'));
          else ok(toPosition(p));
        })
      );
      return id;
    },
    clearWatch(id) {
      const pending = watches.get(id);
      watches.delete(id);
      void pending?.then((cid) => geo.clearWatch({ id: cid })).catch(() => undefined);
    }
  };
  try {
    Object.defineProperty(navigator, 'geolocation', { configurable: true, get: () => poly });
  } catch {
    /* лишається геолокація WebView */
  }
  // карта RODIVA перевіряє isSecureContext перед «Де я»; сторінка застосунку — локальна й захищена
  if (!window.isSecureContext) {
    try {
      Object.defineProperty(window, 'isSecureContext', { configurable: true, get: () => true });
    } catch {
      /* ігноруємо */
    }
  }
}

// ── озвучування (Android) ─────────────────────────────────────────────────────
// Android WebView не має Web Speech API, тож «Прослухати» передає текст синтезу мовлення телефона
// (TextToSpeech). Текст, як і в браузері, не залишає пристрій.
function installSpeech(native: RodivaNativePlugin): void {
  type Handler = ((ev: Event) => void) | null;

  class Utterance extends EventTarget {
    text: string;
    lang = '';
    voice: SpeechSynthesisVoice | null = null;
    rate = 1;
    pitch = 1;
    volume = 1;
    onstart: Handler = null;
    onend: Handler = null;
    onerror: Handler = null;
    onpause: Handler = null;
    onresume: Handler = null;
    onboundary: Handler = null;
    onmark: Handler = null;
    constructor(text = '') {
      super();
      this.text = text;
    }
  }

  function fire(u: Utterance, type: 'start' | 'end' | 'error', error?: string): void {
    const ev = new Event(type) as Event & { utterance?: Utterance; error?: string };
    ev.utterance = u;
    if (error) ev.error = error;
    const h = type === 'start' ? u.onstart : type === 'end' ? u.onend : u.onerror;
    h?.call(u, ev);
    u.dispatchEvent(ev);
  }

  let voices: SpeechSynthesisVoice[] = [];
  let queue: Utterance[] = [];
  let generation = 0;
  let running = false;

  const synth = Object.assign(new EventTarget(), {
    pending: false,
    speaking: false,
    paused: false,
    onvoiceschanged: null as Handler,
    getVoices: () => voices.slice(),
    speak(u: Utterance) {
      queue.push(u);
      synth.pending = queue.length > 0;
      if (!running) void run();
    },
    cancel() {
      generation++;
      for (const u of queue) fire(u, 'error', 'canceled');
      queue = [];
      synth.pending = false;
      void native.stopSpeaking().catch(() => undefined);
    },
    pause() {},
    resume() {}
  });

  async function run(): Promise<void> {
    running = true;
    const gen = generation;
    try {
      while (queue.length && gen === generation) {
        const u = queue.shift()!;
        synth.pending = queue.length > 0;
        synth.speaking = true;
        fire(u, 'start');
        try {
          const r = await native.speak({ text: u.text, lang: u.voice?.lang || u.lang || 'uk-UA', rate: u.rate || 1 });
          if (r.interrupted || gen !== generation) {
            fire(u, 'error', 'interrupted');
            break;
          }
          fire(u, 'end');
        } catch (e) {
          fire(u, 'error', message(e));
          notify(message(e), 'error');
          break;
        }
      }
    } finally {
      synth.speaking = false;
      running = false;
      if (queue.length && gen !== generation) void run();
    }
  }

  const g = window as unknown as Record<string, unknown>;
  g.SpeechSynthesisUtterance = Utterance;
  g.speechSynthesis = synth;

  void native
    .getSpeechLanguages()
    .then(({ languages }) => {
      voices = languages.map((lang, i) => ({
        lang,
        name: `${lang} (голос телефона)`,
        voiceURI: `android:${lang}`,
        localService: true,
        default: i === 0
      })) as SpeechSynthesisVoice[];
      const ev = new Event('voiceschanged');
      synth.onvoiceschanged?.call(synth, ev);
      synth.dispatchEvent(ev);
    })
    .catch(() => undefined);
}
