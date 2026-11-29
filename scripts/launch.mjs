#!/usr/bin/env node
// Запуск RODIVA одним кліком на власному комп’ютері (Windows / macOS / Linux).
// Викликається з RODIVA-Windows.bat, RODIVA-macOS.command, RODIVA-Linux.sh або: node scripts/launch.mjs
//
// Що робить:
//  1. перевіряє Node.js, за потреби встановлює залежності й збирає застосунок;
//  2. база даних: DATABASE_URL з .env (якщо працює) або вбудований PostgreSQL у папці storage/postgres —
//     з пакета embedded-postgres (ставиться автоматично) чи з уже встановленого PostgreSQL;
//  3. застосовує міграції; при першому запуску відкриває майстер налаштування (демо-дані — лише з RODIVA_DEMO=1);
//  4. запускає сервер на вільному порту (8080…) і відкриває браузер.
// За замовчуванням лише цей комп’ютер: сервер і база слухають 127.0.0.1.
// Режим LAN (--lan, RODIVA_LAN=1 або файли RODIVA-*-LAN): телефони й комп’ютери мережі коледжу відкривають RODIVA
// за https:// з власним сертифікатом RODIVA (GPS і робота без інтернету на телефоні); база — як і раніше, лише локально.
// Зупинка — Ctrl+C або закрити вікно.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collect, latestSnapshotAge, offsiteCopy, pruneSnapshots, stamp, writeBackup } from './backup-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);
const WIN = process.platform === 'win32';
const STORAGE = path.join(ROOT, 'storage');
// PostgreSQL для Windows погано працює з кирилицею в шляху до даних — тоді база живе в C:\ProgramData\RODIVA
const NON_ASCII = /[^\x00-\x7F]/.test(STORAGE);
const DB_BASE = WIN && NON_ASCII
  ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'RODIVA', createHash('sha256').update(ROOT).digest('hex').slice(0, 10))
  : STORAGE;
const DB_DIR = path.join(DB_BASE, 'postgres');
const DB_LOG = path.join(DB_BASE, 'postgres.log');
const STATE_FILE = path.join(STORAGE, 'local-launch.json');
const DEMO_PASSWORD = 'Pole-2026-demo';

const c = process.stdout.isTTY && !process.env.NO_COLOR ? { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', b: '\x1b[1m', d: '\x1b[2m', x: '\x1b[0m' } : { g: '', y: '', r: '', b: '', d: '', x: '' };
const step = (s) => console.log(`${c.g}●${c.x} ${s}`);
const note = (s) => console.log(`  ${c.d}${s}${c.x}`);
const warn = (s) => console.log(`${c.y}!${c.x} ${s}`);
function fail(msg, hint) {
  console.error(`\n${c.r}✖ ${msg}${c.x}`);
  if (hint) console.error(`  ${hint}`);
  console.error('');
  process.exit(1);
}

// ── 1. Node.js ───────────────────────────────────────────────────────────────
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 12)) {
  fail(`Потрібен Node.js 22.12 або новіший (зараз ${process.versions.node}).`, 'Завантажте LTS-версію з https://nodejs.org/uk/download і запустіть RODIVA ще раз.');
}

console.log(`\n${c.b}RODIVA — запуск на цьому комп’ютері${c.x}\n`);
mkdirSync(STORAGE, { recursive: true });
mkdirSync(DB_BASE, { recursive: true });
if (WIN && NON_ASCII) note(`Шлях до папки містить кирилицю — базу даних розміщено в ${DB_BASE}. Якщо щось не запуститься, перемістіть RODIVA, наприклад, у C:\\RODIVA.`);

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}
const state = readState();
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });

/** .env (необов’язковий) — ті самі правила, що й у сервера. */
function readDotEnv() {
  const out = {};
  try {
    for (const line of readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch {
    /* немає .env */
  }
  return out;
}
const dotenv = readDotEnv();
const setting = (k) => process.env[k] ?? dotenv[k] ?? '';

function openBrowser(url) {
  if (process.env.RODIVA_NO_BROWSER) return;
  const opener = WIN ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(opener[0], opener[1], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
  } catch {
    /* відкрийте адресу вручну */
  }
}

// Уже запущено (наприклад, двічі клацнули ярлик) — просто відкриваємо браузер
if (state.appPort) {
  try {
    const r = await fetch(`http://localhost:${state.appPort}/healthz`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      console.log(`RODIVA вже працює: http://localhost:${state.appPort}/ — відкриваю браузер.`);
      openBrowser(`http://localhost:${state.appPort}/`);
      process.exit(0);
    }
  } catch {
    /* не запущено */
  }
}

function npm(args, label) {
  step(label);
  const r = spawnSync(WIN ? 'npm.cmd' : 'npm', args, { stdio: 'inherit', shell: WIN, cwd: ROOT, env: process.env });
  return r.status === 0;
}

// ── 2. Залежності й збірка ───────────────────────────────────────────────────
const built = existsSync(path.join(ROOT, 'dist', 'server', 'src', 'main.js')) && existsSync(path.join(ROOT, 'dist', 'public', 'index.html'));
if (!built) {
  // Збірці потрібен TypeScript (devDependencies)
  if (!existsSync(path.join(ROOT, 'node_modules', 'typescript'))) {
    if (!npm(['install', '--no-audit', '--no-fund'], 'Встановлюю залежності (потрібен інтернет, лише перший раз)…')) fail('Не вдалося встановити залежності.', 'Перевірте інтернет і запустіть ще раз.');
  }
  step('Збираю застосунок…');
  const r = spawnSync(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) fail('Збірка не вдалася — подробиці вище.');
} else if (!existsSync(path.join(ROOT, 'node_modules', 'pg'))) {
  if (!npm(['install', '--omit=dev', '--no-audit', '--no-fund'], 'Встановлюю залежності (потрібен інтернет, лише перший раз)…')) fail('Не вдалося встановити залежності.', 'Перевірте інтернет і запустіть ще раз.');
}

const require = createRequire(path.join(ROOT, 'package.json'));
const pg = require('pg');

function freePort(start, end = start + 50, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      if (p > end) return reject(new Error('Немає вільного порту'));
      const srv = net.createServer();
      srv.once('error', () => tryPort(p + 1));
      srv.once('listening', () => srv.close(() => resolve(p)));
      srv.listen(p, host);
    };
    tryPort(start);
  });
}

/** IPv4-адреси цього комп’ютера в локальній мережі: спершу звичайні Wi-Fi/Ethernet, віртуальні адаптери — в кінці. */
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const virtual = /docker|veth|vbox|virtualbox|vmnet|vmware|virtual|hyper-v|vethernet|wsl|br-|tailscale|zerotier|utun/i.test(name);
      const priv = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
      out.push({ address: a.address, score: (virtual ? 10 : 0) + (priv ? 0 : 5) + (a.address.startsWith('192.168.') ? 0 : 1) });
    }
  }
  return [...new Set(out.sort((x, y) => x.score - y.score).map((x) => x.address))];
}

/** Власний сертифікат RODIVA для https:// у мережі: CA створюється один раз, сертифікат сервера — під поточні адреси. */
async function prepareLan(ips) {
  let ss;
  try {
    ss = await import(pathToFileURL(path.join(ROOT, 'dist', 'server', 'src', 'http', 'selfsigned.js')).href);
  } catch (e) {
    warn(`Не вдалося підготувати сертифікат для мережі: ${e.message}`);
    return null;
  }
  const dir = path.join(STORAGE, 'tls');
  mkdirSync(dir, { recursive: true });
  const f = (n) => path.join(dir, n);
  const read = (n) => (existsSync(f(n)) ? readFileSync(f(n), 'utf8') : null);
  let ca = read('ca.key') && read('ca.crt') ? { certPem: read('ca.crt'), keyPem: read('ca.key') } : null;
  if (!ca) {
    ca = ss.createCa(`RODIVA Local CA (${os.hostname().replace(/[^\w.-]/g, '').slice(0, 40) || 'college'})`, ips);
    writeFileSync(f('ca.key'), ca.keyPem, { mode: 0o600 });
    writeFileSync(f('ca.crt'), ca.certPem);
    step('Створено сертифікат RODIVA для телефонів (один раз; телефони встановлюють його один раз).');
  }
  // сертифікат, створений до обмеження імен (Name Constraints): він засвідчив би будь-який сайт — підказати оновлення
  const caDer = Buffer.from(read('ca.crt').replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  if (!caDer.includes(Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x1e]))) {
    warn('Сертифікат RODIVA для телефонів створено старою версією — він не обмежений локальною мережею. Щоб оновити: закрийте RODIVA, видаліть папку storage/tls і запустіть знову, потім установіть новий сертифікат на телефони (старий там видаліть).');
  }
  const hosts = { ips: [...ips, '127.0.0.1'], dns: ['localhost'] };
  const cur = read('server.crt') && read('server.key') ? { certPem: read('server.crt'), keyPem: read('server.key') } : null;
  if (!ss.serverCertUsable(ca, cur, hosts)) {
    const srv = ss.createServerCert(ca, hosts);
    writeFileSync(f('server.key'), srv.keyPem, { mode: 0o600 });
    writeFileSync(f('server.crt'), srv.certPem);
    note(`Сертифікат сервера оновлено для адрес: ${ips.join(', ')}`);
  }
  // відбитки для звірки: сертифікат RODIVA на телефоні (CA) і запит «Довіряти серверу?» у програмі для комп’ютера
  note(`Відбиток SHA-256 сертифіката RODIVA (для телефонів): ${ss.fingerprint(read('ca.crt'))}`);
  note(`Відбиток SHA-256 сертифіката сервера (для програми на комп’ютері): ${ss.fingerprint(read('server.crt'))}`);
  return { cert: f('server.crt'), key: f('server.key'), ca: f('ca.crt') };
}

/** QR-код у терміналі (чорне на білому — так його читає будь-яка камера). */
async function printQr(text) {
  if (!process.stdout.isTTY || process.env.NO_COLOR) return;
  try {
    const { makeQr } = await import(pathToFileURL(path.join(ROOT, 'dist', 'shared', 'src', 'qr.js')).href);
    const qr = makeQr(text, 'M');
    const m = 4; // «тиха зона» навколо коду — так його впевнено читають камери
    const size = qr.size + m * 2;
    const dark = (x, y) => x >= m && y >= m && x < qr.size + m && y < qr.size + m && qr.modules[y - m][x - m];
    for (let y = 0; y < size; y += 2) {
      let line = '  \x1b[30;47m';
      for (let x = 0; x < size; x++) {
        const t = dark(x, y);
        const b = y + 1 < size && dark(x, y + 1);
        line += t && b ? '█' : t ? '▀' : b ? '▄' : ' ';
      }
      console.log(`${line}\x1b[0m`);
    }
  } catch {
    /* без QR — адресу видно текстом */
  }
}

async function canConnect(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 4000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

// ── 3. База даних ────────────────────────────────────────────────────────────
const exe = (name) => (WIN ? `${name}.exe` : name);

/** Шукає каталог bin з initdb і pg_ctl. */
function findPgBin() {
  const ok = (dir) => dir && hasBins(dir);
  // а) вбудований PostgreSQL з npm-пакета embedded-postgres (платформний пакет @embedded-postgres/*)
  const plat = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
  const pkgs = [`@embedded-postgres/${plat}-${process.arch}`];
  for (const pkg of pkgs) {
    try {
      const dir = path.dirname(require.resolve(`${pkg}/package.json`));
      const found = searchBin(dir, 4);
      if (found) return { dir: found, source: 'вбудований (embedded-postgres)' };
    } catch {
      /* пакет не встановлено */
    }
  }
  // б) встановлений PostgreSQL
  const candidates = [];
  for (const p of (process.env.PATH ?? '').split(path.delimiter)) candidates.push(p);
  const versions = (base) => {
    try {
      return readdirSync(base).sort((a, b) => Number.parseFloat(b) - Number.parseFloat(a)).map((v) => path.join(base, v, 'bin'));
    } catch {
      return [];
    }
  };
  if (WIN) {
    for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files']) if (pf) candidates.push(...versions(path.join(pf, 'PostgreSQL')));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Postgres.app/Contents/Versions/latest/bin', '/opt/homebrew/bin', '/usr/local/bin');
    for (const base of ['/opt/homebrew/opt', '/usr/local/opt']) {
      try {
        for (const d of readdirSync(base).filter((x) => /^postgresql(@\d+)?$/.test(x)).sort().reverse()) candidates.push(path.join(base, d, 'bin'));
      } catch {
        /* немає Homebrew */
      }
    }
  } else {
    candidates.push(...versions('/usr/lib/postgresql'), '/usr/pgsql-17/bin', '/usr/pgsql-16/bin', '/usr/pgsql-15/bin');
  }
  for (const dir of candidates) if (ok(dir)) return { dir, source: `встановлений PostgreSQL (${dir})` };
  return null;
}

/** initdb + (pg_ctl або сам postgres) */
function hasBins(dir) {
  return existsSync(path.join(dir, exe('initdb'))) && (existsSync(path.join(dir, exe('pg_ctl'))) || existsSync(path.join(dir, exe('postgres'))));
}

function searchBin(dir, depth) {
  if (depth < 0) return null;
  if (hasBins(dir)) return dir;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === 'share' || e.name === 'include') continue;
    const r = searchBin(path.join(dir, e.name), depth - 1);
    if (r) return r;
  }
  return null;
}

function run(bin, args, opts = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, ...opts });
  return { ok: r.status === 0, code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim(), error: r.error };
}

/**
 * Чи PostgreSQL ТОЧНО зупинена — умова файлової копії. `pg_ctl status`: 0 — працює, 3 — не працює,
 * 4 — каталог даних недоступний; будь-що інше (помилка запуску утиліти, інший код) — невідомо. Без pg_ctl
 * перевірити процес нічим, тож копія дозволена лише без postmaster.pid. Повертає причину, якщо «ні».
 */
function pgStopped(pgctl, hasCtl) {
  const pid = existsSync(path.join(DB_DIR, 'postmaster.pid'));
  if (hasCtl) {
    const r = run(pgctl, ['status', '-D', DB_DIR]);
    if (r.error) return { down: false, reason: `pg_ctl не запустився: ${r.error.message}` };
    if (r.code !== 3) return { down: false, reason: r.code === 0 ? 'база ще працює' : `pg_ctl status повернув код ${r.code}${r.out ? `: ${r.out.split('\n').pop()}` : ''}` };
  }
  if (pid) return { down: false, reason: 'лишився файл postmaster.pid (процес бази міг не завершитися)' };
  return { down: true, reason: '' };
}

/**
 * Щоденний знімок бази й налаштувань (без фото) — поки база зупинена, тож копія узгоджена.
 * Лежить у storage/backups, зберігаються 7 останніх. Вимкнути: RODIVA_SNAPSHOTS=0 у .env.
 * Копія поза комп’ютером: RODIVA_BACKUP_COPY_DIR=папка (флешка, мережевий диск, OneDrive/Google Диск),
 * RODIVA_BACKUP_PASSWORD=пароль (від 12 символів) — тоді копія там зашифрована, RODIVA_BACKUP_COPY_KEEP=30.
 */
async function dailySnapshot() {
  if (setting('RODIVA_SNAPSHOTS') === '0' || !existsSync(path.join(DB_DIR, 'PG_VERSION'))) return;
  const dir = path.join(STORAGE, 'backups');
  if ((await latestSnapshotAge(dir)) < 20 * 3600 * 1000) return;
  step('Щоденна резервна копія бази…');
  try {
    mkdirSync(dir, { recursive: true });
    const t0 = Date.now();
    const file = path.join(dir, `RODIVA-${stamp()}.rodiva-snapshot`);
    let version = null;
    try {
      version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    } catch {
      /* без версії */
    }
    await writeBackup({
      out: file,
      entries: collect({ STORAGE, DB_DIR, BACKUPS: dir }, { withoutMedia: true }),
      meta: { app_version: version, created_at: new Date().toISOString(), contents: ['storage', 'db'], without_media: true },
      password: null
    });
    const removed = await pruneSnapshots(dir, Number(setting('RODIVA_SNAPSHOTS_KEEP')) || 7);
    note(`${path.relative(ROOT, file)} · ${(statSync(file).size / 1048576).toFixed(1)} МБ · ${((Date.now() - t0) / 1000).toFixed(1)} с${removed.length ? ` · старих прибрано: ${removed.length}` : ''}`);
    const copyDir = setting('RODIVA_BACKUP_COPY_DIR');
    const password = setting('RODIVA_BACKUP_PASSWORD') || '';
    // поза комп’ютером — лише зашифрована копія: у знімку секрет застосунку, пароль бази й (режим LAN) ключ
    // сертифіката коледжу; відкрита копія на флешці чи в хмарі віддала б їх кожному, хто має доступ до папки
    if (copyDir && password.length < 12) {
      warn(`Копію в ${copyDir} не створено: потрібен RODIVA_BACKUP_PASSWORD (щонайменше 12 символів) у файлі .env — копія поза комп’ютером лише зашифрована.`);
    } else if (copyDir) {
      try {
        const r = await offsiteCopy({
          snapshotFile: file,
          dir: copyDir,
          password,
          keep: Number(setting('RODIVA_BACKUP_COPY_KEEP')) || 30,
          // поза комп’ютером — повна копія з фото й голосовими нотатками (RODIVA_BACKUP_MEDIA=0 — без них)
          entries: collect({ STORAGE, DB_DIR, BACKUPS: dir }, { withoutMedia: setting('RODIVA_BACKUP_MEDIA') === '0' }),
          meta: { app_version: version, created_at: new Date().toISOString(), contents: ['storage', 'db'], without_media: setting('RODIVA_BACKUP_MEDIA') === '0' }
        });
        note(`Копія поза комп’ютером: ${r.file} · ${(r.bytes / 1048576).toFixed(1)} МБ · ${r.encrypted ? 'зашифрована' : 'без шифрування'} · перевірено`);
        state.lastOffsiteCopy = { at: new Date().toISOString(), file: r.file, encrypted: r.encrypted };
        saveState();
      } catch (e) {
        warn(`Копію в ${copyDir} не створено: ${e.message}. Перевірте, що папка доступна (флешка вставлена, диск підключено).`);
      }
    }
  } catch (e) {
    warn(`Резервну копію не створено: ${e.message}`);
  }
}

async function embeddedDatabase() {
  if (!WIN && typeof process.getuid === 'function' && process.getuid() === 0) {
    fail('Вбудований PostgreSQL не запускається від імені root.', 'Запустіть RODIVA звичайним користувачем або задайте DATABASE_URL у файлі .env.');
  }
  let bin = findPgBin();
  if (!bin) {
    npm(['install', '--omit=dev', '--no-audit', '--no-fund', '--include=optional'], 'Завантажую вбудований PostgreSQL (≈ 30–60 МБ, лише перший раз)…');
    bin = findPgBin();
  }
  if (!bin) {
    fail('Не знайдено PostgreSQL для бази даних.', 'Перевірте інтернет (пакет embedded-postgres) або встановіть PostgreSQL 16 (https://www.postgresql.org/download/) чи задайте DATABASE_URL у .env.');
  }
  if (!WIN) {
    for (const f of ['initdb', 'pg_ctl', 'postgres']) {
      try {
        const p = path.join(bin.dir, f);
        if (existsSync(p) && !(statSync(p).mode & 0o111)) chmodSync(p, 0o755);
      } catch {
        /* немає прав — спробуємо як є */
      }
    }
  }
  note(`PostgreSQL: ${bin.source}`);
  const initdb = path.join(bin.dir, exe('initdb'));
  const pgctl = path.join(bin.dir, exe('pg_ctl'));
  const hasCtl = existsSync(pgctl);
  const postgresBin = path.join(bin.dir, exe('postgres'));

  if (!existsSync(path.join(DB_DIR, 'PG_VERSION'))) {
    step(`Створюю базу даних у ${path.relative(ROOT, DB_DIR).startsWith('..') ? DB_DIR : path.relative(ROOT, DB_DIR)} (лише перший раз)…`);
    rmSync(DB_DIR, { recursive: true, force: true });
    mkdirSync(DB_DIR, { recursive: true });
    state.dbPassword = randomBytes(18).toString('base64url');
    const pwfile = path.join(DB_BASE, `.pw-${randomBytes(4).toString('hex')}`);
    writeFileSync(pwfile, state.dbPassword, { mode: 0o600 });
    const r = run(initdb, ['-D', DB_DIR, '-U', 'rodiva', `--pwfile=${pwfile}`, '--auth-local=scram-sha-256', '--auth-host=scram-sha-256', '--encoding=UTF8', '--locale=C']);
    rmSync(pwfile, { force: true });
    if (!r.ok) {
      rmSync(DB_DIR, { recursive: true, force: true });
      fail('Не вдалося створити базу даних (initdb).', r.out.split('\n').slice(-6).join('\n  '));
    }
    // Лише локальні підключення; без Unix-сокетів у системних каталогах
    appendFileSync(
      path.join(DB_DIR, 'postgresql.conf'),
      `\n# RODIVA (scripts/launch.mjs)\nlisten_addresses = '127.0.0.1'\nmax_connections = 40\nshared_buffers = 64MB\n${WIN ? '' : "unix_socket_directories = ''\n"}`
    );
    state.dbPort = null;
    saveState();
  }
  if (!state.dbPassword) fail('Не знайдено пароль вбудованої бази (storage/local-launch.json).', 'Видаліть папку storage/postgres — базу буде створено заново (демо-дані теж).');

  const adminUrl = (p) => `postgres://rodiva:${encodeURIComponent(state.dbPassword)}@127.0.0.1:${p}/postgres`;
  const logTail = () => {
    try {
      return readFileSync(DB_LOG, 'utf8').trim().split('\n').slice(-8).join('\n  ');
    } catch {
      return '';
    }
  };
  const status = hasCtl ? run(pgctl, ['status', '-D', DB_DIR]) : { ok: existsSync(path.join(DB_DIR, 'postmaster.pid')) };
  let port = state.dbPort;
  let direct = null;
  const running = status.ok && port && (await canConnect(adminUrl(port)));
  if (!running) {
    if (status.ok && hasCtl) run(pgctl, ['stop', '-D', DB_DIR, '-m', 'fast', '-w']);
    // знімок файлів бази — лише коли PostgreSQL точно не працює: копія з живого процесу могла б бути неузгодженою
    const check = pgStopped(pgctl, hasCtl);
    if (check.down) await dailySnapshot();
    else warn(`Щоденну копію бази пропущено (${check.reason}): не вдалося переконатися, що база зупинена. Наступна спроба — під час нічного вікна або наступного запуску.`);
    port = await freePort(54329);
    step(`Запускаю базу даних (порт ${port})…`);
    if (hasCtl) {
      const r = run(pgctl, ['start', '-D', DB_DIR, '-l', DB_LOG, '-w', '-t', '90', '-o', `-p ${port}`]);
      if (!r.ok) fail('Не вдалося запустити базу даних.', logTail() || r.out);
    } else {
      // Без pg_ctl: запускаємо postgres напряму й чекаємо на підключення
      const fd = openSync(DB_LOG, 'a');
      direct = spawn(postgresBin, ['-D', DB_DIR, '-p', String(port)], { stdio: ['ignore', fd, fd], windowsHide: true });
      let up = false;
      for (let i = 0; i < 180 && direct.exitCode === null; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await canConnect(adminUrl(port))) {
          up = true;
          break;
        }
      }
      if (!up) fail('Не вдалося запустити базу даних.', logTail());
    }
    state.dbPort = port;
    saveState();
  } else {
    note(`База вже працює (порт ${port})`);
  }
  const admin = new pg.Client({ connectionString: `postgres://rodiva:${encodeURIComponent(state.dbPassword)}@127.0.0.1:${port}/postgres` });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'rodiva'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE rodiva TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'");
  await admin.end();
  return {
    url: `postgres://rodiva:${encodeURIComponent(state.dbPassword)}@127.0.0.1:${port}/rodiva`,
    stop: () => {
      if (hasCtl) run(pgctl, ['stop', '-D', DB_DIR, '-m', 'fast', '-w', '-t', '30']);
      else if (direct) direct.kill('SIGINT');
    },
    // нічна копія без завершення лаунчера: база зупиняється, знімок, база стартує на тому ж порту
    ...(hasCtl
      ? {
          snapshotRestart: async () => {
            const stopped = run(pgctl, ['stop', '-D', DB_DIR, '-m', 'fast', '-w', '-t', '60']);
            // файлова копія — лише зупиненої бази: копія файлів працюючого PostgreSQL може бути неузгодженою
            const check = pgStopped(pgctl, true);
            try {
              if (!stopped.ok || !check.down) throw new Error(`база не зупинилася, копію не зроблено: ${check.reason || stopped.out.trim().split('\n').pop() || `pg_ctl stop — код ${stopped.code}`}`);
              await dailySnapshot();
            } finally {
              const r = run(pgctl, ['start', '-D', DB_DIR, '-l', DB_LOG, '-w', '-t', '90', '-o', `-p ${port}`]);
              if (!r.ok) throw new Error(`база не запустилася після копії: ${logTail() || r.out}`);
            }
          }
        }
      : {})
  };
}

let db = null;
const mode = (setting('RODIVA_DB') || 'auto').toLowerCase();
const external = setting('DATABASE_URL');
if (mode !== 'embedded' && external) {
  step('Перевіряю базу даних з .env (DATABASE_URL)…');
  if (await canConnect(external)) {
    db = { url: external, stop: () => {} };
    note('Підключено до зовнішньої бази.');
  } else if (mode === 'external') {
    fail('Не вдалося підключитися до DATABASE_URL.', 'Перевірте, що PostgreSQL запущено, або приберіть RODIVA_DB=external, щоб використати вбудовану базу.');
  } else {
    warn('DATABASE_URL з .env недоступна — використовую вбудовану базу в storage/postgres.');
  }
}
if (!db) db = await embeddedDatabase();

// ── 4. Налаштування застосунку, міграції, демо-дані ─────────────────────────
if (!state.appSecret) state.appSecret = randomBytes(32).toString('base64url');
// код першого налаштування: браузер відкривається вже з ним; у вікні його видно на випадок іншого браузера
if (!state.setupToken) {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const b = randomBytes(8);
  const t = Array.from(b, (x) => abc[x % abc.length]).join('');
  state.setupToken = `${t.slice(0, 4)}-${t.slice(4)}`;
}
if (!state.vapidPublicKey) {
  try {
    const { generateVapidKeys } = await import(pathToFileURL(path.join(ROOT, 'dist', 'server', 'src', 'modules', 'channels', 'webpush.js')).href);
    const k = generateVapidKeys();
    state.vapidPublicKey = k.publicKey;
    state.vapidPrivateKey = k.privateKey;
  } catch {
    /* push-сповіщення лишаться вимкненими */
  }
}
saveState();

const LAN = setting('RODIVA_LAN') === '1' || process.argv.includes('--lan');
const appPort = Number(setting('PORT')) || (await freePort(8080, 8130, LAN ? '0.0.0.0' : '127.0.0.1'));
let lan = null;
if (LAN) {
  const ips = lanAddresses();
  if (!ips.length) {
    warn('Не знайдено підключення до мережі (Wi-Fi чи кабель) — RODIVA працюватиме лише на цьому комп’ютері.');
  } else {
    const files = await prepareLan(ips);
    if (files) {
      const tlsPort = Number(setting('TLS_PORT')) || (await freePort(8443, 8493, '0.0.0.0'));
      lan = { ips, tlsPort, files, urls: ips.map((ip) => `https://${ip}:${tlsPort}`) };
    }
  }
}
const childEnv = {
  ...process.env,
  // робочий режим: без послаблень для розробки (локальні адреси для push тощо), перевірка APP_SECRET
  NODE_ENV: setting('NODE_ENV') || 'production',
  DATABASE_URL: db.url,
  PORT: String(appPort),
  HOST: setting('HOST') || (lan ? '0.0.0.0' : '127.0.0.1'),
  APP_SECRET: setting('APP_SECRET') || state.appSecret,
  SETUP_TOKEN: setting('SETUP_TOKEN') || state.setupToken,
  RODIVA_LAUNCHER: '1',
  SHOW_DEMO_HINT: setting('SHOW_DEMO_HINT') || 'true',
  // для сторінки «Безпека»: чи є копії поза комп’ютером
  RODIVA_BACKUP_COPY_DIR: setting('RODIVA_BACKUP_COPY_DIR') || '',
  RODIVA_BACKUP_ENCRYPTED: (setting('RODIVA_BACKUP_PASSWORD') || '').length >= 12 ? '1' : '0',
  // у мережі посилання із запрошень мають відкриватися на телефонах — тому основна адреса https://IP
  PUBLIC_URL: setting('PUBLIC_URL') || (lan ? lan.urls[0] : `http://localhost:${appPort}`),
  ...(lan
    ? { TLS_PORT: String(lan.tlsPort), TLS_CERT_FILE: lan.files.cert, TLS_KEY_FILE: lan.files.key, TLS_CA_FILE: lan.files.ca, LAN_URLS: lan.urls.join(',') }
    : {}),
  ...(state.vapidPublicKey && !setting('VAPID_PUBLIC_KEY') ? { VAPID_PUBLIC_KEY: state.vapidPublicKey, VAPID_PRIVATE_KEY: state.vapidPrivateKey } : {})
};

step('Оновлюю структуру бази (міграції)…');
const mig = spawnSync(process.execPath, ['dist/server/src/db/migrate.js'], { cwd: ROOT, env: childEnv, stdio: 'inherit' });
if (mig.status !== 0) {
  db.stop();
  fail('Міграції не вдалися — подробиці вище.');
}
if (setting('RODIVA_DEMO') === '1') {
  step('Додаю демо-дані для ознайомлення (RODIVA_DEMO=1)…');
  const sd = spawnSync(process.execPath, ['dist/server/src/db/seed.js'], { cwd: ROOT, env: childEnv, stdio: 'inherit' });
  if (sd.status !== 0) warn('Демо-дані не додано — застосунок працюватиме з порожньою базою.');
}

// ── 5. Сервер і браузер ──────────────────────────────────────────────────────
step(`Запускаю RODIVA (порт ${appPort})…`);
let restarting = false;
function startServer() {
  const child = spawn(process.execPath, ['dist/server/src/main.js'], { cwd: ROOT, env: childEnv, stdio: 'inherit' });
  child.on('exit', (code) => {
    if (!stopping && !restarting) {
      warn(`Сервер зупинився (код ${code}).`);
      shutdown(code ?? 1);
    }
  });
  return child;
}
let server = startServer();
let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  console.log('\nЗупиняю RODIVA…');
  try {
    server.kill('SIGTERM');
  } catch {
    /* вже зупинено */
  }
  setTimeout(() => {
    db.stop();
    try {
      delete state.appPort;
      saveState();
    } catch {
      /* не критично */
    }
    process.exit(code);
  }, 1500);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));

// ── Нічна резервна копія, коли RODIVA працює днями без перезапуску ───────────
// Раз на добу о RODIVA_BACKUP_HOUR (типово 3:00) — якщо сьогоднішньої копії ще немає: сервер і база на ~1 хв
// зупиняються, робиться узгоджений знімок (і копія поза комп’ютером), потім усе стартує знову.
const backupHour = Number.isFinite(Number(setting('RODIVA_BACKUP_HOUR'))) && setting('RODIVA_BACKUP_HOUR') !== '' ? Number(setting('RODIVA_BACKUP_HOUR')) : 3;
async function nightlyBackup() {
  if (stopping || restarting || !db.snapshotRestart || setting('RODIVA_SNAPSHOTS') === '0') return;
  if (new Date().getHours() !== backupHour) return;
  if ((await latestSnapshotAge(path.join(STORAGE, 'backups'))) < 20 * 3600 * 1000) return;
  restarting = true;
  step('Нічна резервна копія: RODIVA призупиняється приблизно на хвилину…');
  try {
    await new Promise((resolve) => {
      server.once('exit', resolve);
      server.kill('SIGTERM');
      setTimeout(resolve, 15000);
    });
    await db.snapshotRestart();
  } catch (e) {
    warn(`Нічну копію не зроблено: ${e.message}`);
  } finally {
    server = startServer();
    restarting = false;
    // «працює» — лише коли сервер справді відповідає (і база доступна: /healthz перевіряє з’єднання з нею)
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        up = (await fetch(`http://127.0.0.1:${appPort}/healthz`)).ok;
      } catch {
        /* ще стартує */
      }
    }
    if (up) note('RODIVA знову працює.');
    else warn('Після нічної копії RODIVA не відповідає — перезапустіть її (закрийте це вікно й запустіть знову).');
  }
}
if (db.snapshotRestart) setInterval(() => void nightlyBackup(), (Number(setting('RODIVA_BACKUP_CHECK_SEC')) || 600) * 1000).unref();

const url = `http://localhost:${appPort}/`;
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 500));
  try {
    const r = await fetch(`${url}healthz`);
    if (r.ok) break;
  } catch {
    /* ще стартує */
  }
}

let status = null;
try {
  status = await (await fetch(`${url}api/v1/setup/status`)).json();
} catch {
  /* відкриємо головну */
}
const token = setting('SETUP_TOKEN') || state.setupToken;
if (status?.needed) {
  console.log(`
${c.b}RODIVA працює:${c.x} ${c.g}${url}${c.x}

  ${c.b}Перший запуск.${c.x} У браузері відкрилося перше налаштування: назва коледжу, господарство,
  ваш акаунт адміністратора. Якщо браузер не відкрився — відкрийте ${url}setup
  і введіть код налаштування: ${c.b}${token}${c.x}

  Дані зберігаються в папці storage. Щоб зупинити — закрийте це вікно або натисніть Ctrl+C.
`);
} else {
  const demo = status?.demo_hint
    ? `
  Демо-входи (пароль для всіх: ${DEMO_PASSWORD}):
    student@rodiva.local     — студентка
    teacher@rodiva.local     — викладачка
    agronomist@rodiva.local  — агроном
    admin@rodiva.local       — адміністратор
`
    : '';
  console.log(`
${c.b}RODIVA працює:${c.x} ${c.g}${url}${c.x}
${demo}
  Дані зберігаються в папці storage. Щоб зупинити — закрийте це вікно або натисніть Ctrl+C.
`);
}
if (lan) {
  const phone = `http://${lan.ips[0]}:${appPort}`;
  console.log(`${c.b}Телефони й інші пристрої в цій мережі${c.x} (той самий Wi-Fi коледжу):
    1) відкрийте ${c.g}${phone}${c.x} — або наведіть камеру на QR-код нижче;
    2) один раз установіть сертифікат RODIVA (там є покрокова інструкція);
    3) далі працюйте за адресою ${c.g}${lan.urls[0]}${c.x} — з GPS і без інтернету в полі.
`);
  await printQr(phone);
  if (lan.ips.length > 1) note(`Інші адреси цього комп’ютера: ${lan.ips.slice(1).map((ip) => `http://${ip}:${appPort}`).join(', ')}`);
  if (WIN) note('Windows може спитати дозвіл для Node.js у мережі — дозвольте для «Приватних мереж».');
  console.log('');
}
state.appPort = appPort;
saveState();
openBrowser(status?.needed ? `${url}setup?token=${encodeURIComponent(token)}` : url);
