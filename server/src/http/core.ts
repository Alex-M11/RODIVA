// Мінімальний HTTP-фреймворк: маршрутизатор, контекст запиту, помилки з людськими повідомленнями.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Schema } from '../../../shared/src/validation.js';
import type { Role } from '../../../shared/src/domain.js';

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'error',
    public details?: unknown
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, message, 'bad_request', details);
export const unauthorized = (message = 'Увійдіть, щоб продовжити') => new HttpError(401, message, 'unauthorized');
export const forbidden = (message = 'Недостатньо прав для цієї дії') => new HttpError(403, message, 'forbidden');
/** 404 і для «немає», і для «чуже» — не розкриваємо існування чужих об'єктів (ТЗ §13, IDOR/BOLA). */
export const notFound = (message = 'Не знайдено або немає доступу') => new HttpError(404, message, 'not_found');
export const conflict = (message: string, details?: unknown) => new HttpError(409, message, 'conflict', details);
export const unprocessable = (message: string, details?: unknown) => new HttpError(422, message, 'validation', details);
export const tooMany = (message = 'Забагато спроб. Зачекайте хвилину й спробуйте знову.', retryAfter = 60) =>
  new HttpError(429, message, 'rate_limited', { retryAfter });

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  sessionId: string;
  mfaVerified: boolean;
  mfaEnabled: boolean;
  /** стандартний пароль головного адміністратора ще не змінено — доступні лише зміна пароля й email */
  mustChangePassword?: boolean;
}

export class Reply {
  constructor(
    public status: number,
    public body: unknown,
    public headers: Record<string, string> = {},
    public raw = false
  ) {}
}

export const created = (body: unknown) => new Reply(201, body);
export const noContent = () => new Reply(204, null);
export const rawReply = (status: number, body: Buffer | string, headers: Record<string, string>) => new Reply(status, body, headers, true);

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  ip: string;
  requestId: string;
  user: AuthUser | null;
  /** Розібране тіло JSON з перевіркою схемою. */
  body<T>(schema: Schema<T>): Promise<T>;
  rawBody(maxBytes: number): Promise<Buffer>;
  setCookie(name: string, value: string, opts: CookieOpts): void;
  cookies: Record<string, string>;
  responseHeaders: Record<string, string | string[]>;
}

export interface CookieOpts {
  maxAgeSec?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Lax' | 'Strict';
  path?: string;
}

export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

export interface RouteOpts {
  /** true — потрібен вхід; масив ролей — лише для цих ролей. */
  auth?: boolean | Role[];
  /** Обійти вимогу MFA (для самих MFA-маршрутів). */
  skipMfa?: boolean;
  /** Дозволено й тоді, коли користувач ще має змінити стандартний пароль (сама зміна пароля й email). */
  allowPasswordChange?: boolean;
}

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
  opts: RouteOpts;
}

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler, opts: RouteOpts = {}): this {
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, opts });
    return this;
  }
  get(p: string, h: Handler, o?: RouteOpts) { return this.add('GET', p, h, o); }
  post(p: string, h: Handler, o?: RouteOpts) { return this.add('POST', p, h, o); }
  put(p: string, h: Handler, o?: RouteOpts) { return this.add('PUT', p, h, o); }
  patch(p: string, h: Handler, o?: RouteOpts) { return this.add('PATCH', p, h, o); }
  delete(p: string, h: Handler, o?: RouteOpts) { return this.add('DELETE', p, h, o); }

  match(method: string, path: string): { route: Route; params: Record<string, string> } | { methodNotAllowed: true } | null {
    const segs = path.split('/').filter(Boolean);
    let pathMatched = false;
    for (const r of this.routes) {
      if (r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = r.parts[i];
        if (p.startsWith(':')) {
          let v: string;
          try { v = decodeURIComponent(segs[i]); } catch { ok = false; break; }
          params[p.slice(1)] = v;
        } else if (p !== segs[i]) { ok = false; break; }
      }
      if (!ok) continue;
      pathMatched = true;
      if (r.method === method || (method === 'HEAD' && r.method === 'GET')) return { route: r, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

export function newRequestId(): string {
  return randomUUID();
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

export function serializeCookie(name: string, value: string, o: CookieOpts): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${o.path ?? '/'}`];
  if (o.maxAgeSec !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(o.maxAgeSec))}`);
  if (o.httpOnly !== false) parts.push('HttpOnly');
  if (o.secure) parts.push('Secure');
  parts.push(`SameSite=${o.sameSite ?? 'Lax'}`);
  return parts.join('; ');
}

/** Ідентифікатор у шляху — UUID; інакше одразу 404 (без запиту до БД). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function idParam(ctx: Ctx, name = 'id'): string {
  const v = ctx.params[name];
  if (!v || !UUID_RE.test(v)) throw notFound();
  return v.toLowerCase();
}

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

export function requireRole(ctx: Ctx, ...roles: Role[]): AuthUser {
  const u = ctx.user;
  if (!u) throw unauthorized();
  if (roles.length && !roles.includes(u.role)) throw forbidden();
  return u;
}

export function me(ctx: Ctx): AuthUser {
  if (!ctx.user) throw unauthorized();
  return ctx.user;
}

export function intQuery(ctx: Ctx, name: string, def: number, min: number, max: number): number {
  const raw = ctx.query.get(name);
  if (raw === null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw badRequest(`Параметр ${name}: потрібне ціле число`);
  return Math.min(max, Math.max(min, n));
}
