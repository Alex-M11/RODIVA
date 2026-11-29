// Автономна версія RODIVA: увесь застосунок в одному файлі index.html. Сервер (той самий код API) і база
// даних (MiniSQL — вбудована SQL-база, сумісна зі схемою PostgreSQL) працюють у вкладці браузера; дані
// зберігаються в IndexedDB цього браузера. Подвійний клік по index.html — і RODIVA готова до роботи.
import './globals.js';
import { config } from '../../server/src/config.js';
import { setMiniPool } from '../../server/src/db/pool.js';
import { createMiniDatabase, MiniPool } from '../../server/src/db/minisql/pool.js';
import { migrate } from '../../server/src/db/migrate.js';
import { ensureReferenceData } from '../../server/src/db/reference.js';
import { createHandler } from '../../server/src/http/app.js';
import { buildRouter } from '../../server/src/routes.js';
import { registerCoreJobs } from '../../server/src/jobs/index.js';
import { startJobs, stopJobs } from '../../server/src/jobs/runner.js';
import { registerExtensionJobs, registerExtensions } from '../../server/src/extensions.js';
import { promises as vfs } from './shims/fs.js';
import { clearCookies, installBridge } from './bridge.js';
import { Buffer } from './shims/buffer.js';
import { decryptBackup, deleteSaved, encryptBackup, fromJson, initStorage, isEncryptedBackup, loadSaved, makeSaved, putSaved, replaceSaved, revive, toJson, type Backend, type Saved } from './persist.js';

declare const __RODIVA_BUILD__: string;

const MIGRATIONS_DIR = '/rodiva/dist/server/src/db/migrations';

type Handler = (req: unknown, res: unknown) => Promise<void>;

interface LocalState {
  persistent: boolean;
  storage: Backend | null;
  savedAt: string | null;
  /** помилка останнього збереження */
  lastError: string | null;
  /** повідомлення про запуск (наприклад, збережені дані не вдалося відкрити) */
  notice: string | null;
  firstRun: boolean;
  restoredFrom: string | null;
  inactive: boolean;
}

const state: LocalState = { persistent: false, storage: null, savedAt: null, lastError: null, notice: null, firstRun: false, restoredFrom: null, inactive: false };
let pool: MiniPool | null = null;

// ── заставка під час підготовки ─────────────────────────────────────────────
function splash(text: string): void {
  const el = document.getElementById('boot-text');
  if (el) el.textContent = text;
}

function fatal(e: unknown): void {
  const app = document.getElementById('app');
  if (!app) return;
  const msg = e instanceof Error ? e.message : String(e);
  app.innerHTML = '';
  const box = document.createElement('main');
  box.className = 'boot';
  box.innerHTML =
    '<div class="boot-card" role="alert"><h1>RODIVA не вдалося запустити</h1>' +
    '<p>Спробуйте оновити сторінку. Якщо помилка повторюється, можна скинути дані RODIVA в цьому браузері — RODIVA почне з першого налаштування.</p>' +
    '<pre class="boot-err"></pre>' +
    '<p class="boot-actions"><button type="button" id="boot-retry">Оновити сторінку</button> <button type="button" id="boot-reset">Скинути дані й почати заново</button></p></div>';
  box.querySelector('.boot-err')!.textContent = msg;
  app.appendChild(box);
  document.getElementById('boot-retry')!.onclick = () => location.reload();
  const resetBtn = document.getElementById('boot-reset')!;
  resetBtn.onclick = async () => {
    // підтвердження другим натисканням: браузерні діалоги можуть бути заборонені (сторінка, вбудована в інший сайт)
    if (resetBtn.dataset.armed !== '1') {
      resetBtn.dataset.armed = '1';
      resetBtn.textContent = 'Натисніть ще раз: усі дані в цьому браузері буде видалено';
      return;
    }
    try {
      await initStorage();
      await deleteSaved();
    } catch {
      /* сховище недоступне — нічого видаляти */
    }
    clearCookies();
    location.reload();
  };
}

// ── збереження ──────────────────────────────────────────────────────────────
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saving: Promise<void> | null = null;
let dirty = false;

async function saveNow(): Promise<void> {
  if (!pool || !state.persistent || state.inactive) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (saving) await saving;
  if (!dirty) return;
  dirty = false;
  saving = (async () => {
    try {
      const s = makeSaved(pool!.db, __RODIVA_BUILD__);
      await putSaved(s);
      state.savedAt = s.savedAt;
      state.lastError = null;
    } catch (e) {
      dirty = true;
      const quota = (e as Error)?.name === 'QuotaExceededError' || /quota/i.test((e as Error)?.message ?? '');
      state.lastError = quota
        ? state.storage === 'local'
          ? 'Сховище браузера для сторінок з диска заповнене (близько 5 МБ) — нові зміни не зберігаються. Збережіть резервну копію й відкрийте RODIVA в Chrome або Edge, де місця значно більше.'
          : 'Браузеру забракло місця для даних RODIVA. Звільніть місце на диску або видаліть зайві фото.'
        : (e as Error).message;
      console.warn('[RODIVA] не вдалося зберегти дані:', e);
    } finally {
      saving = null;
    }
  })();
  await saving;
}

/**
 * Закриття чи оновлення сторінки: знімок записується одразу, без очікування попереднього запису
 * (IndexedDB виконує записи по черзі). Інакше оновлення сторінки за мить після зміни (наприклад, одразу після
 * першого налаштування) встигало вивантажити сторінку раніше, ніж почався запис, — і зміна губилася.
 */
function saveOnExit(): void {
  if (!pool || !state.persistent || state.inactive || !dirty) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  dirty = false;
  try {
    putSaved(makeSaved(pool.db, __RODIVA_BUILD__)).catch((e) => {
      dirty = true;
      console.warn('[RODIVA] не вдалося зберегти дані:', e);
    });
  } catch (e) {
    dirty = true;
    console.warn('[RODIVA] не вдалося зберегти дані:', e);
  }
}

function scheduleSave(): void {
  dirty = true;
  if (!state.persistent || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveNow();
  }, 400);
}

// ── одна активна вкладка ────────────────────────────────────────────────────
const TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
const K_CLAIM = 'rodiva-standalone-active';
const K_ALIVE = 'rodiva-standalone-alive';
const K_ACK = 'rodiva-standalone-ack';
let heartbeat: ReturnType<typeof setInterval> | null = null;

function lsGet(k: string): any {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null');
  } catch {
    return null;
  }
}
function lsSet(k: string, v: unknown): void {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* без localStorage — без координації вкладок */
  }
}

/** Стати активною вкладкою; якщо інша вкладка працює — дочекатися, поки вона збереже свої зміни. */
async function claimTab(): Promise<void> {
  const alive = lsGet(K_ALIVE);
  lsSet(K_CLAIM, { id: TAB_ID, at: Date.now() });
  if (alive && alive.id !== TAB_ID && Date.now() - alive.at < 6000) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, 2500);
      function done() {
        clearTimeout(t);
        window.removeEventListener('storage', onAck);
        resolve();
      }
      function onAck(e: StorageEvent) {
        if (e.key === K_ACK && lsGet(K_ACK)?.for === TAB_ID) done();
      }
      window.addEventListener('storage', onAck);
    });
  }
  lsSet(K_ALIVE, { id: TAB_ID, at: Date.now() });
  heartbeat = setInterval(() => lsSet(K_ALIVE, { id: TAB_ID, at: Date.now() }), 2000);
  window.addEventListener('storage', (e) => {
    if (e.key !== K_CLAIM || state.inactive) return;
    const c = lsGet(K_CLAIM);
    if (c && c.id !== TAB_ID) void deactivate(c.id);
  });
}

async function deactivate(by: string): Promise<void> {
  try {
    await saveNow();
  } finally {
    state.inactive = true;
    stopJobs();
    if (heartbeat) clearInterval(heartbeat);
    lsSet(K_ACK, { for: by, at: Date.now() });
    showInactive();
  }
}

function showInactive(): void {
  if (document.getElementById('rodiva-inactive')) return;
  const d = document.createElement('div');
  d.id = 'rodiva-inactive';
  d.className = 'boot-overlay';
  d.setAttribute('role', 'alertdialog');
  d.setAttribute('aria-modal', 'true');
  d.setAttribute('aria-labelledby', 'rodiva-inactive-h');
  d.innerHTML =
    '<div class="boot-card"><h1 id="rodiva-inactive-h">RODIVA відкрито в іншій вкладці</h1>' +
    '<p>Дані RODIVA зберігаються в цьому браузері, тож працювати з ними можна лише в одній вкладці або вікні — інакше зміни розійдуться. Ця вкладка призупинена, усі її зміни збережено.</p>' +
    '<p class="boot-actions"><button type="button" id="rodiva-here">Працювати тут</button></p></div>';
  document.body.appendChild(d);
  const b = document.getElementById('rodiva-here') as HTMLButtonElement;
  b.onclick = () => location.reload();
  b.focus();
}

// ── підготовка бази ─────────────────────────────────────────────────────────
async function applyMigrationFiles(names: Set<string>): Promise<void> {
  const files = (await vfs.readdir(MIGRATIONS_DIR)).filter((f) => names.has(f)).sort();
  for (const f of files) {
    const sql = (await vfs.readFile(`${MIGRATIONS_DIR}/${f}`, 'utf8')) as string;
    const c = await pool!.connect();
    try {
      await c.query('BEGIN');
      await c.query(sql);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
  }
}

function freshPool(): MiniPool {
  const p = new MiniPool(createMiniDatabase());
  setMiniPool(p);
  pool = p;
  return p;
}

/**
 * Файл з іншого пристрою чи давній: чи повний він для своєї версії схеми. Кожна таблиця, яку створюють його
 * міграції, мусить бути в копії з усіма стовпцями, а рядки — відповідати стовпцям. Інакше відсутнє тихо
 * стало б порожнім.
 */
function checkComplete(p: MiniPool, saved: Saved): void {
  const tables = saved.data.tables;
  const missing: string[] = [];
  for (const t of p.db.tables.values()) {
    const td = tables[t.name];
    if (!td) {
      missing.push(t.name);
      continue;
    }
    if (!Array.isArray(td.cols) || !Array.isArray(td.rows)) throw new Error(`Таблиця ${t.name} пошкоджена`);
    const lost = t.cols.filter((c) => !td.cols.includes(c.name)).map((c) => c.name);
    if (lost.length) throw new Error(`У таблиці ${t.name} бракує стовпців: ${lost.join(', ')}`);
    if (td.rows.some((r) => !Array.isArray(r) || r.length !== td.cols.length)) throw new Error(`Рядки таблиці ${t.name} пошкоджені`);
  }
  if (missing.length) throw new Error(`У копії бракує таблиць: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''}`);
  const users = tables.users?.rows.length ?? 0;
  if (!users) throw new Error('У копії немає жодного користувача');
}

async function restore(saved: Saved, opts: { strict?: boolean } = {}): Promise<void> {
  const p = freshPool();
  const sm = saved.data.tables.schema_migrations;
  if (!sm) throw new Error('У збережених даних немає переліку міграцій');
  const nameIdx = sm.cols.indexOf('name');
  const applied = new Set(sm.rows.map((r) => String(r[nameIdx])));
  await p.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  await applyMigrationFiles(applied);
  if (opts.strict) checkComplete(p, saved);
  p.db.restore(revive(p.db, saved.data));
  // нові міграції з оновленої версії RODIVA — поверх збережених даних
  const added = await migrate({ quiet: true });
  if (added.length) {
    // оновлена версія RODIVA: нові джерела й перевірені стартові значення довідника (змінене агрономом не чіпається)
    await ensureReferenceData(p as unknown as Parameters<typeof ensureReferenceData>[0]);
    dirty = true;
  }
}

async function fresh(): Promise<void> {
  const p = freshPool();
  splash('Перший запуск: створюю базу даних');
  await migrate({ quiet: true });
  // лише довідники; далі — майстер першого налаштування (або демо-дані на вибір користувача)
  await ensureReferenceData(p as unknown as Parameters<typeof ensureReferenceData>[0]);
  state.firstRun = true;
  dirty = true;
}

async function boot(): Promise<Handler> {
  splash('Готую RODIVA');
  state.storage = await initStorage();
  state.persistent = state.storage !== null;
  if (state.persistent) await claimTab();
  let saved: Saved | null = null;
  if (state.persistent) {
    try {
      saved = await loadSaved();
    } catch (e) {
      console.warn('[RODIVA] збережені дані не прочитано:', e);
    }
  }
  if (saved) {
    splash('Відкриваю ваші дані');
    try {
      await restore(saved);
      state.savedAt = saved.savedAt;
      state.restoredFrom = saved.savedAt;
    } catch (e) {
      // пошкоджені або несумісні дані: зберігаємо копію для розбору й починаємо з першого налаштування
      console.error('[RODIVA] не вдалося відновити дані:', e);
      try {
        await putSaved(saved, `broken-${Date.now()}`);
      } catch {
        /* ігноруємо */
      }
      state.notice = `Збережені дані не вдалося відкрити (${(e as Error).message}). Їхню копію залишено в браузері, RODIVA почала з першого налаштування.`;
      clearCookies();
      await fresh();
    }
  } else {
    await fresh();
  }
  pool!.db.changeListener = scheduleSave;
  if (dirty) await saveNow();

  // адреси в посиланнях (скидання пароля тощо) — на цей самий файл
  config.publicUrl = location.href.split('#')[0] + '#';
  registerExtensions();
  const handle = createHandler(buildRouter()) as Handler;
  if (!state.inactive) {
    registerCoreJobs();
    registerExtensionJobs();
    startJobs(config.jobIntervalSec);
  }
  return async (req, res) => {
    if (state.inactive) {
      const r = res as { writeHead(s: number, h: Record<string, string>): void; end(b: string): void };
      r.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      r.end(JSON.stringify({ error: { code: 'inactive_tab', message: 'RODIVA відкрито в іншій вкладці — працюйте там або натисніть «Працювати тут».' } }));
      return;
    }
    await handle(req, res);
    // зміна (запис, налаштування, пароль) зберігається одразу, а не через 0,4 с: сторінку можуть оновити
    // чи закрити відразу після відповіді, а запис, початий під час вивантаження, браузер може скасувати
    if (dirty && (req as { method?: string }).method !== 'GET') await saveNow();
  };
}

// ── API для сторінки налаштувань («Дані в цьому браузері») ──────────────────
function download(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const localApi = {
  status(): LocalState & { build: string } {
    return { ...state, build: __RODIVA_BUILD__ };
  },
  async save(): Promise<void> {
    dirty = true;
    await saveNow();
  },
  /** password — копія зашифрована (рекомендовано); null — відкритий файл (користувач свідомо обрав). */
  async exportBackup(password: string | null = null): Promise<void> {
    if (!pool) return;
    const s = makeSaved(pool.db, __RODIVA_BUILD__);
    const stamp = s.savedAt.slice(0, 16).replace(/[:T]/g, '-');
    if (!password) {
      // відкритий файл — без секретів двофакторного входу (ключі TOTP, коди відновлення): хто знайде файл,
      // не отримає другого фактора; після відновлення двофакторний вхід налаштовують заново
      const u = s.data.tables.users;
      if (u) {
        const blank: Record<string, unknown> = { mfa_secret_enc: null, mfa_pending_enc: null, mfa_recovery: [], mfa_enabled_at: null };
        const idx = Object.keys(blank).map((c) => [u.cols.indexOf(c), blank[c]] as const).filter(([i]) => i >= 0);
        s.data.tables.users = { ...u, rows: u.rows.map((r) => { const row = [...r]; for (const [i, v] of idx) row[i] = v; return row; }) };
      }
    }
    const json = toJson(s);
    if (password) download(`RODIVA-backup-${stamp}-encrypted.json`, new Blob([await encryptBackup(json, password)], { type: 'application/json' }));
    else download(`RODIVA-backup-${stamp}.json`, new Blob([json], { type: 'application/json' }));
  },
  /** Чи потрібен пароль, щоб відкрити цей файл. */
  async backupNeedsPassword(file: File): Promise<boolean> {
    return isEncryptedBackup(await file.text());
  },
  async importBackup(file: File, password: string | null = null): Promise<void> {
    let text = await file.text();
    if (isEncryptedBackup(text)) {
      if (!password) throw new Error('Копія зашифрована — введіть пароль');
      text = await decryptBackup(text, password);
    }
    const saved = fromJson(text);
    if (!state.persistent) throw new Error('Цей браузер не дозволяє зберігати дані сторінки — відновлення неможливе');
    const current = pool;
    if (!current) throw new Error('RODIVA ще не запущено');
    // 1. Спершу пробне відновлення в окрему базу: поточні дані не чіпаємо, доки файл не доведе, що відкривається
    //    (версія, міграції, таблиці). На час перевірки запити до RODIVA призупинено.
    const wasInactive = state.inactive;
    const wasDirty = dirty;
    state.inactive = true;
    stopJobs();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    // за будь-якої помилки — назад у робочий стан з поточною базою
    const resume = () => {
      pool = current;
      setMiniPool(current);
      dirty = wasDirty;
      state.inactive = wasInactive;
      if (!wasInactive) startJobs(config.jobIntervalSec);
    };
    try {
      await restore(saved, { strict: true });
    } catch (e) {
      resume();
      throw new Error(`Файл не відкривається (${(e as Error).message}). Поточні дані не змінено.`);
    }
    // 2. Файл годиться. Одним записом: поточна база — під «до відновлення», відновлена — на її місце
    pool = current;
    setMiniPool(current);
    try {
      await replaceSaved(saved, makeSaved(current.db, __RODIVA_BUILD__), 'before-import');
    } catch (e) {
      resume();
      throw new Error(`Не вдалося записати відновлені дані (${(e as Error).message}). Поточні дані не змінено.`);
    }
    clearCookies();
    location.reload();
  },
  async reset(): Promise<void> {
    if (saveTimer) clearTimeout(saveTimer);
    state.inactive = true;
    stopJobs();
    if (state.persistent) await deleteSaved();
    clearCookies();
    location.reload();
  },
  async requestPersistence(): Promise<boolean> {
    try {
      return (await navigator.storage?.persist?.()) ?? false;
    } catch {
      return false;
    }
  },
  async usage(): Promise<{ usage: number; quota: number } | null> {
    try {
      const e = await navigator.storage?.estimate?.();
      return e ? { usage: e.usage ?? 0, quota: e.quota ?? 0 } : null;
    } catch {
      return null;
    }
  }
};
// ── режим «через сервер коледжу» (застосунок для телефона) ─────────────────
// Застосунок може працювати не з базою на пристрої, а зі спільним сервером RODIVA коледжу: запити /api/… той самий
// міст передає серверу через нативний HTTP (apps/mobile/src/native.ts), cookie сесії — у тому ж сховищі.
interface RemoteServer {
  url: string;
  request(o: { method: string; path: string; headers: Record<string, string>; body: Uint8Array | null }): Promise<{ status: number; headers: Record<string, string | string[]>; body: Uint8Array }>;
}

const remote = (globalThis as unknown as { __RODIVA_REMOTE__?: RemoteServer }).__RODIVA_REMOTE__ ?? null;

/** Заголовки, які описують передачу між пристроєм і сервером, а не сам вміст відповіді. */
const HOP_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive']);

async function remoteBoot(server: RemoteServer): Promise<Handler> {
  splash('Підключаюся до сервера коледжу');
  return async (req, res) => {
    const r = req as { method: string; url: string; headers: Record<string, string>; on(ev: string, cb: (x?: unknown) => void): unknown };
    const body = await new Promise<Buffer>((resolve) => {
      const parts: Uint8Array[] = [];
      r.on('data', (c) => parts.push(c as Uint8Array));
      r.on('end', () => resolve(Buffer.concat(parts)));
    });
    const headers = { ...r.headers };
    delete headers.host;
    delete headers['content-length'];
    let out;
    try {
      out = await server.request({ method: r.method, path: r.url, headers, body: body.length ? body : null });
    } catch (e) {
      // як без мережі: клієнт RODIVA ставить записи в чергу й надсилає їх, щойно сервер знову доступний
      throw new TypeError(`Немає зв’язку з сервером коледжу (${(e as Error).message})`);
    }
    const h: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(out.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) h[k.toLowerCase()] = v;
    const w = res as { writeHead(s: number, h: Record<string, string | string[]>): void; end(b?: Uint8Array): void };
    w.writeHead(out.status, h);
    w.end(out.body);
  };
}

if (!remote) (globalThis as unknown as { __RODIVA_LOCAL__: typeof localApi }).__RODIVA_LOCAL__ = localApi;

window.addEventListener('pagehide', () => {
  saveOnExit();
  // наступне відкриття (оновлення сторінки) не чекатиме відповіді від цієї вкладки
  if (!state.inactive && heartbeat) lsSet(K_ALIVE, { id: TAB_ID, at: 0 });
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveOnExit();
});

// ── старт ───────────────────────────────────────────────────────────────────
const started = remote ? remoteBoot(remote) : boot();
installBridge(started);
started.then(
  async () => {
    // перехід на маршрут застосунку з хешем (#/…), якщо відкрито «голий» index.html
    // (у вбудованому вікні srcdoc/blob: History API може бути заборонений — тоді пробуємо хеш, а ні — то й так)
    if (!location.hash || !location.hash.startsWith('#/')) {
      try {
        history.replaceState(null, '', `${location.href.split('#')[0]}#/`);
      } catch {
        try {
          location.hash = '/';
        } catch {
          /* застосунок відкриє головну й без зміни адреси */
        }
      }
    }
    await import('../../web/src/main.js');
  },
  (e) => {
    console.error('[RODIVA] запуск не вдався:', e);
    fatal(e);
  }
);
