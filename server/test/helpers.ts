// Спільне для інтеграційних тестів: чиста тестова БД з демо-даними, сервер на випадковому порту,
// HTTP-клієнт з cookie та CSRF-заголовком.
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { migrate } from '../src/db/migrate.js';
import { closePool, getPool, query } from '../src/db/pool.js';
import { seed, type SeedResult } from '../src/db/seed.js';
import { createApp } from '../src/main.js';
import { resetAllLimiters } from '../src/http/rate-limit.js';
import { config } from '../src/config.js';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const PASSWORD = 'Pole-2026-demo';
/** Головний адміністратор демо-даних і робочої установки (shared/domain.ts) */
export const ADMIN_PASSWORD = 'Pole-2026-ADMIN';

export interface TestEnv {
  base: string;
  server: Server;
  s: SeedResult;
  close(): Promise<void>;
}

/** opts.empty — порожня база без демо-даних (як нова робоча установка). */
export async function setup(opts: { empty?: boolean } = {}): Promise<TestEnv> {
  if (process.env.NODE_ENV !== 'test') throw new Error('Тести мають запускатися з NODE_ENV=test (окрема база)');
  // «голова» журналу аудиту — у тимчасовому файлі цього процесу, не в storage/ робочої установки
  config.auditHeadFile = path.join(tmpdir(), `rodiva-test-${process.pid}-audit-head.json`);
  rmSync(config.auditHeadFile, { force: true });
  await migrate({ reset: true, quiet: true });
  const s = opts.empty ? (null as unknown as SeedResult) : await seed({ quiet: true });
  resetAllLimiters();
  const server = createApp();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    server,
    s,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await closePool();
    }
  };
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
  text: string;
}

export class Client {
  cookie = '';
  constructor(public base: string) {}

  async req<T = any>(method: string, path: string, body?: unknown, opts: { headers?: Record<string, string>; raw?: Buffer; csrf?: boolean } = {}): Promise<Res<T>> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    if (opts.csrf !== false && method !== 'GET') headers['X-Requested-With'] = 'RODIVA';
    let payload: any;
    if (opts.raw) payload = opts.raw;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const r = await fetch(this.base + path, { method, headers, body: payload, redirect: 'manual' });
    const setCookie = r.headers.getSetCookie?.() ?? [];
    for (const c of setCookie) {
      const [pair] = c.split(';');
      const [name, value] = pair.split('=');
      if (name === 'rodiva_session') this.cookie = value ? `rodiva_session=${value}` : '';
    }
    const text = await r.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* не JSON */
    }
    return { status: r.status, body: parsed, headers: r.headers, text };
  }

  get<T = any>(p: string) { return this.req<T>('GET', p); }
  post<T = any>(p: string, b?: unknown) { return this.req<T>('POST', p, b ?? {}); }
  patch<T = any>(p: string, b?: unknown) { return this.req<T>('PATCH', p, b ?? {}); }
  put<T = any>(p: string, b?: unknown) { return this.req<T>('PUT', p, b ?? {}); }
  del<T = any>(p: string) { return this.req<T>('DELETE', p); }
}

export async function login(base: string, email: string, password = email === 'admin@rodiva.local' ? ADMIN_PASSWORD : PASSWORD): Promise<Client> {
  const c = new Client(base);
  const r = await c.post('/api/v1/auth/login', { email, password });
  if (r.status !== 200) throw new Error(`Вхід ${email}: ${r.status} ${r.text}`);
  return c;
}

export function rect(lon: number, lat: number, wM: number, hM: number) {
  const dLat = hM / 111320;
  const dLon = wM / (111320 * Math.cos((lat * Math.PI) / 180));
  return { type: 'Polygon', coordinates: [[[lon, lat], [lon + dLon, lat], [lon + dLon, lat + dLat], [lon, lat + dLat], [lon, lat]]] };
}

export { getPool, query };
