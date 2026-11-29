// Автономна версія: «сервер у вкладці». Запити клієнта до /api/… не йдуть у мережу, а передаються тому
// самому обробнику HTTP, що й на сервері (createHandler), через імітацію IncomingMessage/ServerResponse.
// Cookie сесії зберігаються в цьому браузері; фото й завантаження (CSV, .ics, JSON) віддаються як blob:.
import { Buffer } from './shims/buffer.js';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const COOKIE_KEY = 'rodiva-standalone-cookies';
/** Онлайн-перегляд (сторінка, вбудована в інший сайт): браузер не дає їй мережі, збереження файлів і друку. */
const PREVIEW = Boolean((globalThis as { __RODIVA_PREVIEW__?: boolean }).__RODIVA_PREVIEW__);

// ── cookie ───────────────────────────────────────────────────────────────────
const jar = new Map<string, string>();
try {
  const saved = JSON.parse(localStorage.getItem(COOKIE_KEY) ?? '{}') as Record<string, string>;
  for (const [k, v] of Object.entries(saved)) jar.set(k, v);
} catch {
  /* без збереження — сесія до закриття вкладки */
}

function saveJar(): void {
  try {
    localStorage.setItem(COOKIE_KEY, JSON.stringify(Object.fromEntries(jar)));
  } catch {
    /* ігноруємо */
  }
}

function applySetCookie(list: string[]): void {
  for (const line of list) {
    const [pair, ...attrs] = line.split(';');
    const i = pair.indexOf('=');
    if (i < 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    const maxAge = attrs.map((a) => a.trim()).find((a) => /^max-age=/i.test(a));
    const expires = attrs.map((a) => a.trim()).find((a) => /^expires=/i.test(a));
    const expired = (maxAge && Number(maxAge.split('=')[1]) <= 0) || (expires && Date.parse(expires.slice(8)) < Date.now()) || value === '';
    if (expired) jar.delete(name);
    else jar.set(name, value);
  }
  saveJar();
}

export function clearCookies(): void {
  jar.clear();
  saveJar();
}

function cookieHeader(): string {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

// ── імітація запиту й відповіді Node.js ─────────────────────────────────────
class FakeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  socket = { remoteAddress: '127.0.0.1' };
  private listeners: Record<string, Array<(x?: unknown) => void>> = {};
  private flowing = false;
  constructor(method: string, url: string, headers: Record<string, string>, private body: Buffer) {
    this.method = method;
    this.url = url;
    this.headers = headers;
  }
  on(ev: string, cb: (x?: unknown) => void): this {
    (this.listeners[ev] ??= []).push(cb);
    if (!this.flowing && (ev === 'data' || ev === 'end')) {
      this.flowing = true;
      queueMicrotask(() => {
        if (this.body.length) for (const f of this.listeners.data ?? []) f(this.body);
        for (const f of this.listeners.end ?? []) f();
      });
    }
    return this;
  }
  once(ev: string, cb: (x?: unknown) => void): this {
    return this.on(ev, cb);
  }
  resume(): this {
    return this;
  }
  destroy(): this {
    return this;
  }
}

interface Finished {
  status: number;
  headers: Record<string, string | string[]>;
  body: Uint8Array | null;
}

class FakeResponse {
  statusCode = 200;
  headersSent = false;
  finished = false;
  private headers: Record<string, string | string[]> = {};
  private chunks: Uint8Array[] = [];
  done: Promise<Finished>;
  private resolve!: (f: Finished) => void;
  constructor() {
    this.done = new Promise((r) => (this.resolve = r));
  }
  setHeader(k: string, v: string | number | string[]): this {
    this.headers[k.toLowerCase()] = Array.isArray(v) ? v.map(String) : String(v);
    return this;
  }
  getHeader(k: string): string | string[] | undefined {
    return this.headers[k.toLowerCase()];
  }
  hasHeader(k: string): boolean {
    return k.toLowerCase() in this.headers;
  }
  removeHeader(k: string): void {
    delete this.headers[k.toLowerCase()];
  }
  getHeaders(): Record<string, string | string[]> {
    return { ...this.headers };
  }
  writeHead(status: number, a?: unknown, b?: unknown): this {
    this.statusCode = status;
    const h = (typeof a === 'object' && a ? a : typeof b === 'object' && b ? b : null) as Record<string, string | number | string[]> | null;
    if (h) for (const [k, v] of Object.entries(h)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  write(chunk: unknown): boolean {
    this.headersSent = true;
    if (chunk !== undefined && chunk !== null) this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array));
    return true;
  }
  end(chunk?: unknown): this {
    if (this.finished) return this;
    this.write(chunk);
    this.finished = true;
    this.headersSent = true;
    const body = this.chunks.length ? Buffer.concat(this.chunks) : null;
    this.resolve({ status: this.statusCode, headers: this.headers, body });
    return this;
  }
  on(): this {
    return this;
  }
  once(): this {
    return this;
  }
}

// ── fetch ───────────────────────────────────────────────────────────────────
let handler: Handler | null = null;
let ready: Promise<void> = new Promise(() => undefined);
const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);

/** Шлях /api/… для запиту до вбудованого сервера або null (звичайний мережевий запит). */
export function localPath(input: string): string | null {
  if (input.startsWith('/api/') || input === '/healthz') return input;
  try {
    const u = new URL(input, location.href);
    if ((u.protocol === 'file:' || u.origin === location.origin) && (u.pathname.startsWith('/api/') || u.pathname === '/healthz')) return u.pathname + u.search;
  } catch {
    /* не URL */
  }
  return null;
}

async function bodyBytes(body: unknown): Promise<{ bytes: Buffer; type: string | null }> {
  if (body === undefined || body === null) return { bytes: Buffer.alloc(0), type: null };
  if (typeof body === 'string') return { bytes: Buffer.from(body), type: 'text/plain;charset=UTF-8' };
  if (body instanceof Blob) return { bytes: Buffer.from(new Uint8Array(await body.arrayBuffer())), type: body.type || null };
  if (body instanceof ArrayBuffer) return { bytes: Buffer.from(new Uint8Array(body)), type: null };
  if (ArrayBuffer.isView(body)) return { bytes: Buffer.from(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)), type: null };
  if (body instanceof URLSearchParams) return { bytes: Buffer.from(body.toString()), type: 'application/x-www-form-urlencoded;charset=UTF-8' };
  if (body instanceof FormData) {
    const r = new Response(body);
    return { bytes: Buffer.from(new Uint8Array(await r.arrayBuffer())), type: r.headers.get('content-type') };
  }
  return { bytes: Buffer.from(String(body)), type: 'text/plain;charset=UTF-8' };
}

export async function dispatch(path: string, init: RequestInit = {}): Promise<Response> {
  await ready;
  if (!handler) throw new TypeError('RODIVA ще не готова');
  const method = (init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  new Headers(init.headers ?? {}).forEach((v, k) => (headers[k.toLowerCase()] = v));
  const { bytes, type } = await bodyBytes(init.body);
  if (type && !headers['content-type']) headers['content-type'] = type;
  headers.host = 'rodiva.local';
  headers['user-agent'] = navigator.userAgent;
  headers['content-length'] = String(bytes.length);
  const cookie = cookieHeader();
  if (cookie) headers.cookie = cookie;
  const req = new FakeRequest(method, path, headers, bytes);
  const res = new FakeResponse();
  await handler(req, res);
  if (!res.finished) res.end();
  const out = await res.done;
  const sc = out.headers['set-cookie'];
  if (sc) applySetCookie(Array.isArray(sc) ? sc : [sc]);
  const h = new Headers();
  for (const [k, v] of Object.entries(out.headers)) {
    if (k === 'set-cookie') continue;
    for (const x of Array.isArray(v) ? v : [v]) h.append(k, x);
  }
  const nullBody = out.status === 204 || out.status === 304 || method === 'HEAD';
  return new Response(nullBody ? null : new Uint8Array(out.body ?? new Uint8Array(0)), { status: out.status, headers: h });
}

export function installBridge(h: Promise<Handler>): void {
  ready = h.then((fn) => {
    handler = fn;
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const local = localPath(url);
    if (local !== null) {
      if (input instanceof Request && !init) {
        const body = input.method === 'GET' || input.method === 'HEAD' ? undefined : await input.arrayBuffer();
        return dispatch(local, { method: input.method, headers: input.headers, body });
      }
      return dispatch(local, init);
    }
    // в онлайн-перегляді сайт-хост блокує мережу — відповідаємо одразу, як без інтернету (без помилок у консолі)
    if (PREVIEW) throw new TypeError('Мережа недоступна в онлайн-перегляді');
    // Зовнішні сервіси (погода тощо) — напряму з браузера. Заголовок User-Agent браузер не дозволяє
    // змінювати, а нестандартний заголовок змусив би робити попередній CORS-запит.
    if (init?.headers) {
      const hh = new Headers(init.headers);
      hh.delete('user-agent');
      init = { ...init, headers: hh };
    }
    return realFetch(input, init);
  }) as typeof fetch;
  installUrlRewriting();
}

// ── фото та завантаження: адреси /api/… у сторінці ───────────────────────────
const blobCache = new Map<string, Promise<string | null>>();

function blobUrl(path: string): Promise<string | null> {
  let p = blobCache.get(path);
  if (!p) {
    p = dispatch(path)
      .then(async (r) => (r.ok ? URL.createObjectURL(await r.blob()) : null))
      .catch(() => null);
    blobCache.set(path, p);
    // фото не змінюються, а от завантаження (звіти) — так: не тримаємо їх у кеші
    if (!path.startsWith('/api/v1/photos/') && !path.startsWith('/api/v1/voice-notes/')) setTimeout(() => blobCache.delete(path), 1000);
  }
  return p;
}

type MediaEl = HTMLImageElement | HTMLAudioElement | HTMLVideoElement | HTMLSourceElement;

function isMedia(n: unknown): n is MediaEl {
  return n instanceof HTMLImageElement || n instanceof HTMLAudioElement || n instanceof HTMLVideoElement || n instanceof HTMLSourceElement;
}

function fixImg(img: MediaEl): void {
  const src = img.getAttribute('src');
  if (!src) return;
  const local = localPath(src);
  if (!local || img.dataset.apiSrc === local) return;
  img.dataset.apiSrc = local;
  // не завантажувати file:///api/… до заміни на blob:
  img.removeAttribute('src');
  void blobUrl(local).then((u) => {
    if (img.dataset.apiSrc !== local) return;
    if (u) img.src = u;
    else if (img instanceof HTMLImageElement) img.alt = img.alt || 'Фото недоступне';
  });
}

/** Внутрішні посилання застосунку /шлях → #/шлях (адреса сторінки — у хеші, бо файл не має сервера). */
function fixLink(a: HTMLAnchorElement): void {
  const href = a.getAttribute('href');
  if (!href || !href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) return;
  a.setAttribute('href', `#${href}`);
  // нова вкладка призупинила б цю (дані — в одній вкладці): відкриваємо в цій самій
  if (a.target === '_blank') a.removeAttribute('target');
}

function scan(root: ParentNode): void {
  if (isMedia(root)) fixImg(root);
  if (root instanceof HTMLAnchorElement) fixLink(root);
  root.querySelectorAll?.('img[src^="/api/"], audio[src^="/api/"], video[src^="/api/"], source[src^="/api/"]').forEach((el) => fixImg(el as MediaEl));
  root.querySelectorAll?.('a[href^="/"]').forEach((el) => fixLink(el as HTMLAnchorElement));
}

/** Як у браузері: ім’я з Content-Disposition важливіше за атрибут download (Preact пише download="true"). */
function filenameFrom(disposition: string | null, attr: string | null, path: string): string {
  const m = disposition && (/filename\*=UTF-8''([^;]+)/i.exec(disposition) ?? /filename="?([^";]+)"?/i.exec(disposition));
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  }
  if (attr && attr !== 'true') return attr;
  return path.split('?')[0].split('/').pop() || 'rodiva-download';
}

const PREVIEW_NO_FILES = 'В онлайн-перегляді файли не зберігаються. Відкрийте index.html з архіву RODIVA — там завантаження працюють.';

/** Повідомлення застосунку (показується як сповіщення внизу екрана; браузерні alert() можуть бути заборонені). */
export function notify(text: string, tone: 'info' | 'error' = 'info'): void {
  window.dispatchEvent(new CustomEvent('rodiva:notice', { detail: { text, tone } }));
}

function saveBlob(url: string, name: string): void {
  if (PREVIEW) {
    notify(PREVIEW_NO_FILES);
    return;
  }
  const tmp = document.createElement('a');
  tmp.href = url;
  tmp.download = name;
  document.body.appendChild(tmp);
  tmp.click();
  tmp.remove();
}

async function openLink(a: HTMLAnchorElement, path: string): Promise<void> {
  const download = a.hasAttribute('download');
  // вікно відкриваємо одразу (у межах натискання), інакше браузер заблокує спливне вікно
  const win = !download && a.target === '_blank' ? window.open('', '_blank') : null;
  try {
    const r = await dispatch(path);
    if (!r.ok) {
      win?.close();
      let msg = `Помилка ${r.status}`;
      try {
        msg = (await r.json())?.error?.message ?? msg;
      } catch {
        /* не JSON */
      }
      notify(msg, 'error');
      return;
    }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    if (win) {
      win.location.href = url;
    } else if (download || a.target === '_blank') {
      // нове вікно заблоковане — зберігаємо файлом, а не відкриваємо замість застосунку
      saveBlob(url, filenameFrom(r.headers.get('content-disposition'), a.getAttribute('download'), path));
    } else {
      location.assign(url);
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) {
    win?.close();
    notify((e as Error).message, 'error');
  }
}

/** Онлайн-перегляд: збереження файлів і друк пояснюються повідомленням, а не мовчки не працюють. */
function installPreviewLimits(): void {
  if (!PREVIEW) return;
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    if (this.hasAttribute('download') && /^(blob|data):/.test(this.href)) {
      notify(PREVIEW_NO_FILES);
      return;
    }
    click.call(this);
  };
  window.print = () => notify('В онлайн-перегляді друк недоступний. Відкрийте index.html з архіву RODIVA або серверну версію.');
}

/**
 * Вбудоване вікно (iframe з sandbox без allow-forms) не надсилає форми: браузер блокує надсилання ще до події
 * submit, тож вхід і всі форми «мовчать». У вбудованому вікні подію submit створюємо самі — застосунок і так
 * обробляє всі форми скриптом (preventDefault), справжнє надсилання сторінці не потрібне.
 */
function installFormFallback(): void {
  let framed = false;
  try {
    framed = window.top !== window;
  } catch {
    framed = true;
  }
  if (!framed) return;
  const submit = (form: HTMLFormElement, submitter: HTMLElement | null) => {
    const ev = typeof SubmitEvent === 'function'
      ? new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter })
      : new Event('submit', { bubbles: true, cancelable: true });
    form.dispatchEvent(ev);
  };
  document.addEventListener(
    'click',
    (e) => {
      const btn = (e.target as Element | null)?.closest?.('button, input[type=submit]') as HTMLButtonElement | HTMLInputElement | null;
      if (!btn || btn.disabled || btn.type !== 'submit' || !btn.form) return;
      e.preventDefault();
      submit(btn.form, btn);
    },
    true
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing) return;
      const el = e.target as HTMLInputElement | null;
      if (!el || el.tagName !== 'INPUT' || !el.form || ['button', 'submit', 'checkbox', 'radio', 'file'].includes(el.type)) return;
      // є кнопка надсилання — браузер сам «натисне» її, і спрацює обробник кліку вище
      if (el.form.querySelector('button[type=submit]:not([disabled]), input[type=submit]:not([disabled])')) return;
      e.preventDefault();
      submit(el.form, null);
    },
    true
  );
}

function installUrlRewriting(): void {
  installPreviewLimits();
  installFormFallback();
  const obs = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes' && isMedia(m.target)) fixImg(m.target);
      if (m.type === 'attributes' && m.target instanceof HTMLAnchorElement) fixLink(m.target);
      for (const n of m.addedNodes) if (n.nodeType === 1) scan(n as Element);
    }
  });
  const start = () => {
    obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'href'] });
    scan(document);
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start);

  // посилання на /api/… (завантаження CSV, .ics, JSON, фото в повному розмірі)
  document.addEventListener(
    'click',
    (e) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = (e.target as Element | null)?.closest?.('a');
      if (!a) return;
      const href = a.getAttribute('href');
      const local = href ? localPath(href) : null;
      if (!local) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void openLink(a, local);
    },
    true
  );
}
