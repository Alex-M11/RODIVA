// Нагадування про строки практичних робіт і оглядів (категорія «Навчання» — студент може вимкнути;
// викладач не може примусово ввімкнути, лише позначає завдання обов’язковим, ТЗ §31.3).
import { query, type Queryable } from '../../db/pool.js';
import { dateInTz, addDays } from '../../../../shared/src/dates.js';
import { notifyUsers } from '../notifications/notify.js';

export async function learningJob(db: Queryable, now = new Date()): Promise<Record<string, number>> {
  const stats = { assignments: 0, inspections: 0 };
  const due = await query<{ id: string; title: string; due_at: string; user_id: string; required: boolean }>(
    `SELECT a.id, a.title, a.due_at, a.required, gm.user_id FROM assignments a JOIN group_members gm ON gm.group_id = a.group_id
       LEFT JOIN submissions s ON s.assignment_id = a.id AND s.user_id = gm.user_id
      WHERE a.status = 'published' AND a.due_at BETWEEN $1 AND $1::timestamptz + interval '24 hours'
        AND (s.id IS NULL OR s.status IN ('in_progress', 'returned'))`,
    [now],
    db
  );
  for (const d of due) {
    stats.assignments += await notifyUsers(db, [d.user_id], {
      category: 'learning', type: 'assignment_due', title: `Строк здачі завтра: ${d.title}`,
      body: `До ${new Date(d.due_at).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', dateStyle: 'short', timeStyle: 'short' })}${d.required ? ' · обов’язкова робота' : ''}`,
      link: `/learning/assignments/${d.id}`, dedupeKey: `assignment_due:${d.id}`
    });
  }
  const tomorrow = addDays(dateInTz(now, 'Europe/Kyiv'), 1);
  const insp = await query<{ id: string; title: string; user_id: string; field_name: string; field_id: string; left_points: number }>(
    `SELECT t.id, t.title, a.user_id, f.name AS field_name, f.id AS field_id,
            jsonb_array_length(t.points) - (SELECT count(*) FROM inspection_visits v WHERE v.task_id = t.id AND v.user_id = a.user_id)::int AS left_points
       FROM inspection_tasks t JOIN inspection_assignees a ON a.task_id = t.id JOIN fields f ON f.id = t.field_id
      WHERE t.status = 'open' AND t.due_date = $1`,
    [tomorrow],
    db
  );
  for (const i of insp.filter((x) => x.left_points > 0)) {
    stats.inspections += await notifyUsers(db, [i.user_id], {
      category: 'learning', type: 'inspection_due', title: `Огляд до завтра: ${i.title}`, body: `${i.field_name}: залишилось точок ${i.left_points}`,
      fieldId: i.field_id, link: `/learning/inspections/${i.id}`, dedupeKey: `inspection_due:${i.id}`
    });
  }
  return stats;
}
