// MiniSQL: обгортка з інтерфейсом node-postgres (Pool / PoolClient) над вбудованим рушієм.
import { Database, type ExecResult, type Session, type SnapshotData } from './engine.js';
import { TRIGGERS } from './triggers.js';
import { cloneValue } from './values.js';

function randomUuid(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface MiniQueryResult {
  rows: any[];
  rowCount: number;
  command: string;
  fields: Array<{ name: string }>;
}

function toResult(r: ExecResult): MiniQueryResult {
  return {
    rows: r.rows.map((row) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) o[k] = cloneValue(v);
      return o;
    }),
    rowCount: r.rowCount,
    command: r.command,
    fields: r.fields.map((name) => ({ name }))
  };
}

/**
 * Черга транзакцій: рушій не має ізоляції рядків, тож транзакції з різних з'єднань виконуються по черзі
 * (між await усередині транзакції інший запит не побачить і не відкотить її зміни). Тайм-аут — захист від
 * взаємного очікування, якщо код відкриває другу транзакцію всередині першої.
 */
export class TxLock {
  private tail: Promise<void> = Promise.resolve();
  constructor(private timeoutMs = 8000) {}
  async acquire(): Promise<() => void> {
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const prev = this.tail;
    this.tail = prev.then(() => mine);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([prev, new Promise<void>((r) => (timer = setTimeout(r, this.timeoutMs)))]);
    if (timer !== undefined) clearTimeout(timer);
    let done = false;
    return () => {
      if (!done) {
        done = true;
        release();
      }
    };
  }
}

const BEGIN_RE = /^\s*(BEGIN|START\s+TRANSACTION)\b/i;

export class MiniClient {
  private sess: Session;
  private unlock: (() => void) | null = null;
  constructor(private db: Database, private lock?: TxLock) {
    this.sess = db.newSession();
  }
  async query(text: string | { text: string; values?: unknown[] }, params: unknown[] = []): Promise<MiniQueryResult> {
    const sql = typeof text === 'string' ? text : text.text;
    const values = typeof text === 'string' ? params : text.values ?? [];
    if (this.lock && !this.sess.inTx && !this.unlock && BEGIN_RE.test(sql)) this.unlock = await this.lock.acquire();
    try {
      return toResult(this.db.exec(sql, values ?? [], this.sess));
    } finally {
      this.releaseLockIfIdle();
    }
  }
  private releaseLockIfIdle(): void {
    if (!this.sess.inTx && this.unlock) {
      const u = this.unlock;
      this.unlock = null;
      u();
    }
  }
  release(): void {
    // незавершена транзакція — відкат, як у справжнього пулу після помилки
    if (this.sess.inTx) this.db.exec('ROLLBACK', [], this.sess);
    this.releaseLockIfIdle();
  }
}

export class MiniPool {
  private auto: Session;
  readonly lock = new TxLock();
  constructor(public db: Database) {
    this.auto = db.newSession();
  }
  async query(text: string | { text: string; values?: unknown[] }, params: unknown[] = []): Promise<MiniQueryResult> {
    const sql = typeof text === 'string' ? text : text.text;
    const values = typeof text === 'string' ? params : text.values ?? [];
    return toResult(this.db.exec(sql, values ?? [], this.auto));
  }
  async connect(): Promise<MiniClient> {
    return new MiniClient(this.db, this.lock);
  }
  on(): this {
    return this;
  }
  async end(): Promise<void> {
    /* нічого закривати */
  }
  snapshot(): SnapshotData {
    return this.db.snapshot();
  }
}

export function createMiniDatabase(): Database {
  return new Database(TRIGGERS, randomUuid);
}

export type { SnapshotData };
