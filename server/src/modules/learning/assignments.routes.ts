// Практичні роботи (ТЗ §3 сценарій 2, §12.1): викладач задає культуру, вихідні дані й критерії;
// студент виконує в полі; система збирає докази з реальних записів (план, факт, спостереження,
// розрахунки, огляд) і порівнює план із фактом; викладач оцінює за критеріями.
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { Router, conflict, created, forbidden, idParam, me, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { assignmentKindTitle, validateCriteria, type Criterion } from '../../../../shared/src/learning.js';
import { findCalculator } from '../../../../shared/src/calculators.js';
import { audit } from '../audit/audit.js';
import { notifyUsers } from '../notifications/notify.js';
import { planVsFact } from '../reports/reports.routes.js';
import { getGroupAccess, groupStudentIds } from './access.js';

const KINDS = ['sowing_campaign', 'observations', 'calculation', 'inspection', 'free'] as const;
const criterionSchema = v.object({ id: v.string({ min: 1, max: 40 }), text: v.string({ min: 2, max: 500 }), points: v.number({ min: 0, max: 1000 }) });
const paramsSchema = v.object({
  crop_id: v.optional(v.nullable(v.string({ min: 2, max: 40 }))),
  season_year: v.optional(v.nullable(v.number({ int: true, min: 2000, max: 2100 }))),
  min_count: v.optional(v.nullable(v.number({ int: true, min: 1, max: 100 }))),
  category: v.optional(v.nullable(v.string({ max: 40 }))),
  calculator_id: v.optional(v.nullable(v.string({ max: 60 }))),
  target_density: v.optional(v.nullable(v.number({ min: 0, max: 5000 })))
});
const assignmentSchema = v.object({
  kind: v.enum(KINDS),
  title: v.string({ min: 3, max: 200 }),
  description: v.optional(v.nullable(v.string({ max: 10000 }))),
  params: v.optional(paramsSchema),
  criteria: v.optional(v.array(criterionSchema, { max: 20 })),
  max_score: v.optional(v.number({ int: true, min: 1, max: 1000 })),
  due_at: v.optional(v.nullable(v.datetime())),
  required: v.optional(v.boolean()),
  inspection_task_id: v.optional(v.nullable(v.uuid()))
});

async function getAssignment(db: Queryable, user: AuthUser, id: string, mode: 'read' | 'teach' = 'read') {
  const a = await one('SELECT * FROM assignments WHERE id = $1', [id], db);
  if (!a) throw notFound('Практичну роботу не знайдено');
  const acc = await getGroupAccess(db, user, a.group_id, mode);
  if (!acc.isTeacher && user.role === 'student' && a.status === 'draft') throw notFound('Практичну роботу не знайдено');
  return { a, ...acc };
}

/** Докази виконання з реальних записів студента — обчислюються наживо, при здачі фіксуються знімком. */
export async function computeEvidence(db: Queryable, a: any, userId: string) {
  const p = a.params ?? {};
  const since = a.starts_at;
  const until = a.due_at ?? null;
  switch (a.kind as (typeof KINDS)[number]) {
    case 'sowing_campaign': {
      const bound = await one<{ field_id: string; name: string }>('SELECT af.field_id, f.name FROM assignment_fields af JOIN fields f ON f.id = af.field_id WHERE af.assignment_id = $1 AND af.user_id = $2', [a.id, userId], db);
      const rows = await planVsFact(userId, 'student', { fieldId: bound?.field_id, seasonYear: p.season_year ?? undefined }, db);
      const groupFarm = await one<{ farm_id: string }>('SELECT farm_id FROM groups WHERE id = $1', [a.group_id], db);
      const candidates = rows.filter((r) => (!p.crop_id || r.crop_id === p.crop_id) && (!bound || r.field_id === bound.field_id));
      const row: any = candidates[0] ?? null;
      const cycle = row ? await one('SELECT cc.id, cc.crop_id, f.farm_id FROM crop_cycles cc JOIN fields f ON f.id = cc.field_id WHERE cc.id = $1', [row.cycle_id], db) : null;
      const okCrop = !p.crop_id || cycle?.crop_id === p.crop_id;
      const checklist = [
        { id: 'field', text: bound ? `Поле закріплено: ${bound.name}` : 'Поле: будь-яке ваше поле господарства групи', done: Boolean(row) },
        { id: 'crop', text: p.crop_id ? 'Культура відповідає завданню' : 'Культура визначена', done: Boolean(row) && okCrop },
        { id: 'plan', text: 'План посіву з параметрами', done: Boolean(row?.plan_date) },
        { id: 'fact', text: 'Факт посіву (польовий сеанс)', done: Boolean(row?.fact_date) },
        { id: 'emergence', text: 'Контроль сходів з методикою', done: row?.plants_m2 !== null && row?.plants_m2 !== undefined }
      ];
      return { kind: a.kind, field: bound ?? (row ? { field_id: row.field_id, name: row.field_name } : null), farm_ok: !cycle || cycle.farm_id === groupFarm?.farm_id, comparison: row, target_density: p.target_density ?? null, checklist, complete: checklist.every((c) => c.done || c.id === 'emergence') };
    }
    case 'observations': {
      const min = p.min_count ?? 3;
      const obs = await query(
        `SELECT o.id, o.category, o.status, o.observed_at, f.name AS field_name, f.id AS field_id FROM observations o JOIN fields f ON f.id = o.field_id JOIN groups g ON g.farm_id = f.farm_id
          WHERE o.created_by = $1 AND g.id = $2 AND o.created_at >= $3 AND ($4::timestamptz IS NULL OR o.created_at <= $4) AND ($5::text IS NULL OR o.category = $5)
          ORDER BY o.observed_at`,
        [userId, a.group_id, since, until, p.category ?? null],
        db
      );
      const confirmed = obs.filter((o) => o.status === 'confirmed').length;
      return { kind: a.kind, observations: obs, total: obs.length, confirmed, rejected: obs.filter((o) => o.status === 'rejected').length, min_count: min, checklist: [{ id: 'count', text: `Щонайменше ${min} спостережень`, done: obs.length >= min }, { id: 'confirmed', text: 'Хоча б одне підтверджене агрономом', done: confirmed > 0 }], complete: obs.length >= min };
    }
    case 'calculation': {
      const calcs = await query(
        `SELECT id, calculator AS calculator_id, method_version, outputs, created_at FROM calculations WHERE user_id = $1 AND ($2::text IS NULL OR calculator = $2) AND created_at >= $3 AND ($4::timestamptz IS NULL OR created_at <= $4) ORDER BY created_at DESC LIMIT 20`,
        [userId, p.calculator_id ?? null, since, until],
        db
      );
      return { kind: a.kind, calculations: calcs, calculator: p.calculator_id ? findCalculator(p.calculator_id)?.title ?? p.calculator_id : null, checklist: [{ id: 'calc', text: 'Збережений розрахунок', done: calcs.length > 0 }], complete: calcs.length > 0 };
    }
    case 'inspection': {
      if (!a.inspection_task_id) return { kind: a.kind, checklist: [], complete: false };
      const t = await one<{ points: Array<{ id: string; label: string }> }>('SELECT points FROM inspection_tasks WHERE id = $1', [a.inspection_task_id], db);
      const visits = await query('SELECT point_id, status, observation_id, distance_m, visited_at FROM inspection_visits WHERE task_id = $1 AND user_id = $2', [a.inspection_task_id, userId], db);
      const total = t?.points.length ?? 0;
      const visited = visits.filter((x) => x.status === 'visited').length;
      return { kind: a.kind, inspection_task_id: a.inspection_task_id, total_points: total, visited, skipped: visits.filter((x) => x.status === 'skipped').length, visits, checklist: [{ id: 'points', text: `Пройдено точок: ${visited} з ${total}`, done: total > 0 && visits.length === total }], complete: total > 0 && visits.length === total };
    }
    default:
      return { kind: a.kind, checklist: [], complete: true };
  }
}

async function listForGroup(ctx: Ctx) {
  const user = me(ctx);
  const gid = idParam(ctx);
  const db = getPool();
  const { isTeacher } = await getGroupAccess(db, user, gid);
  const staffView = isTeacher || user.role !== 'student';
  const rows = await query(
    `SELECT a.*, (SELECT count(*)::int FROM group_members gm WHERE gm.group_id = a.group_id) AS students,
            (SELECT count(*)::int FROM submissions s WHERE s.assignment_id = a.id AND s.status IN ('submitted', 'graded', 'returned')) AS submitted,
            (SELECT count(*)::int FROM submissions s WHERE s.assignment_id = a.id AND s.status = 'graded') AS graded,
            (SELECT avg(score)::float8 FROM submissions s WHERE s.assignment_id = a.id AND s.status = 'graded') AS avg_score,
            (SELECT row_to_json(x) FROM (SELECT status, score, submitted_at, graded_at FROM submissions s WHERE s.assignment_id = a.id AND s.user_id = $2) x) AS mine
       FROM assignments a WHERE a.group_id = $1 AND ($3 OR a.status <> 'draft') ORDER BY a.due_at NULLS LAST, a.created_at DESC`,
    [gid, user.id, staffView]
  );
  return { items: rows.map((r) => ({ ...r, kind_title: assignmentKindTitle(r.kind), ...(staffView ? {} : { students: undefined, submitted: undefined, graded: undefined, avg_score: undefined }) })), can_edit: isTeacher };
}

async function createAssignment(ctx: Ctx) {
  const user = me(ctx);
  const gid = idParam(ctx);
  const b = await ctx.body(assignmentSchema);
  return tx(async (db) => {
    const { group } = await getGroupAccess(db, user, gid, 'teach');
    const maxScore = b.max_score ?? 100;
    const crit = (b.criteria ?? []) as Criterion[];
    const err = validateCriteria(crit, maxScore);
    if (err) throw unprocessable(err, [{ path: 'criteria', message: err }]);
    if (b.kind === 'calculation' && b.params?.calculator_id && !findCalculator(b.params.calculator_id)) throw unprocessable('Невідомий калькулятор');
    if (b.kind === 'inspection') {
      if (!b.inspection_task_id) throw unprocessable('Оберіть завдання на огляд поля', [{ path: 'inspection_task_id', message: 'Обов’язково' }]);
      const t = await one('SELECT group_id FROM inspection_tasks WHERE id = $1', [b.inspection_task_id], db);
      if (!t || t.group_id !== gid) throw unprocessable('Огляд має належати цій групі');
    }
    if (b.params?.crop_id && !(await one('SELECT 1 FROM crops WHERE id = $1', [b.params.crop_id], db))) throw unprocessable('Невідома культура');
    if (b.due_at && new Date(b.due_at).getTime() < Date.now()) throw unprocessable('Строк здачі вже минув', [{ path: 'due_at', message: 'У минулому' }]);
    const a = await one(
      `INSERT INTO assignments (group_id, kind, title, description, params, criteria, max_score, due_at, required, inspection_task_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [group.id, b.kind, b.title, b.description ?? null, JSON.stringify(b.params ?? {}), JSON.stringify(crit), maxScore, b.due_at ?? null, b.required ?? false, b.inspection_task_id ?? null, user.id],
      db
    );
    await audit(db, ctx, { action: 'assignment.create', objectType: 'assignment', objectId: a.id, after: { title: a.title, kind: a.kind, group_id: group.id } });
    return created(a);
  });
}

const patchSchema = v.object({
  version: v.number({ int: true, min: 1 }),
  title: v.optional(v.string({ min: 3, max: 200 })),
  description: v.optional(v.nullable(v.string({ max: 10000 }))),
  due_at: v.optional(v.nullable(v.datetime())),
  required: v.optional(v.boolean()),
  status: v.optional(v.enum(['draft', 'published', 'closed'] as const)),
  criteria: v.optional(v.array(criterionSchema, { max: 20 })),
  max_score: v.optional(v.number({ int: true, min: 1, max: 1000 }))
});

async function patchAssignment(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(patchSchema);
  return tx(async (db) => {
    const { a, group } = await getAssignment(db, user, id, 'teach');
    if (a.version !== b.version) throw conflict('Роботу змінено іншим користувачем. Оновіть сторінку.', { server: a });
    if (b.status === 'draft' && a.status !== 'draft') throw conflict('Опубліковану роботу не можна повернути в чернетку');
    const maxScore = b.max_score ?? a.max_score;
    const crit = (b.criteria ?? a.criteria) as Criterion[];
    if (b.criteria || b.max_score) {
      const graded = await one<{ n: number }>(`SELECT count(*)::int AS n FROM submissions WHERE assignment_id = $1 AND status = 'graded'`, [id], db);
      if (graded?.n) throw conflict('Критерії не змінюються після початку оцінювання');
      const err = validateCriteria(crit, maxScore);
      if (err) throw unprocessable(err);
    }
    const row = await one(
      `UPDATE assignments SET title = $2, description = $3, due_at = $4, required = $5, status = $6, criteria = $7, max_score = $8, updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
      [id, b.title ?? a.title, 'description' in b ? b.description ?? null : a.description, 'due_at' in b ? b.due_at ?? null : a.due_at, b.required ?? a.required, b.status ?? a.status, JSON.stringify(crit), maxScore],
      db
    );
    if (b.status === 'published' && a.status === 'draft') {
      await notifyUsers(db, await groupStudentIds(db, group.id), {
        category: 'learning', type: 'assignment_published', title: `${row.required ? 'Обов’язкова практична' : 'Практична робота'}: ${row.title}`,
        body: row.due_at ? `Строк здачі: ${new Date(row.due_at).toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' })}` : null, link: `/learning/assignments/${id}`, dedupeKey: `assignment:${id}`
      });
    }
    await audit(db, ctx, { action: 'assignment.update', objectType: 'assignment', objectId: id, before: { status: a.status }, after: { status: row.status, version: row.version } });
    return { assignment: row };
  });
}

async function bindField(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ user_id: v.uuid(), field_id: v.nullable(v.uuid()) }));
  return tx(async (db) => {
    const { a, group } = await getAssignment(db, user, id, 'teach');
    if (!(await one('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [group.id, b.user_id], db))) throw unprocessable('Студент не з цієї групи');
    if (!b.field_id) {
      await query('DELETE FROM assignment_fields WHERE assignment_id = $1 AND user_id = $2', [id, b.user_id], db);
      return { field: null };
    }
    const f = await one<{ farm_id: string; name: string }>('SELECT farm_id, name FROM fields WHERE id = $1 AND archived_at IS NULL', [b.field_id], db);
    if (!f || f.farm_id !== group.farm_id) throw unprocessable('Поле має належати господарству групи');
    await query(
      `INSERT INTO assignment_fields (assignment_id, user_id, field_id) VALUES ($1, $2, $3) ON CONFLICT (assignment_id, user_id) DO UPDATE SET field_id = EXCLUDED.field_id`,
      [id, b.user_id, b.field_id],
      db
    );
    // щоб студент міг записувати план і факт на цьому полі
    await query('INSERT INTO field_assignments (field_id, user_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [b.field_id, b.user_id, user.id], db);
    await audit(db, ctx, { action: 'assignment.bind_field', objectType: 'assignment', objectId: a.id, after: { user_id: b.user_id, field_id: b.field_id } });
    return { field: { id: b.field_id, name: f.name } };
  });
}

async function assignmentDetail(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const { a, isTeacher, group } = await getAssignment(db, user, id);
  const base = { assignment: { ...a, kind_title: assignmentKindTitle(a.kind) }, group: { id: group.id, name: group.name }, can_edit: isTeacher };
  if (user.role === 'student') {
    const s = await one('SELECT * FROM submissions WHERE assignment_id = $1 AND user_id = $2', [id, user.id]);
    const live = s && (s.status === 'submitted' || s.status === 'graded') ? s.evidence : await computeEvidence(db, a, user.id);
    const field = await one('SELECT af.field_id, f.name FROM assignment_fields af JOIN fields f ON f.id = af.field_id WHERE af.assignment_id = $1 AND af.user_id = $2', [id, user.id]);
    return { ...base, submission: s, evidence: live, field };
  }
  const students = await query(
    `SELECT u.id, u.display_name, s.id AS submission_id, s.status, s.score, s.submitted_at, s.graded_at, s.version, af.field_id, f.name AS field_name
       FROM group_members gm JOIN users u ON u.id = gm.user_id
       LEFT JOIN submissions s ON s.assignment_id = $1 AND s.user_id = u.id
       LEFT JOIN assignment_fields af ON af.assignment_id = $1 AND af.user_id = u.id LEFT JOIN fields f ON f.id = af.field_id
      WHERE gm.group_id = $2 ORDER BY u.display_name`,
    [id, group.id]
  );
  return { ...base, students: students.map((s) => ({ ...s, status: s.status ?? 'not_started' })) };
}

/** Робота конкретного студента — для перевірки викладачем (з живими доказами, якщо ще не здано). */
async function studentWork(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const uid = idParam(ctx, 'userId');
  const db = getPool();
  const { a, isTeacher, group } = await getAssignment(db, user, id);
  if (user.role === 'student' && user.id !== uid) throw notFound();
  if (!(await one('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [group.id, uid]))) throw notFound();
  const s = await one('SELECT s.*, g.display_name AS graded_by_name FROM submissions s LEFT JOIN users g ON g.id = s.graded_by WHERE s.assignment_id = $1 AND s.user_id = $2', [id, uid]);
  const student = await one('SELECT id, display_name FROM users WHERE id = $1', [uid]);
  return { assignment: a, student, submission: s, evidence: s?.status === 'submitted' || s?.status === 'graded' ? s.evidence : await computeEvidence(db, a, uid), live_evidence: await computeEvidence(db, a, uid), can_grade: isTeacher };
}

async function submit(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ answer: v.optional(v.nullable(v.string({ max: 20000 }))) }));
  return tx(async (db) => {
    const { a, isMember, group } = await getAssignment(db, user, id);
    if (!isMember) throw forbidden('Здає студент групи');
    if (a.status !== 'published') throw conflict(a.status === 'closed' ? 'Прийом робіт закрито' : 'Робота ще не опублікована');
    if (a.kind === 'free' && !(b.answer && b.answer.trim().length >= 20)) throw unprocessable('Напишіть відповідь (щонайменше 20 символів)', [{ path: 'answer', message: 'Замало' }]);
    const evidence = await computeEvidence(db, a, user.id);
    const prev = await one('SELECT * FROM submissions WHERE assignment_id = $1 AND user_id = $2 FOR UPDATE', [id, user.id], db);
    if (prev?.status === 'graded') throw conflict('Роботу вже оцінено');
    if (prev?.status === 'submitted') throw conflict('Роботу вже здано — чекайте на перевірку');
    const late = a.due_at && Date.now() > new Date(a.due_at).getTime();
    const hist = [...(prev?.history ?? []), { at: new Date().toISOString(), action: 'submitted', late: Boolean(late) }];
    const s = await one(
      `INSERT INTO submissions (assignment_id, user_id, status, answer, evidence, submitted_at, history) VALUES ($1, $2, 'submitted', $3, $4, now(), $5)
       ON CONFLICT (assignment_id, user_id) DO UPDATE SET status = 'submitted', answer = EXCLUDED.answer, evidence = EXCLUDED.evidence, submitted_at = now(), history = EXCLUDED.history, updated_at = now(), version = submissions.version + 1
       RETURNING *`,
      [id, user.id, b.answer ?? null, JSON.stringify({ ...evidence, snapshot_at: new Date().toISOString() }), JSON.stringify(hist)],
      db
    );
    const teacher = await one<{ teacher_id: string }>('SELECT teacher_id FROM groups WHERE id = $1', [group.id], db);
    await notifyUsers(db, [teacher!.teacher_id], {
      category: 'learning', type: 'submission', title: `Здано: ${a.title}`, body: `${user.displayName}${late ? ' (після строку)' : ''}`, link: `/learning/assignments/${id}/students/${user.id}`, dedupeKey: `submission:${s.id}:${s.version}`
    });
    await audit(db, ctx, { action: 'assignment.submit', objectType: 'assignment', objectId: id, after: { late: Boolean(late), complete: evidence.complete } });
    return { submission: s, warnings: evidence.complete ? [] : ['Не всі пункти чек-листа виконано — викладач це побачить.'] };
  });
}

const gradeSchema = v.object({
  version: v.number({ int: true, min: 1 }),
  action: v.enum(['grade', 'return'] as const),
  criteria_scores: v.optional(v.record(4000)),
  score: v.optional(v.nullable(v.number({ min: 0, max: 1000 }))),
  feedback: v.optional(v.nullable(v.string({ max: 5000 })))
});

async function grade(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(gradeSchema);
  return tx(async (db) => {
    const s = await one('SELECT * FROM submissions WHERE id = $1 FOR UPDATE', [id], db);
    if (!s) throw notFound('Роботу не знайдено');
    const { a } = await getAssignment(db, user, s.assignment_id, 'teach');
    if (s.version !== b.version) throw conflict('Роботу змінено (студент здав повторно). Оновіть сторінку.');
    if (s.status !== 'submitted' && !(s.status === 'graded' && b.action === 'grade')) throw conflict('Оцінюється здана робота');
    let score: number | null = null;
    const crit = (a.criteria ?? []) as Criterion[];
    const cs: Record<string, number> = {};
    if (b.action === 'grade') {
      if (crit.length) {
        for (const c of crit) {
          const val = Number((b.criteria_scores ?? {})[c.id]);
          if (!Number.isFinite(val) || val < 0 || val > c.points) throw unprocessable(`Критерій «${c.text}»: від 0 до ${c.points} балів`, [{ path: `criteria_scores.${c.id}`, message: `0–${c.points}` }]);
          cs[c.id] = val;
        }
        score = Object.values(cs).reduce((x, y) => x + y, 0);
      } else {
        if (b.score === null || b.score === undefined || b.score > a.max_score) throw unprocessable(`Оцінка від 0 до ${a.max_score}`, [{ path: 'score', message: 'Оцінка' }]);
        score = b.score;
      }
    } else if (!b.feedback || b.feedback.trim().length < 5) throw unprocessable('Поясніть, що доопрацювати', [{ path: 'feedback', message: 'Коментар обов’язковий' }]);
    const hist = [...(s.history ?? []), { at: new Date().toISOString(), action: b.action === 'grade' ? 'graded' : 'returned', by: user.id, score }];
    const row = await one(
      `UPDATE submissions SET status = $2, score = $3, criteria_scores = $4, feedback = $5, graded_by = $6, graded_at = CASE WHEN $2 = 'graded' THEN now() ELSE graded_at END,
              history = $7, updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
      [id, b.action === 'grade' ? 'graded' : 'returned', score, JSON.stringify(cs), b.feedback ?? null, user.id, JSON.stringify(hist)],
      db
    );
    await notifyUsers(db, [s.user_id], {
      category: 'learning', type: b.action === 'grade' ? 'submission_graded' : 'submission_returned',
      title: b.action === 'grade' ? `Оцінено: ${a.title} — ${score} з ${a.max_score}` : `Повернуто на доопрацювання: ${a.title}`,
      body: b.feedback ?? null, link: `/learning/assignments/${a.id}`, dedupeKey: `grade:${id}:${row.version}`
    });
    await audit(db, ctx, { action: `assignment.${b.action}`, objectType: 'submission', objectId: id, after: { score, criteria_scores: cs } });
    return { submission: row };
  });
}

export function registerAssignmentRoutes(r: Router): void {
  r.get('/api/v1/groups/:id/assignments', listForGroup, { auth: true });
  r.post('/api/v1/groups/:id/assignments', createAssignment, { auth: true });
  r.get('/api/v1/assignments/:id', assignmentDetail, { auth: true });
  r.patch('/api/v1/assignments/:id', patchAssignment, { auth: true });
  r.post('/api/v1/assignments/:id/fields', bindField, { auth: true });
  r.post('/api/v1/assignments/:id/submit', submit, { auth: true });
  r.get('/api/v1/assignments/:id/students/:userId', studentWork, { auth: true });
  r.post('/api/v1/submissions/:id/grade', grade, { auth: true });
}
