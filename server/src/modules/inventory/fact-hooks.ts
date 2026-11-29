// Розширення факту операції (ТЗ §10.3): кожна витрата пов'язується з операцією, операція — з полем,
// сезоном і технікою. ext.materials — матеріали зі складу (FIFO або вибрана партія);
// ext.machine_hours — показники мотогодин машини на початку/в кінці роботи.
import { one, query } from '../../db/pool.js';
import { unprocessable } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { checkHoursReading } from '../../../../shared/src/machinery.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { round } from '../../../../shared/src/units.js';
import { factHooks, type FactHookCtx } from '../records/hooks.js';
import { planMaterials, recordMaterials, reverseOperationUsages, type PlannedMaterial } from './inventory.service.js';
import { neighbourReadings, refreshMachine } from '../machinery/machinery.service.js';

const materialsSchema = v.array(
  v.object({
    product_id: v.uuid(),
    lot_id: v.optional(v.nullable(v.uuid())),
    quantity: v.quantity(['kg', 't', 'g', 'l', 'pcs'], { positive: true }),
    note: v.optional(v.nullable(v.string({ max: 300 })))
  }),
  { max: 12 }
);
const hoursSchema = v.object({
  start: v.optional(v.nullable(v.number({ min: 0, max: 1000000 }))),
  end: v.number({ min: 0, max: 1000000 })
});

interface State {
  planned: PlannedMaterial[];
  hours: { start: number | null; end: number } | null;
  reversedFrom: string | null;
}
const state = new WeakMap<object, State>();

async function prepare(h: FactHookCtx): Promise<void> {
  if (!h.supersedes) return;
  // виправлення факту: витрати попередньої версії повертаються на склад (сторно), нова версія списує свої
  const n = await reverseOperationUsages(h.db, h.supersedes.id, h.user, 'Виправлення факту операції');
  // мотогодини попередньої версії більше не діють — нова версія запише свої
  const voided = await query<{ machinery_id: string }>(
    `UPDATE machine_events SET voided_at = now(), voided_reason = 'Виправлення факту операції', voided_by = $2
      WHERE operation_id = $1 AND kind = 'hours_reading' AND voided_at IS NULL RETURNING machinery_id`,
    [h.supersedes.id, h.user.id],
    h.db
  );
  for (const m of new Set(voided.map((x) => x.machinery_id))) await refreshMachine(h.db, m, h.field.farm_timezone);
  state.set(h.input, { planned: [], hours: null, reversedFrom: n ? h.supersedes.id : null });
}

async function before(h: FactHookCtx) {
  const st: State = state.get(h.input) ?? { planned: [], hours: null, reversedFrom: null };
  state.set(h.input, st);
  const ext = h.input.ext ?? {};
  const warnings: string[] = [];
  const params: Record<string, unknown> = {};

  if (ext.materials !== undefined) {
    const r = materialsSchema.parse(ext.materials, 'ext.materials');
    if (!r.ok) throw unprocessable(`Перевірте матеріали: ${r.issues.map((i) => i.message).join('; ')}`, r.issues);
    if (r.value.length) {
      const today = dateInTz(new Date(String(h.input.performed_from)), h.field.farm_timezone);
      const res = await planMaterials(h.db, h.field.farm_id, r.value, today);
      st.planned = res.planned;
      warnings.push(...res.warnings);
      params.materials = res.planned.map((p) => ({
        product_id: p.product.id,
        product_name: p.product.name,
        category: p.product.category,
        quantity: p.request.quantity,
        mode: p.mode,
        lots: p.allocation.allocations.map((a) => ({ lot_id: a.lot_id, lot_code: a.lot_code, quantity: a.quantity })),
        shortfall: p.allocation.shortfall
      }));
    }
  }

  if (ext.machine_hours !== undefined && ext.machine_hours !== null) {
    if (!h.input.machinery_id) throw unprocessable('Мотогодини вказано без техніки — оберіть машину', [{ path: 'machinery_id', message: 'Оберіть техніку' }]);
    const r = hoursSchema.parse(ext.machine_hours, 'ext.machine_hours');
    if (!r.ok) throw unprocessable('Перевірте мотогодини', r.issues);
    const { start, end } = r.value;
    if (start !== null && start !== undefined && end < start) throw unprocessable('Мотогодини в кінці роботи менші, ніж на початку', [{ path: 'ext.machine_hours.end', message: 'Менше за початок' }]);
    // кожен показник — у межах сусідніх за часом показників цієї машини
    const fromAt = String(h.input.performed_from);
    const toAt = String(h.input.performed_to ?? new Date(new Date(fromAt).getTime() + 1000).toISOString());
    let err: string | null = null;
    if (start !== null && start !== undefined) {
      const n0 = await neighbourReadings(h.db, h.input.machinery_id, fromAt);
      err = checkHoursReading(start, n0.before, n0.after);
    }
    if (!err) {
      const n1 = await neighbourReadings(h.db, h.input.machinery_id, toAt);
      err = checkHoursReading(end, n1.before, n1.after);
    }
    if (err) throw unprocessable(err, [{ path: 'ext.machine_hours', message: err }]);
    st.hours = { start: start ?? null, end };
    params.machine_hours = { start: start ?? null, end, worked: start !== null && start !== undefined ? round(end - start, 1) : null };
  }

  if (h.input.machinery_id) {
    const m = await one<{ status: string; model: string; asset_code: string; retired_at: string | null }>('SELECT status, model, asset_code, retired_at FROM machinery WHERE id = $1', [h.input.machinery_id], h.db);
    if (m?.retired_at && new Date(String(h.input.performed_from)) > new Date(m.retired_at)) {
      throw unprocessable(`Машину ${m.model} (${m.asset_code}) списано — оберіть іншу техніку`, [{ path: 'machinery_id', message: 'Списана' }]);
    }
    if (m?.status === 'broken') warnings.push(`Машина ${m.model} (${m.asset_code}) позначена несправною. Якщо несправність усунено — зафіксуйте ремонт у картці техніки.`);
  }
  return { params, warnings };
}

async function after(h: FactHookCtx) {
  const st = state.get(h.input);
  if (!st || !h.fact) return;
  const out: Record<string, unknown> = {};
  if (st.reversedFrom) {
    await query('UPDATE input_usages SET reversed_by_operation_id = $2 WHERE operation_id = $1 AND reversed_at IS NOT NULL AND reversed_by_operation_id IS NULL', [st.reversedFrom, h.fact.id], h.db);
  }
  if (st.planned.length) out.inventory = { materials: await recordMaterials(h.db, h.fact.id, h.field.farm_id, st.planned) };
  if (st.hours && h.input.machinery_id) {
    if (st.hours.start !== null) {
      await query(
        `INSERT INTO machine_events (machinery_id, kind, occurred_at, hours_reading, description, operation_id, source, created_by)
         VALUES ($1, 'hours_reading', $2, $3, 'Початок роботи', $4, 'operation', $5)`,
        [h.input.machinery_id, h.input.performed_from, st.hours.start, h.fact.id, h.user.id],
        h.db
      );
    }
    const endAt = h.input.performed_to ?? new Date(new Date(String(h.input.performed_from)).getTime() + 1000).toISOString();
    await query(
      `INSERT INTO machine_events (machinery_id, kind, occurred_at, hours_reading, description, operation_id, source, created_by)
       VALUES ($1, 'hours_reading', $2, $3, 'Кінець роботи', $4, 'operation', $5)`,
      [h.input.machinery_id, endAt, st.hours.end, h.fact.id, h.user.id],
      h.db
    );
    out.machine = await refreshMachine(h.db, h.input.machinery_id, h.field.farm_timezone);
  }
  state.delete(h.input);
  return out;
}

let registered = false;
export function registerInventoryFactHooks(): void {
  if (registered) return;
  registered = true;
  factHooks.prepare.push(prepare);
  factHooks.before.push(before);
  factHooks.after.push(after);
}
