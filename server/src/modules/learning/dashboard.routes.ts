// Панель викладача (ТЗ §2 «Викладач: матеріали, завдання, перевірка, аналітика групи, польові практики»;
// KPI §24 «Освіта: відсоток виконаних практичних робіт») і навчальна сторінка студента.
import { getPool, one, query } from '../../db/pool.js';
import { Router, idParam, me, type Ctx } from '../../http/core.js';
import { assignmentKindTitle } from '../../../../shared/src/learning.js';
import { getGroupAccess, studentGroupIds } from './access.js';

async function groupDashboard(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const { group, isTeacher } = await getGroupAccess(db, user, id);
  const students = await query<{ id: string; display_name: string }>('SELECT u.id, u.display_name FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = $1 ORDER BY u.display_name', [id]);
  const n = students.length;
  const allAssignments = await query(
    `SELECT a.id, a.title, a.kind, a.status, a.due_at, a.required, a.max_score, a.updated_at,
            count(s.*) FILTER (WHERE s.status IN ('submitted', 'graded', 'returned'))::int AS submitted,
            count(s.*) FILTER (WHERE s.status = 'graded')::int AS graded,
            count(s.*) FILTER (WHERE s.status = 'submitted')::int AS to_review,
            count(s.*) FILTER (WHERE s.status = 'returned')::int AS returned,
            avg(s.score) FILTER (WHERE s.status = 'graded')::float8 AS avg_score
       FROM assignments a LEFT JOIN submissions s ON s.assignment_id = a.id WHERE a.group_id = $1
      GROUP BY a.id ORDER BY a.due_at NULLS LAST`,
    [id]
  );
  // Чернетки бачить лише викладач і вони не входять у KPI
  const assignments = allAssignments.filter((a) => a.status !== 'draft');
  const drafts = isTeacher ? allAssignments.filter((a) => a.status === 'draft').map((a) => ({ id: a.id, title: a.title, kind_title: assignmentKindTitle(a.kind), updated_at: a.updated_at })) : [];
  const now = Date.now();
  const totalSlots = assignments.length * n;
  const doneSlots = assignments.reduce((s, a) => s + a.submitted, 0);
  const courses = await query(
    `SELECT c.id, c.title, (SELECT count(*)::int FROM course_lessons l WHERE l.course_id = c.id) AS lessons,
            (SELECT count(*)::int FROM lesson_progress p JOIN course_lessons l ON l.id = p.lesson_id JOIN group_members gm ON gm.user_id = p.user_id AND gm.group_id = $1
              WHERE l.course_id = c.id AND p.completed_at IS NOT NULL) AS completions
       FROM course_groups cg JOIN courses c ON c.id = cg.course_id WHERE cg.group_id = $1 ORDER BY c.title`,
    [id]
  );
  const inspections = await query(
    `SELECT t.id, t.title, t.due_date, t.status, f.name AS field_name, jsonb_array_length(t.points) AS points,
            (SELECT count(*)::int FROM inspection_assignees a WHERE a.task_id = t.id) AS assignees,
            (SELECT count(*)::int FROM inspection_visits v WHERE v.task_id = t.id) AS visits
       FROM inspection_tasks t JOIN fields f ON f.id = t.field_id WHERE t.group_id = $1 ORDER BY t.status = 'open' DESC, t.due_date NULLS LAST`,
    [id]
  );
  const pendingObs = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM observations o JOIN group_members gm ON gm.user_id = o.created_by AND gm.group_id = $1 WHERE o.status = 'needs_review'`,
    [id]
  );
  const activity = await query<{ user_id: string; last: string | null; week: boolean }>(
    `SELECT gm.user_id,
            GREATEST((SELECT max(created_at) FROM observations WHERE created_by = gm.user_id), (SELECT max(created_at) FROM operations WHERE created_by = gm.user_id AND kind = 'fact')) AS last,
            EXISTS (SELECT 1 FROM observations o WHERE o.created_by = gm.user_id AND o.created_at > now() - interval '7 days')
              OR EXISTS (SELECT 1 FROM operations o WHERE o.created_by = gm.user_id AND o.kind = 'fact' AND o.created_at > now() - interval '7 days') AS week
       FROM group_members gm WHERE gm.group_id = $1`,
    [id]
  );
  const overdue = await query<{ user_id: string; title: string; assignment_id: string }>(
    `SELECT gm.user_id, a.title, a.id AS assignment_id FROM assignments a JOIN group_members gm ON gm.group_id = a.group_id
      LEFT JOIN submissions s ON s.assignment_id = a.id AND s.user_id = gm.user_id
      WHERE a.group_id = $1 AND a.status = 'published' AND a.due_at < now() AND (s.id IS NULL OR s.status IN ('in_progress', 'returned'))`,
    [id]
  );
  const attention = students
    .map((s) => {
      const act = activity.find((x) => x.user_id === s.id);
      const od = overdue.filter((o) => o.user_id === s.id);
      const reasons = [...(act?.week ? [] : ['немає польових записів (спостережень, фактів) за тиждень']), ...od.map((o) => `прострочено: ${o.title}`)];
      return { id: s.id, display_name: s.display_name, last_activity: act?.last ?? null, reasons };
    })
    .filter((s) => s.reasons.length);
  return {
    group: { id: group.id, name: group.name },
    can_edit: isTeacher,
    kpi: {
      students: n,
      active_week: activity.filter((a) => a.week).length,
      assignments_completion_pct: totalSlots ? Math.round((doneSlots / totalSlots) * 100) : null,
      to_review: assignments.reduce((s, a) => s + a.to_review, 0),
      observations_pending: pendingObs[0]?.n ?? 0,
      overdue: overdue.length
    },
    assignments: assignments.map((a) => ({ ...a, kind_title: assignmentKindTitle(a.kind), overdue: a.due_at ? new Date(a.due_at).getTime() < now : false, completion_pct: n ? Math.round((a.submitted / n) * 100) : 0 })),
    drafts,
    courses: courses.map((c) => ({ ...c, completion_pct: c.lessons && n ? Math.round((c.completions / (c.lessons * n)) * 100) : 0 })),
    inspections: inspections.map((t) => ({ ...t, completion_pct: t.points && t.assignees ? Math.round((t.visits / (t.points * t.assignees)) * 100) : 0 })),
    attention
  };
}

/** «Моє навчання»: завдання з усіх груп, огляди, курси з прогресом. */
async function myLearning(ctx: Ctx) {
  const user = me(ctx);
  const db = getPool();
  const groups = await studentGroupIds(db, user.id);
  const assignments = groups.length
    ? await query(
        `SELECT a.id, a.title, a.kind, a.due_at, a.required, a.max_score, g.name AS group_name, s.status AS submission_status, s.score
           FROM assignments a JOIN groups g ON g.id = a.group_id LEFT JOIN submissions s ON s.assignment_id = a.id AND s.user_id = $1
          WHERE a.group_id = ANY($2) AND a.status = 'published' ORDER BY a.due_at NULLS LAST`,
        [user.id, groups]
      )
    : [];
  const inspections = await query(
    `SELECT t.id, t.title, t.due_date, t.required, t.status, f.id AS field_id, f.name AS field_name, jsonb_array_length(t.points) AS points,
            (SELECT count(*)::int FROM inspection_visits v WHERE v.task_id = t.id AND v.user_id = $1) AS done
       FROM inspection_tasks t JOIN inspection_assignees a ON a.task_id = t.id AND a.user_id = $1 JOIN fields f ON f.id = t.field_id
      ORDER BY t.status = 'open' DESC, t.due_date NULLS LAST`,
    [user.id]
  );
  const courses = groups.length
    ? await query(
        `SELECT DISTINCT ON (c.id) c.id, c.title, c.summary, (SELECT count(*)::int FROM course_lessons l WHERE l.course_id = c.id) AS lessons,
                (SELECT count(*)::int FROM lesson_progress p JOIN course_lessons l ON l.id = p.lesson_id WHERE l.course_id = c.id AND p.user_id = $1 AND p.completed_at IS NOT NULL) AS lessons_done
           FROM courses c JOIN course_groups cg ON cg.course_id = c.id WHERE cg.group_id = ANY($2) AND c.status = 'published' ORDER BY c.id`,
        [user.id, groups]
      )
    : [];
  const now = Date.now();
  // власні польові записи — для підказок «Перші кроки» на головній
  const records = await one<{ observations: number; facts: number }>(
    `SELECT (SELECT count(*)::int FROM observations WHERE created_by = $1) AS observations,
            (SELECT count(*)::int FROM operations WHERE created_by = $1 AND kind = 'fact') AS facts`,
    [user.id]
  );
  return {
    records: records ?? { observations: 0, facts: 0 },
    assignments: assignments.map((a) => ({ ...a, kind_title: assignmentKindTitle(a.kind), status: a.submission_status ?? 'not_started', overdue: a.due_at && new Date(a.due_at).getTime() < now && !['submitted', 'graded'].includes(a.submission_status) })),
    inspections,
    courses,
    groups: groups.length
  };
}

export function registerDashboardRoutes(r: Router): void {
  r.get('/api/v1/groups/:id/dashboard', groupDashboard, { auth: ['teacher', 'agronomist', 'manager', 'admin'] });
  r.get('/api/v1/me/learning', myLearning, { auth: true });
}
