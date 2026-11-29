// Автономна версія (index.html без сервера): сервер і база працюють у вкладці браузера.
// Прапорець ставить середовище standalone/src/globals.ts ще до завантаження клієнта.

export interface LocalStatus {
  persistent: boolean;
  storage: 'idb' | 'local' | null;
  savedAt: string | null;
  lastError: string | null;
  notice: string | null;
  firstRun: boolean;
  restoredFrom: string | null;
  inactive: boolean;
  build: string;
}

export interface LocalApi {
  status(): LocalStatus;
  save(): Promise<void>;
  exportBackup(password?: string | null): Promise<void>;
  backupNeedsPassword(file: File): Promise<boolean>;
  importBackup(file: File, password?: string | null): Promise<void>;
  reset(): Promise<void>;
  requestPersistence(): Promise<boolean>;
  usage(): Promise<{ usage: number; quota: number } | null>;
}

/** Підключення застосунку до сервера коледжу (apps/desktop — preload, apps/mobile — native.ts). */
export interface NativeConnect {
  platform: string;
  /** адреса сервера, з яким працює застосунок, або null — дані на цьому пристрої */
  serverUrl: string | null;
  connect(url: string): Promise<void>;
  disconnect(): Promise<void>;
}

const g = (typeof globalThis !== 'undefined' ? globalThis : {}) as {
  __RODIVA_STANDALONE__?: boolean;
  __RODIVA_PREVIEW__?: boolean;
  __RODIVA_APP__?: string;
  __RODIVA_LOCAL__?: LocalApi;
  __RODIVA_NATIVE__?: NativeConnect;
  __RODIVA_REMOTE__?: { url: string };
};

export const STANDALONE = Boolean(g.__RODIVA_STANDALONE__);
/** Автономна версія, вбудована в інший сайт для перегляду: файли, друк, мікрофон і мережа там заборонені. */
export const PREVIEW = STANDALONE && Boolean(g.__RODIVA_PREVIEW__);
/** Автономна версія у застосунку (apps/: Windows, macOS, Linux, Android, iOS): дані — на пристрої, а не «в браузері». */
export const APP = STANDALONE && !PREVIEW && Boolean(g.__RODIVA_APP__);

export function localApi(): LocalApi | null {
  return g.__RODIVA_LOCAL__ ?? null;
}

/** Застосунок працює зі спільним сервером коледжу (а не з базою на пристрої): адреса сервера. */
export const REMOTE_URL: string | null = g.__RODIVA_REMOTE__?.url ?? null;

export function nativeApi(): NativeConnect | null {
  return g.__RODIVA_NATIVE__ ?? null;
}
