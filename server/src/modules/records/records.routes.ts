// REST для фактів операцій, перевірки записів і урожаю.
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, created, idParam, me, notFound, type Ctx } from '../../http/core.js';
import { getCycleFor } from '../access.js';
import { createFact, createHarvest, factInputSchema, harvestSchema, verifyFact, verifySchema } from './records.service.js';

async function postFact(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(factInputSchema);
  return tx(async (db) => {
    const r = await createFact(db, user, b, ctx);
    return r.duplicate ? r : created(r);
  });
}

async function postCorrection(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(factInputSchema);
  return tx(async (db) => created(await createFact(db, user, { ...b, supersedes_id: id }, ctx)));
}

async function getFact(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const f = await one('SELECT * FROM operations WHERE id = $1', [id]);
  if (!f) throw notFound('Запис не знайдено');
  await getCycleFor(getPool(), user, f.crop_cycle_id, 'read');
  const chain = await query(
    `WITH RECURSIVE prev AS (
       SELECT id, supersedes_id, created_at, 0 AS depth FROM operations WHERE id = $1
       UNION ALL SELECT o.id, o.supersedes_id, o.created_at, prev.depth + 1 FROM operations o JOIN prev ON o.id = prev.supersedes_id WHERE prev.depth < 50
     ) SELECT id, created_at FROM prev ORDER BY depth`,
    [id]
  );
  const usages = await query('SELECT u.*, l.lot_code, l.name AS lot_name FROM input_usages u JOIN input_lots l ON l.id = u.input_lot_id WHERE u.operation_id = $1', [id]);
  return { fact: f, versions: chain, usages };
}

async function postVerify(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(verifySchema);
  return tx(async (db) => verifyFact(db, user, id, b, ctx));
}

async function postHarvest(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(harvestSchema);
  return tx(async (db) => {
    const r = await createHarvest(db, user, b, ctx);
    return r.duplicate ? r : created(r);
  });
}

export function registerRecordRoutes(r: Router): void {
  r.post('/api/v1/operations', postFact, { auth: true });
  r.get('/api/v1/operations/:id', getFact, { auth: true });
  r.post('/api/v1/operations/:id/corrections', postCorrection, { auth: true });
  r.post('/api/v1/operations/:id/verify', postVerify, { auth: true });
  r.post('/api/v1/harvests', postHarvest, { auth: true });
}
