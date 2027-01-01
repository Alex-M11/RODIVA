// Обробник HTTP-запитів: заголовки безпеки (CSP), статичні файли PWA, API /api/v1 з
// автентифікацією, CSRF-захистом, обмеженням частоти та людськими повідомленнями про помилки.
import { clientIp, forwardedHost, forwardedHttps } from './proxy.js';
import { createHash } from 'node:crypto';
import { handleLan } from './lan.js';
import { promises as fs, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { config } from '../config.js';
import { getPool } from '../db/pool.js';
import { issuesToText } from '../../../shared/src/validation.js';
import {
  HttpError, Reply, Router, badRequest, forbidden, newRequestId, parseCookies, serializeCookie, tooMany, unauthorized,
  type Ctx, type CookieOpts
} from './core.js';
import { limiters } from './rate-limit.js';
import { loadSession, SESSION_COOKIE } from '../modules/identity/sessions.js';
import { scheduleSeal } from '../modules/audit/chain.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2'
};

// Підкладки мапи: OpenStreetMap і Esri (безкоштовні), Google Map Tiles API (якщо адміністратор задав ключ).
// Лише зображення й запити до API плиток — жодних сторонніх скриптів, CSP лишається суворою.
const TILE_HOSTS = ['https://tile.openstreetmap.org', 'https://*.tile.openstreetmap.org', 'https://server.arcgisonline.com', 'https://tile.googleapis.com'];
const MAP_API_HOSTS = ['https://tile.googleapis.com'];

let indexCache: { html: string; csp: string; mtime: number } | null = null;

function inclusiveWebOrigin(): string | null {
  if (!config.inclusiveWebId) return null;
  try {
    return new URL(config.inclusiveWebSrc).origin;
  } catch {
    return null;
  }
}

/** CSP з хешем inline-importmap (без 'unsafe-inline' для скриптів). */
export function buildCsp(importmapHashes: string[]): string {
  const iw = inclusiveWebOrigin();
  const iwHosts = iw ? [iw, 'https://*.inclusiveweb.net'] : [];
  const script = ["'self'", ...importmapHashes.map((h) => `'sha256-${h}'`), ...iwHosts];
  const style = ["'self'", ...(iw ? ["'unsafe-inline'", ...iwHosts] : [])];
  const img = ["'self'", 'data:', 'blob:', ...TILE_HOSTS, ...iwHosts];
  const connect = ["'self'", ...MAP_API_HOSTS, ...iwHosts];
  const font = ["'self'", 'data:', ...iwHosts];
  return [
    "default-src 'self'",
    `script-src ${script.join(' ')}`,
    `style-src ${style.join(' ')}`,
    `img-src ${img.join(' ')}`,
    `connect-src ${connect.join(' ')}`,
    `font-src ${font.join(' ')}`,
    "media-src 'self' blob:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(config.cookieSecure ? ['upgrade-insecure-requests'] : [])
  ].join('; ');
}

function loadIndex(): { html: string; csp: string } {
  const file = path.join(config.publicDir, 'index.html');
  let mtime = 0;
  try { mtime = statSync(file).mtimeMs; } catch { /* немає збірки */ }
  if (indexCache && indexCache.mtime === mtime) return indexCache;
  let html = '<!doctype html><meta charset="utf-8"><title>RODIVA</title><p>Клієнт не зібрано: виконайте npm run build</p>';
  try { html = readFileSync(file, 'utf8'); } catch { /* залишаємо заглушку */ }
  const hashes: string[] = [];
  // Хеші всіх вбудованих скриптів без src (importmap і підказка запуску) — без 'unsafe-inline'
  for (const m of html.matchAll(/<script(?:\s+(?:type="importmap"|id="[\w-]+"|data-[\w-]+="[^"<>]*"))*>([\s\S]*?)<\/script>/g)) {
    hashes.push(createHash('sha256').update(m[1]).digest('base64'));
  }
  // Підключення панелі доступності InclusiveWeb (якщо задано INCLUSIVEWEB_ID).
  if (config.inclusiveWebId && /^[A-Za-z0-9_-]{1,100}$/.test(config.inclusiveWebId)) {
    const tag = `<script src="${config.inclusiveWebSrc.replace(/"/g, '')}" data-id="${config.inclusiveWebId}" async></script>`;
    html = html.replace('</body>', `  ${tag}\n</body>`);
    html = html.replace('<meta name="rodiva-inclusiveweb" content="off">', '<meta name="rodiva-inclusiveweb" content="on">');
  }
  if (config.showDemoHint) html = html.replace('<meta name="rodiva-demo" content="off">', '<meta name="rodiva-demo" content="on">');
  indexCache = { html, csp: buildCsp(hashes), mtime };
  return indexCache;
}

function securityHeaders(res: ServerResponse, csp: string): void {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=(self), payment=(), usb=(), interest-cohort=()');
  if (config.cookieSecure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > maxBytes) {
      reject(new HttpError(413, `Завеликий запит (понад ${Math.round(maxBytes / 1024)} КБ)`, 'too_large'));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new HttpError(413, `Завеликий запит (понад ${Math.round(maxBytes / 1024)} КБ)`, 'too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const data = body === null || status === 204 ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extra
  });
  res.end(data);
}

interface PgError {
  code?: string;
  message: string;
  constraint?: string;
  detail?: string;
}

function mapError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  const pe = e as PgError;
  if (pe && typeof pe.code === 'string') {
    if (pe.code === 'P0001') return new HttpError(409, pe.message, 'rule');
    if (pe.code === '23505') return new HttpError(409, 'Такий запис уже існує', 'duplicate', { constraint: pe.constraint });
    if (pe.code === '23514') return new HttpError(422, 'Дані не пройшли перевірку бази даних — перевірте значення', 'check', { constraint: pe.constraint });
    if (pe.code === '23503') return new HttpError(422, 'Посилання на неіснуючий запис', 'reference', { constraint: pe.constraint });
    if (pe.code === '22P02' || pe.code === '22007' || pe.code === '22008') return new HttpError(400, 'Неправильний формат даних', 'format');
  }
  return new HttpError(500, 'Щось пішло не так на сервері. Спробуйте ще раз; якщо помилка повторюється — повідомте адміністратора.', 'internal');
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createHandler(router: Router) {
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = newRequestId();
    const started = Date.now();
    const { csp } = loadIndex();
    securityHeaders(res, csp);
    // https (режим LAN або хостинг за проксі): браузер і надалі ходитиме сюди лише захищеним з’єднанням
    if (
      !config.cookieSecure &&
      (Boolean((req.socket as { encrypted?: boolean }).encrypted) ||
        forwardedHttps(req))
    ) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    res.setHeader('X-Request-Id', requestId);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: { code: 'bad_url', message: 'Неправильна адреса' } });
      return;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const p = url.pathname;
    if (handleLan(req, res, p)) return;

    if (p === '/healthz') {
      // Сторінка-підказка, відкрита як файл (index.html з диска), перевіряє, чи RODIVA вже запущено
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      try {
        await getPool().query('SELECT 1');
        sendJson(res, 200, { ok: true });
      } catch {
        sendJson(res, 503, { ok: false });
      }
      return;
    }

    if (!p.startsWith('/api/')) {
      await serveStatic(req, res, p, method);
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const responseHeaders: Record<string, string | string[]> = {};
    const setCookies: string[] = [];
    // cookie з позначкою Secure — завжди для https (LAN-режим, хостинг за проксі), а не лише з COOKIE_SECURE=true:
    // так http://localhost на комп’ютері коледжу й надалі працює, а сесія з телефона ніколи не йде відкритим каналом
    const secureCookies =
      config.cookieSecure ||
      Boolean((req.socket as { encrypted?: boolean }).encrypted) ||
      forwardedHttps(req);
    let bodyPromise: Promise<Buffer> | null = null;
    const ctx: Ctx = {
      req,
      res,
      method,
      path: p,
      url,
      params: {},
      query: url.searchParams,
      ip: clientIp(req),
      requestId,
      user: null,
      cookies,
      responseHeaders,
      async body(schema) {
        const ct = String(req.headers['content-type'] ?? '');
        if (!ct.includes('application/json')) throw badRequest('Очікується JSON (Content-Type: application/json)');
        bodyPromise ??= readBody(req, 1024 * 1024);
        const buf = await bodyPromise;
        let data: unknown;
        try {
          data = buf.length ? JSON.parse(buf.toString('utf8')) : {};
        } catch {
          throw badRequest('Неправильний JSON у запиті');
        }
        const r = schema.parse(data);
        if (!r.ok) throw new HttpError(422, `Перевірте дані: ${issuesToText(r.issues)}`, 'validation', r.issues);
        return r.value;
      },
      rawBody(maxBytes) {
        bodyPromise ??= readBody(req, maxBytes);
        return bodyPromise;
      },
      setCookie(name: string, value: string, opts: CookieOpts) {
        setCookies.push(serializeCookie(name, value, { secure: secureCookies, ...opts }));
      }
    };

    try {
      const m = router.match(method, p);
      if (!m) throw new HttpError(404, 'Невідомий маршрут API', 'no_route');
      if ('methodNotAllowed' in m) throw new HttpError(405, 'Метод не підтримується', 'method');
      ctx.params = m.params;

      // CSRF (ТЗ §15): змінні запити лише зі своїм заголовком і з власного джерела.
      if (!SAFE_METHODS.has(method)) {
        const xrw = req.headers['x-requested-with'];
        const isWebhook = p.startsWith('/api/v1/hooks/');
        if (!isWebhook && xrw !== 'RODIVA') throw forbidden('Запит відхилено: відсутній захисний заголовок (CSRF).');
        const origin = req.headers.origin;
        if (!isWebhook && origin && origin !== 'null') {
          const host = forwardedHost(req) ?? req.headers.host;
          let originHost = '';
          try { originHost = new URL(origin).host; } catch { /* порожньо */ }
          const allowed = config.publicUrl ? new URL(config.publicUrl).host : host;
          if (originHost !== allowed && originHost !== host) throw forbidden('Запит з іншого сайту відхилено (CSRF).');
        }
      }

      const token = cookies[SESSION_COOKIE];
      if (token) ctx.user = await loadSession(getPool(), token);
      if (token && !ctx.user) setCookies.push(serializeCookie(SESSION_COOKIE, '', { maxAgeSec: 0, secure: secureCookies }));

      const limiterKey = ctx.user ? `u:${ctx.user.id}` : `ip:${ctx.ip}`;
      const apiLimiter = ctx.user ? limiters.api : limiters.apiAnonymous;
      if (!apiLimiter.hit(limiterKey)) throw tooMany('Забагато запитів. Зачекайте хвилину.', apiLimiter.retryAfterSec(limiterKey));

      const { opts } = m.route;
      if (opts.auth) {
        if (!ctx.user) throw unauthorized();
        if (Array.isArray(opts.auth) && !opts.auth.includes(ctx.user.role)) throw forbidden();
        // порядок першого входу: 1) підтвердити увімкнений MFA (зміна пароля потребує підтвердженої сесії);
        // 2) обов’язкова зміна пароля; 3) обов’язкове налаштування MFA. Кожен крок дозволяє рівно те, що потрібно для
        // нього, тож адміністратор не застрягне між «спершу пароль» і «спершу MFA».
        // Увімкнений другий фактор діє для будь-якої ролі (і для студента); MFA_ROLES — лише кому його рекомендувати.
        if (!opts.skipMfa && ctx.user.mfaEnabled && !ctx.user.mfaVerified) {
          throw new HttpError(403, 'Підтвердьте вхід кодом з додатка-автентифікатора', 'mfa_required');
        }
        if (ctx.user.mustChangePassword && !opts.allowPasswordChange) {
          throw new HttpError(403, 'Спершу змініть стандартний пароль головного адміністратора', 'password_change_required');
        }
        if (!opts.skipMfa && !ctx.user.mustChangePassword && config.mfaRequired && ctx.user.role === 'admin' && !ctx.user.mfaEnabled) {
          throw new HttpError(403, 'Для ролі адміністратора потрібно увімкнути двофакторну автентифікацію', 'mfa_setup_required');
        }
      }

      const result = await m.route.handler(ctx);
      if (setCookies.length) res.setHeader('Set-Cookie', setCookies);
      for (const [k, v] of Object.entries(responseHeaders)) res.setHeader(k, v);
      if (result instanceof Reply) {
        if (result.raw) {
          res.writeHead(result.status, { 'Cache-Control': 'no-store', ...result.headers });
          res.end(result.body as Buffer | string);
        } else {
          sendJson(res, result.status, result.body, result.headers);
        }
      } else {
        sendJson(res, 200, result ?? { ok: true });
      }
    } catch (e) {
      const he = mapError(e);
      // очікувані відмови (сервіс недоступний тощо) не засмічують журнал — лише непередбачені помилки
      if (he.status >= 500 && !(e instanceof HttpError)) console.error(`[${requestId}] ${method} ${p}:`, e);
      if (setCookies.length) res.setHeader('Set-Cookie', setCookies);
      const extra: Record<string, string> = {};
      if (he.status === 429) extra['Retry-After'] = String((he.details as { retryAfter?: number })?.retryAfter ?? 60);
      if (!res.headersSent) {
        sendJson(res, he.status, { error: { code: he.code, message: he.message, details: he.details } }, extra);
      } else {
        res.end();
      }
    } finally {
      // змінні запити могли додати записи аудиту — запечатуємо їх у ланцюжок одразу після відповіді
      if (method !== 'GET' && method !== 'HEAD') scheduleSeal();
      if (process.env.LOG_REQUESTS === 'true') {
        console.log(`${method} ${p} ${res.statusCode} ${Date.now() - started}ms`);
      }
    }
  };
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string, method: string): Promise<void> {
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Метод не підтримується');
    return;
  }
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }
  const root = config.publicDir;
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root + path.sep) && file !== root) {
    res.writeHead(404);
    res.end();
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const isAppRoute = !ext || rel === '/' || rel === '/index.html';
  if (isAppRoute) {
    const { html } = loadIndex();
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
    res.end(method === 'HEAD' ? undefined : html);
    return;
  }
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) throw new Error('not file');
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }
    const headers: Record<string, string> = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
      ETag: etag
    };
    if (rel === '/sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    if (method === 'HEAD') {
      res.end();
      return;
    }
    res.end(await fs.readFile(file));
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Не знайдено');
  }
}

export function resetIndexCache(): void {
  indexCache = null;
}
