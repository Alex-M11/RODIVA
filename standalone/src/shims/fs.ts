// Автономна версія: node:fs для браузера — віртуальна файлова система лише для читання вбудованих файлів
// (SQL-міграції) і тимчасових записів у пам'яті. Фото зберігаються в базі (PHOTO_STORAGE=database).
import { Buffer } from './buffer.js';
import { normalize } from './path.js';

const files = new Map<string, Uint8Array | string>(Object.entries((globalThis as { __RODIVA_VFS__?: Record<string, string> }).__RODIVA_VFS__ ?? {}));

function enoent(p: string): Error {
  const e = new Error(`ENOENT: no such file or directory, '${p}'`) as Error & { code: string };
  e.code = 'ENOENT';
  return e;
}

function get(p: string, enc?: unknown): string | Buffer {
  const key = normalize(String(p));
  const v = files.get(key);
  if (v === undefined) throw enoent(key);
  const e = typeof enc === 'string' ? enc : (enc as { encoding?: string } | undefined)?.encoding;
  if (e) return typeof v === 'string' ? v : Buffer.wrap(v).toString(e);
  return typeof v === 'string' ? Buffer.from(v) : Buffer.wrap(v);
}

function list(dir: string): string[] {
  const d = normalize(String(dir)).replace(/\/+$/, '');
  const names = new Set<string>();
  for (const k of files.keys()) {
    if (k.startsWith(d + '/')) names.add(k.slice(d.length + 1).split('/')[0]);
  }
  if (!names.size) throw enoent(d);
  return [...names].sort();
}

function stat(p: string): { isFile(): boolean; isDirectory(): boolean; size: number; mtimeMs: number; mtime: Date } {
  const key = normalize(String(p));
  const v = files.get(key);
  if (v !== undefined) {
    const size = typeof v === 'string' ? new TextEncoder().encode(v).length : v.length;
    return { isFile: () => true, isDirectory: () => false, size, mtimeMs: 0, mtime: new Date(0) };
  }
  list(key);
  return { isFile: () => false, isDirectory: () => true, size: 0, mtimeMs: 0, mtime: new Date(0) };
}

export function readFileSync(p: string, enc?: unknown): string | Buffer {
  return get(p, enc);
}
export function existsSync(p: string): boolean {
  try {
    stat(p);
    return true;
  } catch {
    return false;
  }
}
export function statSync(p: string) {
  return stat(p);
}
export function readdirSync(p: string): string[] {
  return list(p);
}
export function writeFileSync(p: string, data: string | Uint8Array): void {
  files.set(normalize(String(p)), typeof data === 'string' ? data : new Uint8Array(data));
}
export function mkdirSync(): void {
  /* каталоги віртуальні */
}

export const promises = {
  async readFile(p: string, enc?: unknown) {
    return get(p, enc);
  },
  async readdir(p: string) {
    return list(p);
  },
  async stat(p: string) {
    return stat(p);
  },
  async writeFile(p: string, data: string | Uint8Array) {
    writeFileSync(p, data);
  },
  async mkdir() {
    /* каталоги віртуальні */
  },
  async rm(p: string, opts?: { force?: boolean }) {
    const key = normalize(String(p));
    if (!files.delete(key) && !opts?.force) throw enoent(key);
  },
  async unlink(p: string) {
    const key = normalize(String(p));
    if (!files.delete(key)) throw enoent(key);
  },
  async access(p: string) {
    stat(p);
  }
};

export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 };
export default { readFileSync, existsSync, statSync, readdirSync, writeFileSync, mkdirSync, promises, constants };
