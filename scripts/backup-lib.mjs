// Резервні копії RODIVA: архів папок storage/ і бази, стиснення, шифрування — без сторонніх пакетів (node:crypto, node:zlib).
//
//  • знімок (.rodiva-snapshot) — gzip-архів бази й налаштувань; лаунчер робить його щодня перед запуском бази
//    (база зупинена — копія узгоджена). Лежить на тому самому диску, тож захищає від збою чи помилки, а не від крадіжки;
//  • зашифрована копія (.rodiva-backup) — уся папка storage/ (база, фото, налаштування, сертифікати) і база,
//    AES-256-GCM з ключем із пароля (scrypt). Її можна зберігати поза комп’ютером: без пароля вміст не прочитати,
//    а будь-яку зміну, обрізання чи перестановку частин файлу відновлення виявить і нічого не запише.
//
// Формат зашифрованої копії: «RODIVA-BACKUP\n» · u32 довжина заголовка · заголовок JSON · кадри
// [u8 останній][u32 довжина][шифротекст][тег 16 Б]; nonce = 8 випадкових байтів заголовка + u32 номер кадру;
// AAD = SHA-256(заголовок) + прапорець «останній». Усередині — gzip-архів записів [тип][шлях][режим][розмір][дані].
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

export const MAGIC = Buffer.from('RODIVA-BACKUP\n', 'ascii');
const CHUNK = 1024 * 1024;
const KDF = { alg: 'scrypt', N: 2 ** 16, r: 8, p: 1 };
export const MIN_PASSWORD = 12;

/** Ті самі шляхи, що й у лаунчері (scripts/launch.mjs): база може жити поза storage/ на Windows із кирилицею в шляху. */
export function rodivaPaths(root) {
  const STORAGE = path.join(root, 'storage');
  const WIN = process.platform === 'win32';
  const NON_ASCII = /[^\x00-\x7F]/.test(STORAGE);
  const DB_BASE = WIN && NON_ASCII
    ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'RODIVA', createHash('sha256').update(root).digest('hex').slice(0, 10))
    : STORAGE;
  return { STORAGE, DB_DIR: path.join(DB_BASE, 'postgres'), BACKUPS: path.join(STORAGE, 'backups') };
}

/** Чи працює вбудована база (postmaster.pid з живим процесом). */
export function databaseRunning(dbDir) {
  const pidFile = path.join(dbDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return false;
  const pid = Number(readFileSync(pidFile, 'utf8').split(/\r?\n/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const SKIP_NAMES = new Set(['postmaster.pid', 'postmaster.opts']);
const isTemp = (n) => n.endsWith('.tmp') || n.startsWith('.~');

async function* walk(abs, rel, exclude) {
  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const a = path.join(abs, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (exclude(a, e.name)) continue;
    if (e.isDirectory()) {
      const st = await fs.stat(a);
      yield { type: 'dir', abs: a, rel: r, mode: st.mode & 0o777 };
      yield* walk(a, r, exclude);
    } else if (e.isFile()) {
      if (SKIP_NAMES.has(e.name) || isTemp(e.name)) continue;
      const st = await fs.stat(a);
      yield { type: 'file', abs: a, rel: r, mode: st.mode & 0o777, size: st.size };
    }
  }
}

/** Записи архіву: storage/… (без копій і, за бажанням, без фото) і db/… (папка бази). */
export async function* collect({ STORAGE, DB_DIR, BACKUPS }, opts = {}) {
  const skipStorage = new Set([path.resolve(BACKUPS), path.resolve(DB_DIR)]);
  if (opts.withoutMedia) for (const d of ['photos', 'voice']) skipStorage.add(path.resolve(STORAGE, d));
  if (opts.storage !== false) yield* walk(STORAGE, 'storage', (abs) => skipStorage.has(path.resolve(abs)) || /\.(restore-tmp|before-restore)/.test(abs));
  if (existsSync(DB_DIR)) yield* walk(DB_DIR, 'db', () => false);
}

function entryHeader(type, rel, mode, size) {
  const p = Buffer.from(rel, 'utf8');
  const h = Buffer.alloc(1 + 2 + p.length + 4 + 8);
  let o = h.writeUInt8(type, 0);
  o = h.writeUInt16BE(p.length, o);
  p.copy(h, o);
  o += p.length;
  o = h.writeUInt32BE(mode >>> 0, o);
  h.writeBigUInt64BE(BigInt(size), o);
  return h;
}

const T_END = 0;
const T_FILE = 1;
const T_DIR = 2;
const T_META = 3;

/** Потік байтів архіву. stats — лічильники для звіту. */
export function archiveStream(entries, meta, stats = { files: 0, bytes: 0 }) {
  return Readable.from((async function* () {
    const m = Buffer.from(JSON.stringify(meta), 'utf8');
    yield entryHeader(T_META, 'meta.json', 0o600, m.length);
    yield m;
    for await (const e of entries) {
      if (e.type === 'dir') {
        yield entryHeader(T_DIR, e.rel, e.mode, 0);
        continue;
      }
      // файл міг змінитися між stat і читанням — пишемо рівно заявлений розмір
      yield entryHeader(T_FILE, e.rel, e.mode, e.size);
      let left = e.size;
      if (left > 0) {
        for await (const chunk of createReadStream(e.abs, { highWaterMark: 256 * 1024 })) {
          const part = chunk.length > left ? chunk.subarray(0, left) : chunk;
          left -= part.length;
          yield part;
          if (left === 0) break;
        }
      }
      if (left > 0) yield Buffer.alloc(left);
      stats.files += 1;
      stats.bytes += e.size;
    }
    yield entryHeader(T_END, '', 0, 0);
  })(), { objectMode: false });
}

// ── Шифрування кадрами ─────────────────────────────────────────────────────
export function deriveKey(password, kdf) {
  return scryptSync(password.normalize('NFC'), Buffer.from(kdf.salt, 'base64'), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 });
}

export function newHeader(meta) {
  return {
    format: 'rodiva-backup',
    version: 1,
    cipher: 'aes-256-gcm',
    kdf: { ...KDF, salt: randomBytes(16).toString('base64') },
    nonce_prefix: randomBytes(8).toString('base64'),
    chunk: CHUNK,
    created_at: new Date().toISOString(),
    app_version: meta.app_version ?? null,
    contents: meta.contents ?? null
  };
}

const nonceFor = (prefix, n) => {
  const iv = Buffer.alloc(12);
  prefix.copy(iv, 0);
  iv.writeUInt32BE(n, 8);
  return iv;
};

export function encryptor(key, headerBytes, header) {
  const hh = createHash('sha256').update(headerBytes).digest();
  const prefix = Buffer.from(header.nonce_prefix, 'base64');
  let n = 0;
  let buf = Buffer.alloc(0);
  const frame = (plain, last) => {
    if (n >= 0xffffffff) throw new Error('Забагато даних для одного файлу копії');
    const c = createCipheriv('aes-256-gcm', key, nonceFor(prefix, n++));
    c.setAAD(Buffer.concat([hh, Buffer.from([last ? 1 : 0])]));
    const ct = Buffer.concat([c.update(plain), c.final()]);
    const h = Buffer.alloc(5);
    h.writeUInt8(last ? 1 : 0, 0);
    h.writeUInt32BE(ct.length, 1);
    return Buffer.concat([h, ct, c.getAuthTag()]);
  };
  return new Transform({
    transform(chunk, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        while (buf.length > CHUNK) {
          this.push(frame(buf.subarray(0, CHUNK), false));
          buf = buf.subarray(CHUNK);
        }
        cb();
      } catch (e) {
        cb(e);
      }
    },
    flush(cb) {
      try {
        this.push(frame(buf, true));
        cb();
      } catch (e) {
        cb(e);
      }
    }
  });
}

export class BadPasswordOrDamaged extends Error {}

export function decryptor(key, headerBytes, header) {
  const hh = createHash('sha256').update(headerBytes).digest();
  const prefix = Buffer.from(header.nonce_prefix, 'base64');
  let n = 0;
  let buf = Buffer.alloc(0);
  let done = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        for (;;) {
          if (done) {
            if (buf.length) throw new BadPasswordOrDamaged('Після кінця копії є зайві дані — файл пошкоджено або змінено');
            break;
          }
          if (buf.length < 5) break;
          const last = buf.readUInt8(0);
          const len = buf.readUInt32BE(1);
          if (last > 1 || len > CHUNK + 64) throw new BadPasswordOrDamaged('Файл копії пошкоджено');
          if (buf.length < 5 + len + 16) break;
          const d = createDecipheriv('aes-256-gcm', key, nonceFor(prefix, n++));
          d.setAAD(Buffer.concat([hh, Buffer.from([last])]));
          d.setAuthTag(buf.subarray(5 + len, 5 + len + 16));
          let plain;
          try {
            plain = Buffer.concat([d.update(buf.subarray(5, 5 + len)), d.final()]);
          } catch {
            throw new BadPasswordOrDamaged(n === 1 ? 'Неправильний пароль або файл копії пошкоджено' : 'Файл копії пошкоджено або змінено');
          }
          buf = buf.subarray(5 + len + 16);
          if (plain.length) this.push(plain);
          if (last) done = true;
        }
        cb();
      } catch (e) {
        cb(e);
      }
    },
    flush(cb) {
      cb(done ? null : new BadPasswordOrDamaged('Файл копії обрізано (немає кінця) — він неповний'));
    }
  });
}

/** Прочитати заголовок зашифрованої копії. */
export async function readBackupHeader(file) {
  const fh = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(MAGIC.length + 4);
    await fh.read(head, 0, head.length, 0);
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Це не зашифрована копія RODIVA (.rodiva-backup)');
    const len = head.readUInt32BE(MAGIC.length);
    if (len > 64 * 1024) throw new Error('Пошкоджений заголовок копії');
    const hb = Buffer.alloc(len);
    await fh.read(hb, 0, len, head.length);
    const header = JSON.parse(hb.toString('utf8'));
    if (header.format !== 'rodiva-backup' || header.version !== 1 || header.cipher !== 'aes-256-gcm' || header.kdf?.alg !== 'scrypt') throw new Error('Непідтримувана версія копії');
    if (!(header.kdf.N >= 2 ** 14 && header.kdf.N <= 2 ** 20 && header.kdf.r >= 1 && header.kdf.r <= 32 && header.kdf.p >= 1 && header.kdf.p <= 16)) throw new Error('Непідтримувані параметри ключа');
    return { header, headerBytes: hb, offset: head.length + len };
  } finally {
    await fh.close();
  }
}

// ── Розбір архіву ───────────────────────────────────────────────────────────
/**
 * Приймач архіву: onEntry({ type, rel, mode, size }) → для файлів повертає Writable (куди писати дані) або null (пропустити).
 * Шлях перевіряється: лише відносний, без «..», абсолютних шляхів і керівних символів.
 */
export function archiveSink(onEntry, onMeta) {
  let buf = Buffer.alloc(0);
  let cur = null; // { left, out }
  let ended = false;
  let meta = null;
  const safe = (rel) => {
    if (!rel || rel.length > 1000 || /[\u0000-\u001f\\]/.test(rel) || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
    return rel.split('/').every((s) => s && s !== '.' && s !== '..');
  };
  const writeTo = (out, data) => new Promise((resolve, reject) => {
    if (!out) return resolve();
    out.write(data, (e) => (e ? reject(e) : resolve()));
  });
  const close = (out) => new Promise((resolve, reject) => {
    if (!out) return resolve();
    out.on('error', reject);
    out.end(resolve);
  });
  return new Writable({
    async write(chunk, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        for (;;) {
          if (ended) {
            if (buf.length) throw new Error('Зайві дані після кінця архіву');
            break;
          }
          if (cur) {
            if (!buf.length) break;
            const take = Math.min(cur.left, buf.length);
            const part = buf.subarray(0, take);
            buf = buf.subarray(take);
            cur.left -= take;
            if (cur.meta) cur.meta.push(part);
            else await writeTo(cur.out, part);
            if (cur.left === 0) {
              if (cur.meta) {
                meta = JSON.parse(Buffer.concat(cur.meta).toString('utf8'));
                await onMeta?.(meta);
              } else await close(cur.out);
              cur = null;
            }
            continue;
          }
          if (buf.length < 3) break;
          const type = buf.readUInt8(0);
          const plen = buf.readUInt16BE(1);
          if (buf.length < 3 + plen + 12) break;
          const rel = buf.subarray(3, 3 + plen).toString('utf8');
          const mode = buf.readUInt32BE(3 + plen);
          const size = Number(buf.readBigUInt64BE(3 + plen + 4));
          buf = buf.subarray(3 + plen + 12);
          if (type === T_END) {
            ended = true;
            continue;
          }
          if (type === T_META) {
            if (size > 1024 * 1024) throw new Error('Пошкоджений архів');
            cur = { left: size, meta: [] };
            if (size === 0) throw new Error('Пошкоджений архів');
            continue;
          }
          if (type !== T_FILE && type !== T_DIR) throw new Error('Пошкоджений архів');
          if (!safe(rel)) throw new Error(`Недопустимий шлях в архіві: ${rel.slice(0, 80)}`);
          const out = await onEntry({ type: type === T_DIR ? 'dir' : 'file', rel, mode: mode & 0o777, size });
          if (type === T_FILE) {
            cur = { left: size, out };
            if (size === 0) {
              await close(out);
              cur = null;
            }
          }
        }
        cb();
      } catch (e) {
        cb(e);
      }
    },
    final(cb) {
      cb(ended ? null : new Error('Архів неповний'));
    }
  });
}

/** Вміст файлу зашифрованої копії (з пропуском заголовка) → розшифрування → gunzip → приймач. */
export async function readEncrypted(file, password, sink) {
  const { header, headerBytes, offset } = await readBackupHeader(file);
  const key = deriveKey(password, header.kdf);
  await pipeline(createReadStream(file, { start: offset }), decryptor(key, headerBytes, header), zlib.createGunzip(), sink);
  return header;
}

export async function readSnapshot(file, sink) {
  await pipeline(createReadStream(file), zlib.createGunzip(), sink);
}

/** Створити файл копії (атомарно: тимчасовий файл → перейменування). */
export async function writeBackup({ out, entries, meta, password, stats }) {
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    if (password) {
      const header = newHeader(meta);
      const hb = Buffer.from(JSON.stringify(header), 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(hb.length);
      const key = deriveKey(password, header.kdf);
      const ws = createWriteStream(tmp, { mode: 0o600 });
      ws.write(Buffer.concat([MAGIC, len, hb]));
      await pipeline(archiveStream(entries, meta, stats), zlib.createGzip({ level: 6 }), encryptor(key, hb, header), ws);
    } else {
      await pipeline(archiveStream(entries, meta, stats), zlib.createGzip({ level: 6 }), createWriteStream(tmp, { mode: 0o600 }));
    }
    await fs.rename(tmp, out);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

/** SHA-256 файлу (контрольна сума для журналу копій). */
export async function fileSha256(file) {
  const h = createHash('sha256');
  for await (const c of createReadStream(file)) h.update(c);
  return h.digest('hex');
}

export const constantEqual = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Знімки старші за N найновіших — видалити. */
export async function pruneSnapshots(dir, keep = 7) {
  let names = [];
  try {
    names = (await fs.readdir(dir)).filter((n) => n.endsWith('.rodiva-snapshot'));
  } catch {
    return [];
  }
  const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await fs.stat(path.join(dir, n))).mtimeMs })));
  const old = withTime.sort((a, b) => b.t - a.t).slice(keep);
  for (const o of old) await fs.rm(path.join(dir, o.n), { force: true });
  return old.map((o) => o.n);
}

export async function latestSnapshotAge(dir) {
  try {
    const names = (await fs.readdir(dir)).filter((n) => n.endsWith('.rodiva-snapshot'));
    let newest = 0;
    for (const n of names) newest = Math.max(newest, (await fs.stat(path.join(dir, n))).mtimeMs);
    return newest ? Date.now() - newest : Infinity;
  } catch {
    return Infinity;
  }
}

export const stamp = (d = new Date()) => {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
};

/** Прочитати копію повністю, нічого не записуючи: чи її можна відновити (цілісність, пароль). */
export async function verifyBackupFile(file, password = null) {
  const counts = { files: 0, bytes: 0, db: 0 };
  const sink = archiveSink(async (e) => {
    if (e.rel.startsWith('db/')) counts.db++;
    if (e.type !== 'dir') {
      counts.files++;
      counts.bytes += e.size;
    }
    return null;
  });
  if (file.endsWith('.rodiva-backup')) await readEncrypted(file, password ?? '', sink);
  else await readSnapshot(file, sink);
  return counts;
}

/**
 * Копія поза цим комп’ютером (RODIVA_BACKUP_COPY_DIR у .env): флешка, мережевий диск або папка OneDrive /
 * Google Диска, яку хмара сама синхронізує. З паролем (RODIVA_BACKUP_PASSWORD) — зашифрована .rodiva-backup;
 * без нього — копія щоденного знімка (без шифрування — лише для папки, до якої немає стороннього доступу).
 * Після запису копію прочитано повністю: якщо її не можна відновити, повертається помилка.
 */
export async function offsiteCopy({ snapshotFile, dir, password, keep = 30, entries, meta }) {
  // відкрита копія поза комп’ютером віддала б секрети (APP_SECRET, пароль бази, ключ сертифіката) — лише з паролем
  if (!password || password.length < 12) throw new Error('копія поза комп’ютером можлива лише зашифрована (RODIVA_BACKUP_PASSWORD ≥ 12 символів)');
  await fs.mkdir(dir, { recursive: true });
  const name = path.basename(snapshotFile).replace(/\.rodiva-snapshot$/, password ? '.rodiva-backup' : '.rodiva-snapshot');
  const out = path.join(dir, name);
  if (password) await writeBackup({ out, entries, meta, password });
  else {
    const tmp = `${out}.${process.pid}.tmp`;
    await fs.copyFile(snapshotFile, tmp);
    await fs.rename(tmp, out);
  }
  const counts = await verifyBackupFile(out, password);
  if (!counts.db) throw new Error(`у копії ${out} немає бази даних`);
  // старі копії в цій папці — лише наші файли RODIVA-…
  const names = (await fs.readdir(dir)).filter((n) => /^RODIVA-.*\.(rodiva-snapshot|rodiva-backup)$/.test(n));
  const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await fs.stat(path.join(dir, n))).mtimeMs })));
  const old = withTime.sort((a, b) => b.t - a.t).slice(keep);
  for (const o of old) await fs.rm(path.join(dir, o.n), { force: true });
  return { file: out, bytes: (await fs.stat(out)).size, encrypted: Boolean(password), files: counts.files, removed: old.length };
}
