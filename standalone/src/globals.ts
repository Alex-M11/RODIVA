// Автономна версія: глобальні об'єкти Node.js (process, Buffer, setImmediate) — до завантаження серверного коду.
import { Buffer } from './shims/buffer.js';

type Env = Record<string, string | undefined>;

const g = globalThis as unknown as Record<string, unknown>;

function storedSecret(): string {
  const KEY = 'rodiva-standalone-secret';
  try {
    let s = localStorage.getItem(KEY);
    if (!s) {
      const b = new Uint8Array(32);
      crypto.getRandomValues(b);
      s = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(KEY, s);
    }
    return s;
  } catch {
    const b = new Uint8Array(32);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }
}

const env: Env = {
  NODE_ENV: 'standalone',
  DATABASE_URL: 'minisql:memory',
  PHOTO_STORAGE: 'database',
  STORAGE_DIR: '/rodiva/storage',
  SHOW_DEMO_HINT: 'true',
  JOBS_ENABLED: 'true',
  JOB_INTERVAL_SEC: '60',
  // в онлайн-перегляді мережа заблокована сайтом-хостом: погодні й супутникові завдання не запускаємо
  WEATHER_ENABLED: g.__RODIVA_PREVIEW__ ? 'false' : 'true',
  SATELLITE_ENABLED: g.__RODIVA_PREVIEW__ ? 'false' : 'true',
  TELEGRAM_MODE: 'off',
  AI_PROVIDER: 'demo',
  APP_SECRET: storedSecret(),
  TZ: 'UTC'
};

if (!g.process) {
  const started = performance.now();
  g.process = {
    env,
    argv: ['browser', '/rodiva/standalone'],
    platform: 'browser',
    version: 'v22.0.0',
    versions: { node: '22.0.0' },
    pid: 1,
    browser: true,
    cwd: () => '/rodiva',
    exit: (code?: number) => {
      throw new Error(`process.exit(${code ?? 0}) в автономній версії`);
    },
    on: () => g.process,
    once: () => g.process,
    off: () => g.process,
    emitWarning: () => undefined,
    nextTick: (fn: (...a: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => fn(...args)),
    hrtime: Object.assign(
      (prev?: [number, number]) => {
        const t = performance.now() * 1e6;
        const s = Math.floor(t / 1e9);
        const ns = Math.floor(t % 1e9);
        return prev ? [s - prev[0], ns - prev[1]] : [s, ns];
      },
      { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) }
    ),
    memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0 }),
    uptime: () => (performance.now() - started) / 1000
  };
}
if (!g.Buffer) g.Buffer = Buffer;
if (!g.setImmediate) g.setImmediate = (fn: (...a: unknown[]) => void, ...args: unknown[]) => setTimeout(() => fn(...args), 0);
if (!g.clearImmediate) g.clearImmediate = (id: number) => clearTimeout(id);
g.__RODIVA_STANDALONE__ = true;
