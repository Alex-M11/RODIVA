// IndexedDB: кеш даних для офлайн-перегляду, черга подій синхронізації, фото до відправки (ТЗ §19.1).
const DB_NAME = 'rodiva';
const DB_VERSION = 1;
export type StoreName = 'kv' | 'outbox' | 'blobs';

let dbPromise: Promise<IDBDatabase> | null = null;

// Запасний варіант, коли IndexedDB недоступна (приватний режим, сторінка в ізольованому iframe, заборона
// сховища): ті самі операції в пам'яті вкладки — застосунок працює, але черга й фото живуть до закриття вкладки.
const KEY_PATH: Partial<Record<StoreName, string>> = { outbox: 'client_event_id', blobs: 'id' };
const memory = new Map<StoreName, Map<IDBValidKey, unknown>>();
let volatile = false;

function mem(store: StoreName): Map<IDBValidKey, unknown> {
  let m = memory.get(store);
  if (!m) memory.set(store, (m = new Map()));
  return m;
}

/** true — сховище пристрою недоступне, дані черги лише в пам'яті вкладки. */
export function idbVolatile(): boolean {
  return volatile;
}

function open(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    // деякі браузери в ізольованих фреймах не відповідають зовсім — не чекаємо вічно
    const timer = setTimeout(() => reject(new Error('IndexedDB не відповідає')), 4000);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'client_event_id' });
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error);
    };
  });
  return dbPromise;
}

/** База або null, якщо працюємо в пам'яті. */
async function db(): Promise<IDBDatabase | null> {
  if (volatile) return null;
  try {
    return await open();
  } catch {
    volatile = true;
    return null;
  }
}

function wrap<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export async function idbGet<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
  try {
    const d = await db();
    if (!d) return mem(store).get(key) as T | undefined;
    return await wrap(d.transaction(store, 'readonly').objectStore(store).get(key));
  } catch {
    return undefined;
  }
}

export async function idbPut(store: StoreName, value: unknown, key?: IDBValidKey): Promise<void> {
  const d = await db();
  if (!d) {
    const kp = KEY_PATH[store];
    mem(store).set(kp ? ((value as Record<string, IDBValidKey>)[kp]) : key!, value);
    return;
  }
  await wrap(d.transaction(store, 'readwrite').objectStore(store).put(value, key));
}

export async function idbDelete(store: StoreName, key: IDBValidKey): Promise<void> {
  const d = await db();
  if (!d) {
    mem(store).delete(key);
    return;
  }
  await wrap(d.transaction(store, 'readwrite').objectStore(store).delete(key));
}

export async function idbAll<T>(store: StoreName): Promise<T[]> {
  try {
    const d = await db();
    if (!d) return [...mem(store).values()] as T[];
    return await wrap(d.transaction(store, 'readonly').objectStore(store).getAll());
  } catch {
    return [];
  }
}

export async function idbClear(store: StoreName): Promise<void> {
  const d = await db();
  if (!d) {
    mem(store).clear();
    return;
  }
  await wrap(d.transaction(store, 'readwrite').objectStore(store).clear());
}

export async function idbKeys(store: StoreName): Promise<IDBValidKey[]> {
  try {
    const d = await db();
    if (!d) return [...mem(store).keys()];
    return await wrap(d.transaction(store, 'readonly').objectStore(store).getAllKeys());
  } catch {
    return [];
  }
}
