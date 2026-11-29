// Повна історія змін критичних об'єктів (ТЗ §5.20, §21.3): поле (з культурами, планами, фактами,
// спостереженнями, урожаєм), техніка, партія складу, продукт — з журналу аудиту, з перевіркою доступу.
import { getPool, one, query } from '../../db/pool.js';
import { Router, badRequest, idParam, me, notFound, type Ctx } from '../../http/core.js';
import { getFarmFor, getFieldFor, isStaff } from '../access.js';
import { getMachineFor } from '../machinery/machinery.service.js';
import { ROLE_TEXT } from '../../../../shared/src/domain.js';

const STAFF_ONLY_KEYS = new Set(['cadastral_number']);

/** Прибрати з «було/стало» відомості лише для персоналу (кадастровий номер) — для студентів. */
export function stripStaffOnly(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !STAFF_ONLY_KEYS.has(k)));
}

export const ACTION_TEXT: Record<string, string> = {
  'field.create': 'Поле створено',
  'field.update': 'Змінено поле (межі чи паспорт)',
  'field.archive': 'Поле перенесено в архів',
  'field.unarchive': 'Поле повернуто з архіву',
  'field.export': 'Межі експортовано (GeoJSON/KML)',
  'field.assign': 'Поле призначено студенту',
  'field.unassign': 'Призначення знято',
  'soil.add': 'Додано аналіз ґрунту',
  'soil.mark_unknown': 'Ґрунт позначено як невідомий',
  'zone.create': 'Додано зону поля',
  'cycle.create': 'Додано культуру в сезоні',
  'cycle.update': 'Змінено культуру в сезоні',
  'plan.create': 'Створено план операції',
  'plan.update': 'Змінено план операції',
  'operation.fact': 'Зафіксовано факт операції',
  'operation.correct': 'Виправлення факту (новим записом)',
  'operation.verify': 'Факт перевірено',
  'observation.create': 'Додано спостереження',
  'observation.review': 'Спостереження перевірено',
  'observation.comment': 'Коментар до спостереження',
  'harvest.create': 'Зафіксовано урожай',
  'satellite.refresh': 'Оновлено супутникові знімки',
  'satellite.anomaly.review': 'Переглянуто супутникову підказку',
  'machinery.create': 'Техніку додано',
  'machinery.update': 'Змінено картку техніки',
  'machinery.plan_create': 'Заплановано ТО',
  'machinery.plan_update': 'Змінено план ТО',
  'machinery.plan_cancel': 'Скасовано план ТО',
  'machinery.void_event': 'Запис журналу позначено недійсним',
  'machinery.hours': 'Записано мотогодини',
  'machinery.maintenance': 'Виконано ТО',
  'machinery.defect': 'Повідомлено про несправність',
  'machinery.repair': 'Виконано ремонт',
  'lot.create': 'Партію оприбутковано',
  'stock.reversal': 'Сторно руху запасу',
  'stock.writeoff': 'Списання',
  'stock.adjustment': 'Коригування залишку',
  'stock.shortfall_allocate': 'Нестачу матеріалу розподілено',
  'stock.shortfall_dismiss': 'Нестачу матеріалу закрито',
  'product.create': 'Продукт додано',
  'product.update': 'Змінено продукт',
  'reference.propose': 'Запропоновано зміну довідника',
  'reference.review': 'Пропозицію довідника перевірено',
  'reference.reject': 'Пропозицію довідника відхилено',
  'reference.publish': 'Опубліковано нову версію довідника',
  'reference.retire': 'Запис довідника виведено з ужитку'
};

const OBJECT_TEXT: Record<string, string> = {
  field: 'поле', cycle: 'культура', plan: 'план', operation: 'операція', observation: 'спостереження', harvest: 'урожай',
  satellite_anomaly: 'супутник', machinery: 'техніка', maintenance_plan: 'план ТО', machine_event: 'журнал техніки',
  input_lot: 'партія', material_shortfall: 'нестача', product: 'продукт', crop: 'культура (довідник)', source: 'джерело (довідник)'
};

/** Ключі, які не показуються в історії (технічні або персональні). */
const HIDDEN = new Set(['id', 'version', 'updated_at', 'created_at', 'created_by', 'ip', 'user_agent', 'session_ref', 'boundary']);

function short(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.length > 200 ? `${v.slice(0, 200)}…` : v;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  const s = JSON.stringify(v);
  return s.length > 200 ? `${s.slice(0, 200)}…` : v;
}

/** Зміни між станами «до» та «після» на верхньому рівні (лише ключі, що відрізняються). */
export function diffObjects(before: unknown, after: unknown): Array<{ key: string; before: unknown; after: unknown }> {
  const b = before && typeof before === 'object' && !Array.isArray(before) ? (before as Record<string, unknown>) : {};
  const a = after && typeof after === 'object' && !Array.isArray(after) ? (after as Record<string, unknown>) : {};
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => !HIDDEN.has(k));
  const out: Array<{ key: string; before: unknown; after: unknown }> = [];
  for (const k of keys) {
    const x = b[k] ?? null;
    const y = a[k] ?? null;
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ key: k, before: short(x), after: short(y) });
  }
  return out.slice(0, 30);
}

interface Scope {
  pairs: Array<[string, string[]]>;
}

async function fieldScope(fieldId: string): Promise<Scope> {
  const ids = async (sql: string) => (await query<{ id: string }>(sql, [fieldId])).map((r) => String(r.id));
  const cycles = await ids('SELECT id FROM crop_cycles WHERE field_id = $1');
  const ops = await ids('SELECT o.id FROM operations o JOIN crop_cycles c ON c.id = o.crop_cycle_id WHERE c.field_id = $1');
  const obs = await ids('SELECT id FROM observations WHERE field_id = $1');
  const harvests = await ids('SELECT h.id FROM harvests h JOIN crop_cycles c ON c.id = h.crop_cycle_id WHERE c.field_id = $1');
  const anomalies = await ids('SELECT id FROM satellite_anomalies WHERE field_id = $1');
  return {
    pairs: [
      ['field', [fieldId]],
      ['cycle', cycles],
      ['plan', ops],
      ['operation', ops],
      ['observation', obs],
      ['harvest', harvests],
      ['satellite_anomaly', anomalies]
    ]
  };
}

async function entries(scope: Scope, viewer: { id: string; role: string }, limit: number) {
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const [type, ids] of scope.pairs) {
    if (!ids.length) continue;
    params.push(type, ids);
    conds.push(`(a.object_type = $${params.length - 1} AND a.object_id = ANY($${params.length}::text[]))`);
  }
  if (!conds.length) return [];
  params.push(limit);
  const rows = await query(
    `SELECT a.id, a.at, a.action, a.object_type, a.object_id, a.before_json, a.after_json, a.actor_id, a.actor_role, u.display_name AS actor_name
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
      WHERE (${conds.join(' OR ')}) AND a.action NOT IN ('field.view', 'calendar.export_ics') AND a.action NOT LIKE 'consultant.%'
      ORDER BY a.at DESC, a.id DESC LIMIT $${params.length}`,
    params
  );
  const staffViewer = isStaff(viewer as never);
  return rows.map((r) => {
    // студентам не розкриваємо імена інших студентів (лише роль); персонал і свої дії — з іменем
    const showName = staffViewer || r.actor_id === viewer.id || (r.actor_role && r.actor_role !== 'student');
    return {
      id: Number(r.id),
      at: r.at,
      action: r.action,
      action_text: ACTION_TEXT[r.action] ?? r.action,
      object_type: r.object_type,
      object_text: OBJECT_TEXT[r.object_type] ?? r.object_type,
      object_id: r.object_id,
      actor: r.actor_id ? (showName ? r.actor_name ?? 'користувач' : 'студент(ка)') : 'система',
      actor_role: r.actor_role ? ROLE_TEXT[r.actor_role as keyof typeof ROLE_TEXT] ?? r.actor_role : null,
      // кадастровий номер студентам не показуємо й в історії
      changes: diffObjects(r.before_json, r.after_json).filter((c) => staffViewer || !STAFF_ONLY_KEYS.has(c.key))
    };
  });
}

async function history(ctx: Ctx) {
  const user = me(ctx);
  const type = ctx.params.type;
  const id = idParam(ctx);
  const db = getPool();
  const limit = Math.min(500, Math.max(10, Number(ctx.query.get('limit') ?? 200) || 200));
  let scope: Scope;
  let title: string;
  if (type === 'field') {
    const f = await getFieldFor(db, user, id, 'read');
    if (user.role === 'student' && !f.is_assigned && f.created_by !== user.id) throw notFound();
    scope = await fieldScope(f.id);
    title = f.name;
  } else if (type === 'machinery') {
    const { machine } = await getMachineFor(db, user, id, 'read');
    const events = (await query<{ id: string }>('SELECT id FROM machine_events WHERE machinery_id = $1', [id])).map((r) => r.id);
    const plans = (await query<{ id: string }>('SELECT id FROM maintenance_plans WHERE machinery_id = $1', [id])).map((r) => r.id);
    scope = { pairs: [['machinery', [id]], ['machine_event', events], ['maintenance_plan', plans]] };
    title = `${machine.model}${machine.asset_code ? ` (${machine.asset_code})` : ''}`;
  } else if (type === 'input_lot') {
    const lot = await one<{ farm_id: string; name: string; lot_code: string | null }>('SELECT farm_id, name, lot_code FROM input_lots WHERE id = $1', [id]);
    if (!lot) throw notFound();
    await getFarmFor(db, user, lot.farm_id, 'read');
    scope = { pairs: [['input_lot', [id]]] };
    title = `${lot.name}${lot.lot_code ? ` · ${lot.lot_code}` : ''}`;
  } else if (type === 'product') {
    const p = await one<{ farm_id: string; name: string }>('SELECT farm_id, name FROM products WHERE id = $1', [id]);
    if (!p) throw notFound();
    await getFarmFor(db, user, p.farm_id, 'read');
    const lots = (await query<{ id: string }>('SELECT id FROM input_lots WHERE product_id = $1', [id])).map((r) => r.id);
    const shortfalls = (await query<{ id: string }>('SELECT id FROM material_shortfalls WHERE product_id = $1', [id])).map((r) => r.id);
    scope = { pairs: [['product', [id]], ['input_lot', lots], ['material_shortfall', shortfalls]] };
    title = p.name;
  } else {
    throw badRequest('Невідомий тип об’єкта');
  }
  return { title, items: await entries(scope, user, limit) };
}

export function registerHistoryRoutes(r: Router): void {
  r.get('/api/v1/history/:type/:id', history, { auth: true });
}
