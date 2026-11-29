#!/usr/bin/env node
// Резервні копії RODIVA з командного рядка (у папці RODIVA):
//   node scripts/backup.mjs                    — зашифрована копія всієї папки storage/ і бази (пароль запитається)
//   node scripts/backup.mjs create --out D:\    — те саме, файл — у вказану папку (наприклад, флешку)
//   node scripts/backup.mjs list               — копії й щоденні знімки в storage/backups
//   node scripts/backup.mjs verify ФАЙЛ        — перевірити пароль і цілісність, нічого не змінюючи
//   node scripts/backup.mjs restore ФАЙЛ       — відновити (поточні дані зберігаються поруч як storage.before-restore-…)
// Перед створенням і відновленням закрийте вікно RODIVA: база має бути зупинена, щоб копія була узгодженою.
// Пароль для автоматизації — змінна RODIVA_BACKUP_PASSWORD (інакше запит у терміналі, без показу символів).
import { existsSync, mkdirSync, readFileSync, promises as fs } from 'node:fs';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  archiveSink, BadPasswordOrDamaged, collect, databaseRunning, fileSha256, MIN_PASSWORD, readBackupHeader, readEncrypted, readSnapshot,
  rodivaPaths, stamp, writeBackup
} from './backup-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = rodivaPaths(ROOT);
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = tty ? { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', b: '\x1b[1m', x: '\x1b[0m' } : { g: '', y: '', r: '', b: '', x: '' };
const say = (s) => console.log(s);
const fail = (msg, hint) => {
  console.error(`${c.r}✖ ${msg}${c.x}${hint ? `\n  ${hint}` : ''}`);
  process.exit(1);
};
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} МБ`;
const version = () => {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
};

/** Пароль без показу символів (або з RODIVA_BACKUP_PASSWORD). */
function askHidden(prompt) {
  if (process.env.RODIVA_BACKUP_PASSWORD) return Promise.resolve(process.env.RODIVA_BACKUP_PASSWORD);
  if (!process.stdin.isTTY) fail('Немає термінала для введення пароля.', 'Задайте пароль змінною RODIVA_BACKUP_PASSWORD.');
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      for (const k of ch) {
        if (k === '\r' || k === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (k === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        if (k === '\u007f' || k === '\b') value = value.slice(0, -1);
        else if (k >= ' ') value += k;
      }
    };
    stdin.on('data', onData);
  });
}

function ensureStopped() {
  if (databaseRunning(P.DB_DIR)) fail('RODIVA зараз працює (база запущена).', 'Закрийте вікно RODIVA (Ctrl+C) і запустіть команду ще раз.');
}

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

async function create() {
  ensureStopped();
  if (!existsSync(P.STORAGE)) fail('Папки storage/ немає — RODIVA ще не запускали.');
  const outArg = arg('--out');
  let dir = P.BACKUPS;
  let file = null;
  if (outArg) {
    const abs = path.resolve(outArg);
    if (abs.endsWith('.rodiva-backup')) file = abs;
    else dir = abs;
  }
  mkdirSync(file ? path.dirname(file) : dir, { recursive: true });
  file ??= path.join(dir, `RODIVA-${stamp()}.rodiva-backup`);
  say(`${c.b}Зашифрована резервна копія RODIVA${c.x}`);
  say(`Пароль — щонайменше ${MIN_PASSWORD} символів. Без нього копію не відновити: запишіть його й зберігайте окремо від копії.`);
  const pw = await askHidden('Пароль: ');
  if (pw.length < MIN_PASSWORD) fail(`Пароль коротший за ${MIN_PASSWORD} символів.`);
  if (!process.env.RODIVA_BACKUP_PASSWORD && (await askHidden('Ще раз: ')) !== pw) fail('Паролі не збігаються.');
  const stats = { files: 0, bytes: 0 };
  const started = Date.now();
  say('Створюю копію…');
  await writeBackup({ out: file, entries: collect(P), meta: { app_version: version(), created_at: new Date().toISOString(), contents: ['storage', 'db'] }, password: pw, stats });
  const st = await fs.stat(file);
  const sum = await fileSha256(file);
  say(`${c.g}✔ Готово${c.x} за ${((Date.now() - started) / 1000).toFixed(1)} с: ${stats.files} файлів (${mb(stats.bytes)}) → ${mb(st.size)}`);
  say(`  Файл: ${file}`);
  say(`  SHA-256: ${sum}`);
  say(`  Скопіюйте файл на флешку чи в сховище коледжу. Перевірка: node scripts/backup.mjs verify "${file}"`);
}

async function list() {
  let names = [];
  try {
    names = (await fs.readdir(P.BACKUPS)).filter((n) => /\.(rodiva-backup|rodiva-snapshot)$/.test(n));
  } catch {
    /* немає */
  }
  if (!names.length) return say(`У ${P.BACKUPS} копій немає.`);
  const rows = await Promise.all(names.map(async (n) => ({ n, st: await fs.stat(path.join(P.BACKUPS, n)) })));
  for (const r of rows.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)) {
    say(`${r.n.endsWith('.rodiva-backup') ? 'зашифрована' : 'знімок    '}  ${r.st.mtime.toLocaleString('uk-UA')}  ${mb(r.st.size).padStart(10)}  ${r.n}`);
  }
}

/** Розпакувати (dry — лише перевірити) у тимчасові папки. */
async function extract(file, { dry }) {
  const isSnapshot = file.endsWith('.rodiva-snapshot');
  const tmpStorage = `${P.STORAGE}.restore-tmp`;
  const dbInside = path.resolve(P.DB_DIR).startsWith(path.resolve(P.STORAGE) + path.sep);
  const tmpDb = dbInside ? path.join(tmpStorage, path.relative(P.STORAGE, P.DB_DIR)) : `${P.DB_DIR}.restore-tmp`;
  if (!dry) {
    await fs.rm(tmpStorage, { recursive: true, force: true });
    if (!dbInside) await fs.rm(tmpDb, { recursive: true, force: true });
  }
  const counts = { files: 0, bytes: 0, db: 0 };
  let meta = null;
  const target = (rel) => {
    const [top, ...rest] = rel.split('/');
    const base = top === 'storage' ? tmpStorage : top === 'db' ? tmpDb : null;
    if (!base) throw new Error(`Невідомий розділ архіву: ${top}`);
    const t = path.resolve(base, ...rest);
    if (t !== path.resolve(base) && !t.startsWith(path.resolve(base) + path.sep)) throw new Error('Недопустимий шлях в архіві');
    return t;
  };
  const sink = archiveSink(async (e) => {
    const t = target(e.rel);
    if (e.rel.startsWith('db/')) counts.db++;
    if (e.type === 'dir') {
      if (!dry) mkdirSync(t, { recursive: true, mode: e.mode || 0o700 });
      return null;
    }
    counts.files++;
    counts.bytes += e.size;
    if (dry) return null;
    mkdirSync(path.dirname(t), { recursive: true });
    return createWriteStream(t, { mode: e.mode || 0o600 });
  }, (m) => {
    meta = m;
  });
  try {
    if (isSnapshot) await readSnapshot(file, sink);
    else {
      const pw = await askHidden('Пароль копії: ');
      await readEncrypted(file, pw, sink);
    }
  } catch (e) {
    if (!dry) {
      await fs.rm(tmpStorage, { recursive: true, force: true });
      if (!dbInside) await fs.rm(tmpDb, { recursive: true, force: true });
    }
    if (e instanceof BadPasswordOrDamaged) fail(e.message, 'Нічого не змінено.');
    fail(`Не вдалося прочитати копію: ${e.message}`, 'Нічого не змінено.');
  }
  return { meta, counts, tmpStorage, tmpDb, dbInside };
}

async function verify(file) {
  if (!file || !existsSync(file)) fail('Вкажіть файл копії: node scripts/backup.mjs verify ФАЙЛ');
  if (file.endsWith('.rodiva-backup')) {
    const { header } = await readBackupHeader(file);
    say(`Копія від ${new Date(header.created_at).toLocaleString('uk-UA')}, RODIVA ${header.app_version ?? '?'}`);
  }
  const r = await extract(file, { dry: true });
  say(`${c.g}✔ Копія ціла${c.x}: ${r.counts.files} файлів (${mb(r.counts.bytes)}), база ${r.counts.db ? 'є' : 'відсутня'}. Пароль правильний.`);
}

async function restore(file) {
  if (!file || !existsSync(file)) fail('Вкажіть файл копії: node scripts/backup.mjs restore ФАЙЛ');
  ensureStopped();
  const r = await extract(path.resolve(file), { dry: false });
  if (!r.counts.db) say(`${c.y}! У копії немає бази даних — відновлюю лише файли.${c.x}`);
  const ts = stamp();
  const keep = `${P.STORAGE}.before-restore-${ts}`;
  // щоденні знімки й зашифровані копії лишаються на місці
  const backupsAside = `${P.STORAGE}.backups-keep-${process.pid}`;
  const hadBackups = existsSync(P.BACKUPS);
  try {
    if (hadBackups) await fs.rename(P.BACKUPS, backupsAside);
    if (existsSync(P.STORAGE)) await fs.rename(P.STORAGE, keep);
    if (!r.dbInside && r.counts.db && existsSync(P.DB_DIR)) await fs.rename(P.DB_DIR, `${P.DB_DIR}.before-restore-${ts}`);
    await fs.rename(r.tmpStorage, P.STORAGE);
    if (!r.dbInside && r.counts.db) await fs.rename(r.tmpDb, P.DB_DIR);
    if (hadBackups) await fs.rename(backupsAside, P.BACKUPS);
    // щоденний знімок не містить фото й голосових нотаток — вони лишаються з поточних даних
    if (r.meta?.without_media) {
      for (const d of ['photos', 'voice']) {
        if (existsSync(path.join(keep, d)) && !existsSync(path.join(P.STORAGE, d))) await fs.rename(path.join(keep, d), path.join(P.STORAGE, d));
      }
    }
  } catch (e) {
    fail(`Не вдалося замінити папки: ${e.message}`, `Закрийте програми, що відкривають файли RODIVA. Попередні дані: ${keep}`);
  }
  say(`${c.g}✔ Відновлено${c.x} копію від ${r.meta?.created_at ? new Date(r.meta.created_at).toLocaleString('uk-UA') : '?'} (${r.counts.files} файлів).`);
  say(`  Попередні дані збережено: ${keep}`);
  say('  Запустіть RODIVA як завжди. Перевірте «Адміністрування → Безпека → Перевірити журнал».');
}

const cmd = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'create';
try {
  if (cmd === 'create') await create();
  else if (cmd === 'list') await list();
  else if (cmd === 'verify') await verify(process.argv[3]);
  else if (cmd === 'restore') await restore(process.argv[3]);
  else fail(`Невідома команда «${cmd}».`, 'Команди: create, list, verify ФАЙЛ, restore ФАЙЛ');
} catch (e) {
  fail(e.message);
}
