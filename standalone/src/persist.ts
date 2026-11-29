// Автономна версія: збереження бази в IndexedDB цього браузера (знімок після кожної зміни, з затримкою),
// резервна копія у файл і відновлення з файлу.
import { Buffer } from './shims/buffer.js';
import type { Database, SnapshotData } from '../../server/src/db/minisql/engine.js';
import { Interval } from '../../server/src/db/minisql/values.js';

const DB_NAME = 'rodiva-standalone';
const STORE = 'snapshots';
const KEY = 'main';
export const FORMAT = 'rodiva-standalone-db';
export const FORMAT_VERSION = 1;

export interface Saved {
  format: typeof FORMAT;
  version: number;
  build: string;
  savedAt: string;
  data: SnapshotData;
}

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB недоступна'));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch (e) {
      reject(e);
      return;
    }
    // в ізольованих фреймах деякі браузери не відповідають зовсім — тоді запасне сховище
    const timer = setTimeout(() => reject(new Error('IndexedDB не відповідає')), 4000);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error ?? new Error('IndexedDB недоступна'));
    };
    req.onblocked = () => {
      clearTimeout(timer);
      reject(new Error('IndexedDB заблокована іншою вкладкою'));
    };
  });
  return dbp;
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const r = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(r.result);
        t.onerror = () => reject(t.error ?? r.error);
        t.onabort = () => reject(t.error ?? new Error('Запис у сховище браузера скасовано'));
      })
  );
}

/**
 * Де зберігати: IndexedDB (основне сховище, сотні МБ) або localStorage (запасний варіант для браузерів,
 * що не дають IndexedDB сторінкам з диска; близько 5 МБ), або ніде (приватне вікно тощо).
 */
export type Backend = 'idb' | 'local';
let backend: Backend | null = null;

export async function initStorage(): Promise<Backend | null> {
  try {
    const db = await open();
    // перевірка, що запис справді можливий (деякі браузери відкривають базу, але не дають писати)
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, 'readonly');
      t.objectStore(STORE).count();
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
    backend = 'idb';
  } catch {
    try {
      localStorage.setItem(`${LS_KEY}-probe`, '1');
      localStorage.removeItem(`${LS_KEY}-probe`);
      backend = 'local';
    } catch {
      backend = null;
    }
  }
  return backend;
}

const LS_KEY = 'rodiva-standalone-db';

export async function loadSaved(key = KEY): Promise<Saved | null> {
  if (backend === 'local') {
    const text = localStorage.getItem(key === KEY ? LS_KEY : `${LS_KEY}-${key}`);
    return text ? fromJson(text) : null;
  }
  if (backend !== 'idb') return null;
  const v = (await tx('readonly', (s) => s.get(key))) as Saved | undefined;
  return v && v.format === FORMAT ? v : null;
}

export async function putSaved(saved: Saved, key = KEY): Promise<void> {
  if (backend === 'local') {
    localStorage.setItem(key === KEY ? LS_KEY : `${LS_KEY}-${key}`, toJson(saved));
    return;
  }
  if (backend !== 'idb') throw new Error('Сховище браузера недоступне');
  await tx('readwrite', (s) => s.put(saved, key));
}

/**
 * Відновлення з файлу одним записом: поточна база йде під ключ «до відновлення», відновлена — на місце поточної.
 * IndexedDB — одна транзакція (або обидва записи, або жодного); localStorage — з поверненням старого при помилці.
 */
export async function replaceSaved(next: Saved, previous: Saved, previousKey: string): Promise<void> {
  if (backend === 'local') {
    const mainKey = LS_KEY;
    const prevKey = `${LS_KEY}-${previousKey}`;
    const old = localStorage.getItem(mainKey);
    try {
      localStorage.setItem(prevKey, toJson(previous));
      localStorage.setItem(mainKey, toJson(next));
    } catch (e) {
      if (old !== null) localStorage.setItem(mainKey, old);
      throw e;
    }
    return;
  }
  if (backend !== 'idb') throw new Error('Сховище браузера недоступне');
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(STORE, 'readwrite');
    const s = t.objectStore(STORE);
    s.put(previous, previousKey);
    s.put(next, KEY);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error ?? new Error('Запис у сховище браузера скасовано'));
  });
}

export async function deleteSaved(key = KEY): Promise<void> {
  if (backend === 'local') {
    localStorage.removeItem(key === KEY ? LS_KEY : `${LS_KEY}-${key}`);
    return;
  }
  if (backend !== 'idb') return;
  await tx('readwrite', (s) => s.delete(key));
}

export function makeSaved(db: Database, build: string): Saved {
  return { format: FORMAT, version: FORMAT_VERSION, build, savedAt: new Date().toISOString(), data: db.snapshot() };
}

/** Повернути типи значень після IndexedDB / JSON за типами стовпців (bytea → Buffer, interval → Interval). */
export function revive(db: Database, data: SnapshotData): SnapshotData {
  for (const [name, td] of Object.entries(data.tables)) {
    const t = db.tables.get(name);
    if (!t) continue;
    td.cols.forEach((c, i) => {
      const col = t.colMap.get(c);
      if (!col) return;
      const type = col.type.name;
      if (type === 'bytea') {
        for (const row of td.rows) {
          const v = row[i];
          if (v instanceof Uint8Array) row[i] = Buffer.wrap(v);
        }
      } else if (type === 'interval') {
        for (const row of td.rows) {
          const v = row[i] as { months?: number; days?: number; ms?: number } | null;
          if (v && typeof v === 'object' && !(v instanceof Interval)) row[i] = new Interval(v.months ?? 0, v.days ?? 0, v.ms ?? 0);
        }
      }
    });
  }
  return data;
}

// ── резервна копія у файл (JSON з позначками типів) ─────────────────────────
export function toJson(saved: Saved): string {
  return JSON.stringify(saved, function (this: Record<string, unknown>, key: string, value: unknown) {
    const raw = this[key];
    if (raw instanceof Date) return { $date: raw.toISOString() };
    if (raw instanceof Uint8Array) return { $bytes: Buffer.wrap(raw).toString('base64') };
    if (raw instanceof Interval) return { $interval: [raw.months, raw.days, raw.ms] };
    if (key !== '$obj' && raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const keys = Object.keys(raw);
      if (keys.length === 1 && keys[0].startsWith('$')) return { $obj: value };
    }
    return value;
  });
}

export function fromJson(text: string): Saved {
  const v = JSON.parse(text, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (keys.length === 1) {
        if (keys[0] === '$date') return new Date(value.$date);
        if (keys[0] === '$bytes') return Buffer.from(value.$bytes, 'base64');
        if (keys[0] === '$interval') return new Interval(value.$interval[0], value.$interval[1], value.$interval[2]);
        if (keys[0] === '$obj') return value.$obj;
      }
    }
    return value;
  }) as Saved;
  if (!v || v.format !== FORMAT || !v.data?.tables) throw new Error('Це не файл резервної копії RODIVA');
  if (v.version !== FORMAT_VERSION) throw new Error(`Копію створено несумісною версією формату (${String(v.version)}) — оновіть RODIVA`);
  return v;
}

// ── Зашифрована резервна копія (пароль → PBKDF2-SHA256 → AES-256-GCM, Web Crypto браузера) ─────────────────
// У копії — уся база: записи, акаунти (хеші паролів), ключі двофакторного входу. Відкритий файл на флешці чи в
// пошті віддав би їх кожному; зашифрований без пароля не прочитати, а зміну файлу GCM виявляє при відновленні.
export const ENCRYPTED_FORMAT = 'rodiva-standalone-encrypted';
const PBKDF2_ITERATIONS = 600_000;

interface EncryptedBackup {
  format: typeof ENCRYPTED_FORMAT;
  version: 1;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  cipher: { name: 'AES-GCM'; iv: string };
  data: string;
}

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Цей браузер не підтримує шифрування копії (Web Crypto) — відкрийте RODIVA у свіжому Chrome, Edge, Firefox чи Safari');
  return s;
}

async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', new TextEncoder().encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export function isEncryptedBackup(text: string): boolean {
  try {
    return (JSON.parse(text) as { format?: string }).format === ENCRYPTED_FORMAT;
  } catch {
    return false;
  }
}

export async function encryptBackup(json: string, password: string): Promise<string> {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);
  const data = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(json)));
  const out: EncryptedBackup = {
    format: ENCRYPTED_FORMAT,
    version: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt: Buffer.from(salt).toString('base64') },
    cipher: { name: 'AES-GCM', iv: Buffer.from(iv).toString('base64') },
    data: Buffer.from(data).toString('base64')
  };
  return JSON.stringify(out);
}

export async function decryptBackup(text: string, password: string): Promise<string> {
  const e = JSON.parse(text) as EncryptedBackup;
  if (e.format !== ENCRYPTED_FORMAT || e.version !== 1 || e.kdf?.name !== 'PBKDF2' || e.cipher?.name !== 'AES-GCM') throw new Error('Невідомий формат зашифрованої копії');
  const iterations = Math.min(Math.max(Number(e.kdf.iterations) || 0, 100_000), 5_000_000);
  const key = await deriveKey(password, new Uint8Array(Buffer.from(e.kdf.salt, 'base64')), iterations);
  try {
    const plain = await subtle().decrypt({ name: 'AES-GCM', iv: new Uint8Array(Buffer.from(e.cipher.iv, 'base64')) }, key, new Uint8Array(Buffer.from(e.data, 'base64')));
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('Неправильний пароль або файл пошкоджено');
  }
}
