// Фонові завдання (ТЗ §16 «Background Jobs: агрокалендар, сповіщення, sync»): кожне з власним
// інтервалом; pg advisory lock гарантує, що в кластері з кількох серверів завдання виконує один.
import { getPool } from '../db/pool.js';
import type pg from 'pg';

export interface Job {
  name: string;
  /** Інтервал, секунд. */
  every: number;
  /** false — завдання з довгими мережевими запитами: без загальної транзакції (кожен запис атомарний) */
  transactional?: boolean;
  run(db: pg.PoolClient, now: Date): Promise<unknown>;
}

const jobs: Job[] = [];
const lastRun = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;
let running = false;

export function registerJob(job: Job): void {
  if (!jobs.some((j) => j.name === job.name)) jobs.push(job);
}

function lockKey(name: string): number {
  let h = 0;
  for (const ch of `rodiva:${name}`) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
  return h;
}

/**
 * Виконати завдання зараз. ifDue — лише якщо з останнього запуску (будь-яким сервером, записаного в job_runs)
 * минув інтервал: розклад спільний для всіх серверів і не скидається перезапуском.
 */
export async function runJobOnce(name: string, now = new Date(), opts: { ifDue?: boolean } = {}): Promise<unknown> {
  const job = jobs.find((j) => j.name === name);
  if (!job) throw new Error(`Невідоме завдання ${name}`);
  const client = await getPool().connect();
  try {
    const got = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [lockKey(name)]);
    if (!got.rows[0].ok) return { skipped: 'locked' };
    if (opts.ifDue) {
      // 5 с запасу: тік таймера може прийти трохи раніше за рівно «інтервал»
      const since = new Date(now.getTime() - (job.every - 5) * 1000);
      const recent = await client.query('SELECT 1 FROM job_runs WHERE name = $1 AND started_at > $2 LIMIT 1', [name, since]).catch(() => ({ rows: [] }));
      if (recent.rows.length) {
        await client.query('SELECT pg_advisory_unlock($1)', [lockKey(name)]);
        return { skipped: 'recent' };
      }
    }
    const run = await client.query('INSERT INTO job_runs (name) VALUES ($1) RETURNING id', [name]).catch(() => null);
    const runId = run?.rows[0]?.id ?? null;
    try {
      const tx = job.transactional !== false;
      if (tx) await client.query('BEGIN');
      const r = await job.run(client, now);
      if (tx) await client.query('COMMIT');
      if (runId) await client.query(`UPDATE job_runs SET finished_at = now(), status = 'ok', stats = $2 WHERE id = $1`, [runId, JSON.stringify(r ?? null)]);
      return r;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (runId) await client.query(`UPDATE job_runs SET finished_at = now(), status = 'error', error = $2 WHERE id = $1`, [runId, (e as Error).message.slice(0, 1000)]).catch(() => undefined);
      throw e;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [lockKey(name)]);
    }
  } finally {
    client.release();
  }
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const now = Date.now();
    for (const job of jobs) {
      const last = lastRun.get(job.name) ?? 0;
      if (now - last < job.every * 1000) continue;
      lastRun.set(job.name, now);
      try {
        const r = await runJobOnce(job.name, new Date(now), { ifDue: true });
        if (process.env.LOG_JOBS === 'true') console.log(`[job] ${job.name}`, r);
      } catch (e) {
        console.error(`[job] ${job.name} помилка:`, (e as Error).message);
      }
    }
  } finally {
    running = false;
  }
}

export function startJobs(intervalSec: number): void {
  if (timer) return;
  // крок — не довший за найкоротший інтервал завдань (доставка повідомлень — 30 с)
  const step = Math.max(5, Math.min(intervalSec, ...jobs.map((j) => j.every)));
  timer = setInterval(() => void tick(), step * 1000);
  setTimeout(() => void tick(), 3000);
}

export function stopJobs(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export function listJobs(): string[] {
  return jobs.map((j) => j.name);
}
