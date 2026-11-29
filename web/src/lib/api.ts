// Клієнт API v1: CSRF-заголовок, людські помилки, кеш GET-відповідей в IndexedDB для роботи офлайн.
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { idbGet, idbPut } from './idb.js';
import { onlineStore } from './online.js';

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string,
    public details?: any,
    public offline = false
  ) {
    super(message);
  }
}

export interface ApiOptions {
  raw?: boolean;
  headers?: Record<string, string>;
  body?: BodyInit;
  signal?: AbortSignal;
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}
let onMfaRequired: (() => void) | null = null;
export function setMfaHandler(fn: () => void): void {
  onMfaRequired = fn;
}

export async function api<T = any>(method: string, url: string, body?: unknown, opts: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', 'X-Requested-With': 'RODIVA', ...(opts.headers ?? {}) };
  let payload: BodyInit | undefined = opts.body;
  if (body !== undefined && payload === undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: payload, credentials: 'same-origin', signal: opts.signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    onlineStore.set(false);
    throw new ApiError('Немає з’єднання з сервером. Дані збережуться на пристрої, де це можливо.', 0, 'offline', undefined, true);
  }
  onlineStore.set(true);
  if (opts.raw) {
    if (!res.ok) throw new ApiError(`Помилка ${res.status}`, res.status, 'http');
    return res as unknown as T;
  }
  const text = await res.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = data?.error ?? {};
    if (res.status === 401 && onUnauthorized && !url.includes('/auth/')) onUnauthorized();
    if (res.status === 403 && err.code === 'mfa_required' && onMfaRequired) onMfaRequired();
    throw new ApiError(err.message ?? `Помилка ${res.status}`, res.status, err.code ?? 'http', err.details);
  }
  return data as T;
}

export const get = <T = any>(url: string) => api<T>('GET', url);
export const post = <T = any>(url: string, body?: unknown) => api<T>('POST', url, body ?? {});
export const put = <T = any>(url: string, body?: unknown) => api<T>('PUT', url, body ?? {});
export const patch = <T = any>(url: string, body?: unknown) => api<T>('PATCH', url, body ?? {});
export const del = <T = any>(url: string) => api<T>('DELETE', url);

interface CacheEntry<T> {
  at: string;
  data: T;
}

/** GET з кешем: мережа → кеш; без мережі — збережена копія з позначкою часу. */
export async function getCached<T = any>(url: string): Promise<{ data: T; stale: boolean; at: string }> {
  try {
    const data = await get<T>(url);
    void idbPut('kv', { at: new Date().toISOString(), data } satisfies CacheEntry<T>, `cache:${url}`).catch(() => undefined);
    return { data, stale: false, at: new Date().toISOString() };
  } catch (e) {
    if (e instanceof ApiError && e.offline) {
      const hit = await idbGet<CacheEntry<T>>('kv', `cache:${url}`);
      if (hit) return { data: hit.data, stale: true, at: hit.at };
    }
    throw e;
  }
}

/** Попереднє завантаження в кеш (для роботи в полі без мережі). */
export async function prefetch(urls: string[]): Promise<void> {
  await Promise.all(urls.map((u) => getCached(u).catch(() => undefined)));
}

export interface ApiState<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  stale: boolean;
  at: string | null;
  reload: () => void;
  setData: (d: T) => void;
}

export function useApi<T = any>(url: string | null, deps: unknown[] = []): ApiState<T> {
  const [state, setState] = useState<{ data: T | null; error: ApiError | null; loading: boolean; stale: boolean; at: string | null }>({
    data: null, error: null, loading: Boolean(url), stale: false, at: null
  });
  const [tick, setTick] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!url) {
      setState({ data: null, error: null, loading: false, stale: false, at: null });
      return;
    }
    setState((s) => ({ ...s, loading: true, error: null }));
    getCached<T>(url)
      .then((r) => mounted.current && setState({ data: r.data, error: null, loading: false, stale: r.stale, at: r.at }))
      .catch((e) => mounted.current && setState({ data: null, error: e instanceof ApiError ? e : new ApiError(String(e), 0, 'client'), loading: false, stale: false, at: null }));
  }, [url, tick, ...deps]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const setData = useCallback((d: T) => setState((s) => ({ ...s, data: d })), []);
  return { ...state, reload, setData };
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return 'Невідома помилка';
}

/** Помилки валідації з сервера → { шлях: повідомлення } для підсвічування полів форми. */
export function fieldErrors(e: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (e instanceof ApiError && Array.isArray(e.details)) {
    for (const i of e.details) if (i && typeof i.path === 'string' && !out[i.path]) out[i.path] = i.message;
  }
  return out;
}
