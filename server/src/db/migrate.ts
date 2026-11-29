// Міграції: SQL-файли server/src/db/migrations/NNN_*.sql у порядку номерів, кожен у транзакції.
//   node dist/server/src/db/migrate.js           — застосувати нові
//   node dist/server/src/db/migrate.js --reset   — очистити схему public і застосувати всі (лише не в production)
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, isProduction } from '../config.js';
import { closePool, getPool, resetPostgisCache } from './pool.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(opts: { reset?: boolean; quiet?: boolean } = {}): Promise<string[]> {
  const pool = getPool();
  if (opts.reset) {
    if (isProduction()) throw new Error('--reset заборонено в production');
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    resetPostgisCache();
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r: { name: string }) => r.name));
  const files = (await fs.readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = await fs.readFile(path.join(dir, f), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await client.query('COMMIT');
      applied.push(f);
      if (!opts.quiet) console.log(`  ✓ ${f}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Міграція ${f} не вдалася: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
  resetPostgisCache();
  return applied;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const reset = process.argv.includes('--reset');
  console.log(`Міграції бази ${config.databaseUrl.replace(/:[^:@/]+@/, ':***@')}${reset ? ' (з очищенням)' : ''}`);
  migrate({ reset })
    .then((a) => {
      console.log(a.length ? `Застосовано міграцій: ${a.length}` : 'Схема актуальна');
      return closePool();
    })
    .catch(async (e) => {
      console.error(e.message);
      await closePool();
      process.exit(1);
    });
}
