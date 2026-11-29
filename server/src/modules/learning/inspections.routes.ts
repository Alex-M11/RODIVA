// Завдання на огляд поля за маршрутом (ТЗ §32.1, V2): викладач/агроном ставить контрольні точки на
// карті поля й призначає студентів; студент проходить точки (спостереження з фото й GPS), видно виконання.
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { Router, conflict, created, forbidden, idParam, isUuid, me, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v, type Infer } from '../../../../shared/src/validation.js';
import { pointInPolygon, type Polygon } from '../../../../shared/src/geo.js';
import { distanceM, POINT_RADIUS_M } from '../../../../shared/src/learning.js';
import { audit } from '../audit/audit.js';
import { getFieldFor } from '../access.js';
import { notifyUsers } from '../notifications/notify.js';
import { registerSyncHandler } from '../sync/sync.routes.js';
import { getGroupAccess } from './access.js';

const pointSchema = v.object({
  id: v.optional(v.string({ min: 1, max: 20, pattern: /^[A-Za-z0-9_-]+$/ })),
  label: v.string({ min: 1, max: 60 }),
  lat: v.number({ min: -90, max: 90 }),
  lon: v.number({ min: -180, max: 180 }),
  note: v.optional(v.nullable(v.string({ max: 500 })))
});
const taskSchema = v.object({
  field_id: v.uuid(),
  group_id: v.uuid(),
  title: v.string({ min: 3, max: 200 }),
  instructions: v.optional(v.nullable(v.string({ max: 5000 }))),
  points: v.array(pointSchema, { min: 1, max: 50 }),
  due_date: v.optional(v.nullable(v.date())),
  required: v.optional(v.boolean()),
  assignee_ids: v.array(v.uuid(), { min: 1, max: 200 })
});

async function getTask(db: Queryable, user: AuthUser, id: string) {
  const t = await one('SELECT t.*, f.name AS field_name, f.farm_id, f.boundary FROM inspection_tasks t JOIN fields f ON f.id = t.field_id WHERE t.id = $1', [id], db);
  if (!t) throw notFound('Завдання на огляд не знайдено');
  const assigned = Boolean(await one('SELECT 1 FROM inspection_assignees WHERE task_id = $1 AND user_id = $2', [id, user.id], db));
  const manager = user.role === 'admin' || t.created_by === user.id || (t.group_id ? await getGroupAccess(db, user, t.group_id).then((a) => a.isTeacher, () => false) : false);
  const staff = !manager && user.role !== 'student' && Boolean(await one('SELECT 1 FROM farm_members WHERE farm_id = $1 AND user_id = $2', [t.farm_id, user.id], db));
  if (!assigned && !manager && !staff) throw notFound('Завдання на огляд не знайдено');
  return { t, assigned, manager };
}

async function createTask(ctx: Ctx) {
  const user = me(ctx);
  if (user.role === 'student') throw forbidden('Огляди призначають викладач або агроном');
  const b = await ctx.body(taskSchema);
  return tx(async (db) => {
    const { group } = await getGroupAccess(db, user, b.group_id, user.role === 'agronomist' ? 'read' : 'teach');
    const field = await getFieldFor(db, user, b.field_id, 'read');
    if (field.farm_id !== group.farm_id) throw unprocessable('Поле має належати господарству групи');
    if (!field.boundary) throw unprocessable('У поля немає меж — точки огляду неможливо перевірити');
    const ids = new Set<string>();
    const points = b.points.map((p, i) => {
      const id = p.id ?? `P${i + 1}`;
      if (ids.has(id)) throw unprocessable(`Точка ${p.label}: ідентифікатор повторюється`);
      ids.add(id);
      if (!pointInPolygon([p.lon, p.lat], field.boundary as Polygon)) throw unprocessable(`Точка «${p.label}» поза межами поля`, [{ path: `points.${i}`, message: 'Поза полем' }]);
      return { id, label: p.label, lat: p.lat, lon: p.lon, note: p.note ?? null };
    });
    const members = await query<{ user_id: string }>('SELECT user_id FROM group_members WHERE group_id = $1 AND user_id = ANY($2)', [group.id, b.assignee_ids], db);
    if (members.length !== new Set(b.assignee_ids).size) throw unprocessable('Призначати можна лише студентів цієї групи');
    const t = await one(
      `INSERT INTO inspection_tasks (group_id, field_id, title, instructions, points, due_date, required, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [group.id, field.id, b.title, b.instructions ?? null, JSON.stringify(points), b.due_date ?? null, b.required ?? false, user.id],
      db
    );
    for (const m of members) await query('INSERT INTO inspection_assignees (task_id, user_id) VALUES ($1, $2)', [t.id, m.user_id], db);
    // студентові потрібен доступ до поля, щоб створювати спостереження
    for (const m of members) await query('INSERT INTO field_assignments (field_id, user_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [field.id, m.user_id, user.id], db);
    await notifyUsers(db, members.map((m) => m.user_id), {
      category: 'learning', type: 'inspection_assigned', title: `${b.required ? 'Обов’язковий огляд' : 'Огляд поля'}: ${b.title}`,
      body: `${field.name}: точок ${points.length}${b.due_date ? `, до ${b.due_date}` : ''}`, fieldId: field.id, link: `/learning/inspections/${t.id}`, dedupeKey: `inspection:${t.id}`
    });
    await audit(db, ctx, { action: 'inspection.create', objectType: 'inspection_task', objectId: t.id, after: { field_id: field.id, points: points.length, assignees: members.length } });
    return created(t);
  });
}

async function listTasks(ctx: Ctx) {
  const user = me(ctx);
  const groupId = ctx.query.get('group_id');
  const rows = await query(
    `SELECT t.id, t.title, t.due_date, t.required, t.status, t.group_id, t.created_at, jsonb_array_length(t.points) AS points, f.id AS field_id, f.name AS field_name,
            (SELECT count(*)::int FROM inspection_assignees a WHERE a.task_id = t.id) AS assignees,
            (SELECT count(*)::int FROM inspection_visits v WHERE v.task_id = t.id) AS visits,
            (SELECT count(*)::int FROM inspection_visits v WHERE v.task_id = t.id AND v.user_id = $1) AS my_visits,
            EXISTS (SELECT 1 FROM inspection_assignees a WHERE a.task_id = t.id AND a.user_id = $1) AS assigned_to_me
       FROM inspection_tasks t JOIN fields f ON f.id = t.field_id
      WHERE ($3::uuid IS NULL OR t.group_id = $3)
        AND (EXISTS (SELECT 1 FROM inspection_assignees a WHERE a.task_id = t.id AND a.user_id = $1) OR t.created_by = $1 OR $2 = 'admin'
             OR EXISTS (SELECT 1 FROM groups g WHERE g.id = t.group_id AND g.teacher_id = $1)
             OR ($2 <> 'student' AND f.farm_id IN (SELECT farm_id FROM farm_members WHERE user_id = $1)))
      ORDER BY t.status = 'open' DESC, t.due_date NULLS LAST, t.created_at DESC`,
    [user.id, user.role, groupId && isUuid(groupId) ? groupId : null]
  );
  return { items: rows };
}

async function taskDetail(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const { t, assigned, manager } = await getTask(db, user, id);
  const visits = await query(
    `SELECT v.*, u.display_name, o.status AS observation_status, o.category AS observation_category, o.description AS observation_text
       FROM inspection_visits v JOIN users u ON u.id = v.user_id LEFT JOIN observations o ON o.id = v.observation_id
      WHERE v.task_id = $1 AND ($2 OR v.user_id = $3) ORDER BY v.visited_at`,
    [id, !assigned || manager, user.id]
  );
  const assignees = manager || user.role !== 'student' ? await query('SELECT u.id, u.display_name FROM inspection_assignees a JOIN users u ON u.id = a.user_id WHERE a.task_id = $1 ORDER BY u.display_name', [id]) : [];
  const { boundary, ...task } = t;
  return {
    task: { ...task, boundary },
    can_manage: manager,
    assigned,
    visits,
    progress: assignees.map((a) => ({ ...a, done: visits.filter((v) => v.user_id === a.id).length, total: (t.points as unknown[]).length }))
  };
}

const visitSchema = v.object({
  id: v.optional(v.uuid()),
  client_event_id: v.optional(v.uuid()),
  point_id: v.string({ min: 1, max: 20 }),
  status: v.enum(['visited', 'skipped'] as const),
  observation_id: v.optional(v.nullable(v.uuid())),
  skip_reason: v.optional(v.nullable(v.string({ min: 3, max: 500 }))),
  lat: v.optional(v.nullable(v.number({ min: -90, max: 90 }))),
  lon: v.optional(v.nullable(v.number({ min: -180, max: 180 }))),
  accuracy_m: v.optional(v.nullable(v.number({ min: 0, max: 100000 }))),
  note: v.optional(v.nullable(v.string({ max: 2000 }))),
  visited_at: v.datetime()
});

export async function recordVisit(db: Queryable, user: AuthUser, taskId: string, b: Infer<typeof visitSchema>, ctx: Ctx | null) {
  if (b.client_event_id) {
    const ex = await one('SELECT * FROM inspection_visits WHERE client_event_id = $1', [b.client_event_id], db);
    if (ex) {
      if (ex.user_id !== user.id) throw conflict('Ідентифікатор події вже використано');
      return { visit: ex, duplicate: true };
    }
  }
  const { t, assigned } = await getTask(db, user, taskId);
  if (!assigned) throw forbidden('Огляд проходить призначений студент');
  if (t.status !== 'open') throw conflict('Огляд закрито');
  const point = (t.points as Array<{ id: string; lat: number; lon: number; label: string }>).find((p) => p.id === b.point_id);
  if (!point) throw unprocessable('Такої точки в маршруті немає');
  if (new Date(b.visited_at).getTime() > Date.now() + 10 * 60_000) throw unprocessable('Час відвідування в майбутньому');
  if (b.status === 'skipped' && !b.skip_reason) throw unprocessable('Поясніть, чому точку пропущено (напр., вода, посів недоступний)', [{ path: 'skip_reason', message: 'Обов’язково' }]);
  if (b.status === 'visited' && b.observation_id) {
    const o = await one('SELECT created_by, field_id FROM observations WHERE id = $1', [b.observation_id], db);
    if (!o || o.created_by !== user.id || o.field_id !== t.field_id) throw unprocessable('Спостереження має бути вашим і на цьому полі');
  }
  const dist = b.lat !== null && b.lat !== undefined && b.lon !== null && b.lon !== undefined ? Math.round(distanceM({ lat: b.lat, lon: b.lon }, point)) : null;
  const row = await one(
    `INSERT INTO inspection_visits (id, task_id, point_id, user_id, status, observation_id, skip_reason, lat, lon, accuracy_m, distance_m, note, visited_at, client_event_id)
     VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (task_id, point_id, user_id) DO UPDATE SET status = EXCLUDED.status, observation_id = EXCLUDED.observation_id, skip_reason = EXCLUDED.skip_reason,
       lat = EXCLUDED.lat, lon = EXCLUDED.lon, accuracy_m = EXCLUDED.accuracy_m, distance_m = EXCLUDED.distance_m, note = EXCLUDED.note, visited_at = EXCLUDED.visited_at
     RETURNING *`,
    [b.id ?? null, taskId, b.point_id, user.id, b.status, b.status === 'visited' ? b.observation_id ?? null : null, b.status === 'skipped' ? b.skip_reason : null,
      b.lat ?? null, b.lon ?? null, b.accuracy_m ?? null, dist, b.note ?? null, b.visited_at, b.client_event_id ?? null],
    db
  );
  const total = (t.points as unknown[]).length;
  const done = await one<{ n: number }>('SELECT count(*)::int AS n FROM inspection_visits WHERE task_id = $1 AND user_id = $2', [taskId, user.id], db);
  if (done?.n === total) {
    await notifyUsers(db, [t.created_by], {
      category: 'learning', type: 'inspection_done', title: `Огляд пройдено: ${t.title}`, body: `${user.displayName} — ${t.field_name}`, fieldId: t.field_id,
      link: `/learning/inspections/${taskId}`, dedupeKey: `inspection_done:${taskId}:${user.id}`
    });
  }
  await audit(db, ctx, { action: 'inspection.visit', objectType: 'inspection_task', objectId: taskId, after: { point_id: b.point_id, status: b.status, distance_m: dist } }, { id: user.id, role: user.role });
  return { visit: row, duplicate: false, far: dist !== null && dist > POINT_RADIUS_M + (b.accuracy_m ?? 0), done: done?.n ?? 0, total };
}

async function postVisit(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(visitSchema);
  return tx(async (db) => {
    const r = await recordVisit(db, user, id, b, ctx);
    return r.duplicate ? r : created(r);
  });
}

async function patchTask(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ status: v.optional(v.enum(['open', 'closed'] as const)), due_date: v.optional(v.nullable(v.date())) }));
  return tx(async (db) => {
    const { t, manager } = await getTask(db, user, id);
    if (!manager) throw forbidden();
    const row = await one('UPDATE inspection_tasks SET status = $2, due_date = $3, updated_at = now() WHERE id = $1 RETURNING *', [id, b.status ?? t.status, 'due_date' in b ? b.due_date ?? null : t.due_date], db);
    await audit(db, ctx, { action: 'inspection.update', objectType: 'inspection_task', objectId: id, after: { status: row.status } });
    return { task: row };
  });
}

export function registerInspectionRoutes(r: Router): void {
  r.get('/api/v1/inspections', listTasks, { auth: true });
  r.post('/api/v1/inspections', createTask, { auth: true });
  r.get('/api/v1/inspections/:id', taskDetail, { auth: true });
  r.patch('/api/v1/inspections/:id', patchTask, { auth: true });
  r.post('/api/v1/inspections/:id/visits', postVisit, { auth: true });
  registerSyncHandler('inspection.visit', async (db, user, payload, ctx) => {
    const taskId = String(payload.task_id ?? '');
    if (!isUuid(taskId)) throw notFound('Завдання на огляд не знайдено');
    const { task_id: _t, ...rest } = payload;
    const parsed = visitSchema.parse(rest);
    if (!parsed.ok) throw unprocessable('Перевірте дані відвідування точки', parsed.issues);
    const r = await recordVisit(db, user, taskId, parsed.value, ctx);
    return { entityId: r.visit.id, duplicate: r.duplicate };
  });
}
