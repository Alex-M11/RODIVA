// Пул з'єднань PostgreSQL і транзакції. Усі запити — параметризовані (ТЗ §15.1 SQL injection).
import pg from 'pg';
import { config } from '../config.js';
import { createMiniDatabase, MiniPool } from './minisql/pool.js';

const { Pool, types } = pg;

// numeric → number (значення в межах точності типів схеми), date → рядок РРРР-ММ-ДД, bigint → number
types.setTypeParser(1700, (v: string) => (v === null ? null : Number(v)));
types.setTypeParser(1082, (v: string) => v);
types.setTypeParser(20, (v: string) => Number(v));

export type Queryable = pg.Pool | pg.PoolClient;

let pool: pg.Pool | null = null;

/** Вбудована база (автономна версія в браузері й тести без PostgreSQL): DATABASE_URL=minisql:memory */
let miniPool: MiniPool | null = null;
export function setMiniPool(p: MiniPool | null): void {
  miniPool = p;
}
export function usingMiniSql(): boolean {
  return Boolean(miniPool) || config.databaseUrl.startsWith('minisql:');
}

export function getPool(): pg.Pool {
  if (usingMiniSql()) {
    if (!miniPool) miniPool = new MiniPool(createMiniDatabase());
    return miniPool as unknown as pg.Pool;
  }
  if (!pool) {
    if (!config.databaseUrl) {
      throw new Error('Не задано DATABASE_URL (див. .env.example)');
    }
    pool = new Pool({ connectionString: config.databaseUrl, max: Number(process.env.DB_POOL_MAX ?? 10) });
    pool.on('error', (err: Error) => console.error('[db] помилка з’єднання', err.message));
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (miniPool && config.databaseUrl.startsWith('minisql:')) miniPool = null;
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

export async function query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = [], db: Queryable = getPool()): Promise<T[]> {
  const r = await db.query<T>(text, params as any[]);
  return r.rows;
}

export async function one<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = [], db: Queryable = getPool()): Promise<T | null> {
  const rows = await query<T>(text, params, db);
  return rows[0] ?? null;
}

export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ігноруємо */ }
    throw e;
  } finally {
    client.release();
  }
}

let postgisCache: boolean | null = null;
export async function hasPostgis(db: Queryable = getPool()): Promise<boolean> {
  if (postgisCache !== null) return postgisCache;
  const r = await one<{ ok: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fields' AND column_name = 'geom') AS ok",
    [],
    db
  );
  postgisCache = Boolean(r?.ok);
  return postgisCache;
}
export function resetPostgisCache(): void {
  postgisCache = null;
}
