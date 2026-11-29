// AgroCalculator (ТЗ §5.7): формула, кроки, версія методики, джерело; збережений розрахунок відтворюваний.
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, conflict, created, idParam, intQuery, me, notFound, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { CALCULATORS, CalcInputError, findCalculator, runCalculator } from '../../../../shared/src/calculators.js';
import { getFieldFor } from '../access.js';
import { audit } from '../audit/audit.js';

function listDefs() {
  return {
    items: CALCULATORS.map((c) => ({
      id: c.id, title: c.title, description: c.description, methodVersion: c.methodVersion, formula: c.formula,
      source: c.source, inputs: c.inputs, limits: c.limits
    }))
  };
}

const runSchema = v.object({
  calculator: v.string({ min: 2, max: 40 }),
  inputs: v.record(4000),
  field_id: v.optional(v.nullable(v.uuid())),
  title: v.optional(v.nullable(v.string({ max: 200 }))),
  save: v.optional(v.boolean()),
  client_event_id: v.optional(v.uuid())
});

function toNumbers(raw: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(raw)) {
    if (val === null || val === undefined || val === '') continue;
    const n = typeof val === 'string' ? Number(val.replace(',', '.')) : Number(val);
    if (!Number.isFinite(n)) throw unprocessable(`«${k}»: потрібне число`);
    out[k] = n;
  }
  return out;
}

async function run(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(runSchema);
  const def = findCalculator(b.calculator);
  if (!def) throw unprocessable('Невідомий калькулятор');
  let result;
  const inputs = toNumbers(b.inputs);
  try {
    result = runCalculator(b.calculator, inputs);
  } catch (e) {
    if (e instanceof CalcInputError) throw unprocessable(e.message, [{ path: `inputs.${e.field}`, message: e.message }]);
    throw e;
  }
  if (!b.save) return { result };
  return tx(async (db) => {
    if (b.client_event_id) {
      const ex = await one('SELECT * FROM calculations WHERE client_event_id = $1', [b.client_event_id], db);
      if (ex) {
        if (ex.user_id !== user.id) throw conflict('Ідентифікатор події вже використано');
        if (ex.field_id) await getFieldFor(db, user, ex.field_id, 'read');
        return { result, saved: ex, duplicate: true };
      }
    }
    if (b.field_id) await getFieldFor(db, user, b.field_id, 'read');
    const row = await one(
      `INSERT INTO calculations (user_id, field_id, calculator, method_version, inputs, outputs, source_id, title, client_event_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [user.id, b.field_id ?? null, def.id, result.methodVersion, JSON.stringify(inputs), JSON.stringify(result.outputs), result.source.id, b.title ?? null, b.client_event_id ?? null],
      db
    );
    await audit(db, ctx, { action: 'calculation.save', objectType: 'calculation', objectId: row.id, after: { calculator: def.id, method_version: result.methodVersion, field_id: b.field_id ?? null } });
    return created({ result, saved: row });
  });
}

async function listMine(ctx: Ctx) {
  const user = me(ctx);
  const limit = intQuery(ctx, 'limit', 50, 1, 200);
  const rows = await query(
    `SELECT c.*, f.name AS field_name FROM calculations c LEFT JOIN fields f ON f.id = c.field_id
      WHERE c.user_id = $1 ORDER BY c.created_at DESC LIMIT $2`,
    [user.id, limit]
  );
  return { items: rows };
}

/** Канонічний JSON (JSONB у PostgreSQL не зберігає порядок ключів). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** Відтворення: повторний розрахунок за збереженими вхідними даними й порівняння з результатом. */
async function reproduce(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const row = await one('SELECT * FROM calculations WHERE id = $1', [id]);
  if (!row) throw notFound('Розрахунок не знайдено');
  if (row.user_id !== user.id) {
    if (!row.field_id) throw notFound('Розрахунок не знайдено');
    await getFieldFor(getPool(), user, row.field_id, 'read');
  }
  const def = findCalculator(row.calculator);
  const current = def ? runCalculator(row.calculator, row.inputs) : null;
  const sameMethod = def?.methodVersion === row.method_version;
  const same = current ? canonical(current.outputs) === canonical(row.outputs) : false;
  return {
    saved: row,
    current,
    reproducible: sameMethod && same,
    note: !def ? 'Калькулятор більше не доступний.' : !sameMethod ? `Методику оновлено (${row.method_version} → ${def.methodVersion}); збережений результат відповідає старій версії.` : same ? 'Результат відтворено з тих самих вхідних даних.' : 'Результат відрізняється — перевірте вхідні дані.'
  };
}

export function registerCalculatorRoutes(r: Router): void {
  r.get('/api/v1/calculators', listDefs, { auth: true });
  r.post('/api/v1/calculations', run, { auth: true });
  r.get('/api/v1/calculations', listMine, { auth: true });
  r.get('/api/v1/calculations/:id', reproduce, { auth: true });
}
