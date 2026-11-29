// Ланцюжок печаток журналу аудиту (міграція 017).
// Запис потрапляє в audit_logs як і раніше (у транзакції своєї дії), а «печатку» йому ставить окремий крок —
// одразу після запиту, щохвилини фоновим завданням і під час перевірки. Порядок печаток — порядок запечатування
// (не id: транзакції можуть завершуватися не в порядку id), тому жоден запис не пропускається.
//
// Чим це краще за «SHA-256 від попереднього запису» без ключа: такий ланцюжок будь-хто з доступом до бази
// перерахує заново після підробки. Тут hash — HMAC-SHA256 з ключем, виведеним з APP_SECRET, якого в базі немає.
// Від того, хто має і базу, і APP_SECRET (тобто повний контроль над сервером), захищає лише «контрольний код»:
// адміністратор записує його поза сервером, а згодом перевіряє, що історія до цього місця не переписана.
// Останню печатку сервер ще й дублює у файл поза базою (storage/audit-chain-head.json, з HMAC): так видно,
// якщо з бази «зрізали» останні записи разом з їхніми печатками.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { getPool, query, tx, type Queryable } from '../../db/pool.js';

const GENESIS = 'genesis';
/** Запис, запечатаний пізніше за цей час після події, позначається (міг бути доданий «заднім числом»). */
export const LATE_SEAL_MS = 60 * 60 * 1000;

let cachedKey: { secret: string; key: Buffer; id: string } | null = null;
function chainKey(): { key: Buffer; id: string } {
  if (!cachedKey || cachedKey.secret !== config.appSecret) {
    const key = createHmac('sha256', config.appSecret).update('rodiva-audit-chain:v1').digest();
    cachedKey = { secret: config.appSecret, key, id: createHash('sha256').update(key).digest('hex').slice(0, 8) };
  }
  return cachedKey;
}

/** Стабільний JSON: ключі об’єктів за абеткою, дати — ISO. Однаковий для PostgreSQL і MiniSQL. */
export function canonical(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  if (typeof v === 'bigint') return v.toString();
  return JSON.stringify(v);
}

const iso = (x: unknown): string | null => (x === null || x === undefined ? null : new Date(x as string).toISOString());

interface LogRow {
  id: number | string;
  at: Date | string;
  actor_id: string | null;
  actor_role: string | null;
  action: string;
  object_type: string | null;
  object_id: string | null;
  before_json: unknown;
  after_json: unknown;
  ip: string | null;
  user_agent: string | null;
  session_ref: string | null;
}

export function sealOf(prev: string, row: LogRow, key = chainKey().key): string {
  const body = canonical([
    String(row.id), iso(row.at), row.actor_id, row.actor_role, row.action, row.object_type, row.object_id,
    row.before_json ?? null, row.after_json ?? null, row.ip, row.user_agent, row.session_ref
  ]);
  return createHmac('sha256', key).update(`${prev}\n${body}`).digest('hex');
}

const sameHex = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const LOG_COLS = 'l.id, l.at, l.actor_id, l.actor_role, l.action, l.object_type, l.object_id, l.before_json, l.after_json, l.ip, l.user_agent, l.session_ref';

let chainTail: Promise<unknown> = Promise.resolve();

/**
 * Запечатати ще не запечатані записи. full=false — лише «свіжі» (останні тисячі id, швидко, для кожного запиту);
 * full=true — усі (перед перевіркою). Виклики виконуються по черзі в межах процесу; паралельний сервер, якщо
 * такий є, отримає конфлікт унікальності й повторить пізніше — розгалуження ланцюжка неможливе.
 */
export function sealPending(opts: { full?: boolean } = {}): Promise<number> {
  const run = chainTail.then(() => sealBatch(opts));
  chainTail = run.catch(() => undefined);
  return run;
}

async function sealBatch(opts: { full?: boolean }): Promise<number> {
  const { key, id: keyId } = chainKey();
  let total = 0;
  let head: { seq: number; hash: string } | null = null;
  for (let round = 0; round < 1000; round++) {
    const n = await tx(async (db) => {
      const last = (await query<{ seq: number; hash: string; log_id: number }>('SELECT seq, hash, log_id FROM audit_chain ORDER BY seq DESC LIMIT 1', [], db))[0];
      const floor = opts.full || !last ? 0 : Number(last.log_id) - 5000;
      const rows = await query<LogRow>(
        `SELECT ${LOG_COLS} FROM audit_logs l LEFT JOIN audit_chain c ON c.log_id = l.id
          WHERE c.log_id IS NULL AND l.id > $1 ORDER BY l.id LIMIT 500`,
        [floor],
        db
      );
      let seq = last ? Number(last.seq) : 0;
      let prev = last ? last.hash : GENESIS;
      for (const r of rows) {
        seq += 1;
        const hash = sealOf(prev, r, key);
        await query('INSERT INTO audit_chain (seq, log_id, prev_hash, hash, key_id) VALUES ($1, $2, $3, $4, $5)', [seq, r.id, prev, hash, keyId], db);
        prev = hash;
      }
      return { count: rows.length, head: rows.length ? { seq, hash: prev } : null };
    });
    total += n.count;
    if (n.head) head = n.head;
    if (n.count < 500) break;
  }
  if (head) await writeHead(head.seq, head.hash, keyId).catch(() => undefined);
  return total;
}

// ── «Голова» ланцюжка поза базою ────────────────────────────────────────────
interface HeadFile { seq: number; hash: string; key_id: string; at: string; mac: string }
const headMac = (seq: number, hash: string, key = chainKey().key): string => createHmac('sha256', key).update(`head|${seq}|${hash}`).digest('hex');
const headHere = (): boolean => config.env !== 'standalone' && Boolean(config.auditHeadFile);

async function writeHead(seq: number, hash: string, keyId: string): Promise<void> {
  if (!headHere()) return;
  const body: HeadFile = { seq, hash, key_id: keyId, at: new Date().toISOString(), mac: headMac(seq, hash) };
  await fs.mkdir(path.dirname(config.auditHeadFile), { recursive: true });
  const tmp = `${config.auditHeadFile}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(body), { mode: 0o600 });
  await fs.rename(tmp, config.auditHeadFile);
}

function rewriteHead(keyId: string): Promise<void> {
  const run = chainTail.then(async () => {
    const last = (await query<{ seq: number; hash: string }>('SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1'))[0];
    if (last) await writeHead(Number(last.seq), last.hash, keyId);
  });
  chainTail = run.catch(() => undefined);
  return run.catch(() => undefined);
}

async function readHead(): Promise<{ state: 'none' | 'ok' | 'bad_mac' | 'other_key'; head?: HeadFile }> {
  if (!headHere()) return { state: 'none' };
  let raw: string;
  try {
    raw = await fs.readFile(config.auditHeadFile, 'utf8');
  } catch {
    return { state: 'none' };
  }
  try {
    const h = JSON.parse(raw) as HeadFile;
    if (h.key_id !== chainKey().id) return { state: 'other_key', head: h };
    return { state: sameHex(String(h.mac), headMac(Number(h.seq), String(h.hash))) ? 'ok' : 'bad_mac', head: h };
  } catch {
    return { state: 'bad_mac' };
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** Запечатати невдовзі (після змінного запиту): кілька запитів поспіль — одне запечатування. */
export function scheduleSeal(delayMs = 30): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    sealPending().catch(() => undefined); // база зупинена чи ще не мігрована — наступна спроба буде пізніше
  }, delayMs);
  (timer as { unref?: () => void }).unref?.();
}

export type ProblemKind = 'modified' | 'deleted' | 'gap' | 'broken_link' | 'truncated' | 'other_key' | 'late';

export interface ChainReport {
  ok: boolean;
  checked_at: string;
  total_logs: number;
  sealed: number;
  unsealed: number;
  counts: Record<ProblemKind, number>;
  problems: Array<{ kind: ProblemKind; seq: number; log_id: number | null; at: string | null; sealed_at: string | null; action: string | null }>;
  head: { seq: number; code: string; sealed_at: string } | null;
  key_id: string;
  /** копія останньої печатки поза базою: none — файлу немає (нова установка, база перенесена) */
  head_file: 'none' | 'ok' | 'mismatch' | 'bad_mac' | 'other_key';
}

export const controlCode = (seq: number, hash: string): string => `${seq}-${hash.slice(0, 12)}`;

/** Повна перевірка ланцюжка. Спершу запечатує все, що ще не запечатане. */
export async function verifyChain(db: Queryable = getPool()): Promise<ChainReport> {
  await sealPending({ full: true }).catch(() => undefined);
  const { key, id: keyId } = chainKey();
  const counts: Record<ProblemKind, number> = { modified: 0, deleted: 0, gap: 0, broken_link: 0, truncated: 0, other_key: 0, late: 0 };
  const problems: ChainReport['problems'] = [];
  const add = (kind: ProblemKind, c: any) => {
    counts[kind]++;
    if (problems.length < 50) problems.push({ kind, seq: Number(c.seq), log_id: c.c_log_id === null || c.c_log_id === undefined ? null : Number(c.c_log_id), at: iso(c.at), sealed_at: iso(c.sealed_at), action: c.action ?? null });
  };
  let expectSeq = 1;
  let prev = GENESIS;
  let sealed = 0;
  let head: ChainReport['head'] = null;
  let after = 0;
  for (;;) {
    const rows = await query<any>(
      `SELECT c.seq, c.log_id AS c_log_id, c.prev_hash, c.hash, c.key_id, c.sealed_at, l.id AS present, ${LOG_COLS}
         FROM audit_chain c LEFT JOIN audit_logs l ON l.id = c.log_id
        WHERE c.seq > $1 ORDER BY c.seq LIMIT 2000`,
      [after],
      db
    );
    if (!rows.length) break;
    for (const c of rows) {
      const seq = Number(c.seq);
      sealed++;
      if (seq !== expectSeq) add('gap', c);
      expectSeq = seq + 1;
      if (!sameHex(String(c.prev_hash), prev)) add('broken_link', c);
      if (c.present === null || c.present === undefined) add('deleted', c);
      else if (c.key_id !== keyId) add('other_key', c);
      else if (!sameHex(sealOf(String(c.prev_hash), { ...c, id: c.c_log_id }, key), String(c.hash))) add('modified', c);
      else if (new Date(c.sealed_at).getTime() - new Date(c.at).getTime() > LATE_SEAL_MS) add('late', c);
      prev = String(c.hash);
      head = { seq, code: controlCode(seq, String(c.hash)), sealed_at: iso(c.sealed_at)! };
      after = seq;
    }
  }
  const total = Number((await query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs', [], db))[0]?.n ?? 0);
  const unsealed = Number((await query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs l LEFT JOIN audit_chain c ON c.log_id = l.id WHERE c.log_id IS NULL', [], db))[0]?.n ?? 0);
  // зрізаний «хвіст»: у файлі поза базою є печатка, якої в базі вже немає (або вона інша)
  const hf = await readHead();
  let headFile: ChainReport['head_file'] = hf.state === 'ok' ? 'ok' : hf.state;
  if (hf.state === 'ok' && hf.head) {
    const row = (await query<{ hash: string; sealed_at: Date }>('SELECT hash, sealed_at FROM audit_chain WHERE seq = $1', [hf.head.seq], db))[0];
    if (!row || !sameHex(row.hash, String(hf.head.hash))) {
      headFile = 'mismatch';
      counts.truncated++;
      problems.unshift({ kind: 'truncated', seq: Number(hf.head.seq), log_id: null, at: null, sealed_at: hf.head.at, action: null });
    }
  }
  // файлу ще немає (оновлення з попередньої версії, база перенесена) чи APP_SECRET змінено — записати заново
  if (head && (hf.state === 'none' || hf.state === 'other_key')) await rewriteHead(keyId);
  const failed = counts.modified + counts.deleted + counts.gap + counts.broken_link + counts.truncated + (headFile === 'bad_mac' ? 1 : 0);
  return {
    ok: failed === 0 && counts.other_key === 0,
    checked_at: new Date().toISOString(),
    total_logs: total,
    sealed,
    unsealed,
    counts,
    problems,
    head,
    key_id: keyId,
    head_file: headFile
  };
}

/** Перевірити записаний раніше контрольний код: історія до цього місця не переписана? */
export async function checkControlCode(code: string, db: Queryable = getPool()): Promise<{ valid_format: boolean; found: boolean; match: boolean; seq: number | null; sealed_at: string | null }> {
  const m = /^\s*(\d{1,12})\s*-\s*([0-9a-f]{12})\s*$/i.exec(code);
  if (!m) return { valid_format: false, found: false, match: false, seq: null, sealed_at: null };
  const seq = Number(m[1]);
  const row = (await query<{ hash: string; sealed_at: Date }>('SELECT hash, sealed_at FROM audit_chain WHERE seq = $1', [seq], db))[0];
  if (!row) return { valid_format: true, found: false, match: false, seq, sealed_at: null };
  return { valid_format: true, found: true, match: row.hash.slice(0, 12).toLowerCase() === m[2].toLowerCase(), seq, sealed_at: iso(row.sealed_at) };
}
