// «Сьогодні» на головній: найближчі справи під роль — без пошуку по меню.
//  - студент: відкриті завдання й огляди з усіх груп, свої поля з кнопкою «Спостереження»;
//  - викладач: групи з кодом для студентів, роботи на перевірку, хто потребує уваги.
import { useApi } from '../lib/api.js';
import { currentProfile } from '../lib/session.js';
import { fmtDate, fmtRelative } from '../lib/format.js';
import { Badge, Card, LinkButton, Spinner } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { todayIso } from '../../../shared/src/dates.js';

export interface MyLearning {
  records: { observations: number; facts: number };
  assignments: Array<{ id: string; title: string; kind_title: string; due_at: string | null; status: string; overdue: boolean; group_name: string }>;
  inspections: Array<{ id: string; title: string; due_date: string | null; status: string; field_name: string; points: number; done: number }>;
  courses: Array<{ id: string; title: string; lessons: number; lessons_done: number }>;
  groups: number;
}

export function TodayCard({ fields }: { fields: any[] | null }) {
  const p = currentProfile()!;
  if (p.user.role === 'student') return p.groups.length ? <StudentToday fields={fields} /> : null;
  const teaching = p.groups.filter((g) => g.is_teacher);
  return teaching.length ? <TeacherToday groups={teaching} /> : null;
}

interface Task {
  key: string;
  title: string;
  kind: string;
  href: string;
  due: string | null;
  overdue: boolean;
  note?: string;
}

function StudentToday({ fields }: { fields: any[] | null }) {
  const { data, loading } = useApi<MyLearning>('/api/v1/me/learning');
  const today = todayIso();
  const tasks: Task[] = [
    ...(data?.assignments ?? [])
      .filter((a) => !['submitted', 'graded'].includes(a.status))
      .map((a) => ({ key: `a${a.id}`, title: a.title, kind: a.kind_title, href: `/learning/assignments/${a.id}`, due: a.due_at, overdue: a.overdue, note: a.status === 'returned' ? 'повернуто на доопрацювання' : undefined })),
    ...(data?.inspections ?? [])
      .filter((t) => t.status === 'open' && t.done < t.points)
      .map((t) => ({ key: `i${t.id}`, title: t.title, kind: `Огляд поля · ${t.field_name}`, href: `/learning/inspections/${t.id}`, due: t.due_date, overdue: Boolean(t.due_date && t.due_date < today), note: `точок ${t.done} з ${t.points}` }))
  ].sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999'));
  const mine = fields ?? [];
  return (
    <Card title="Сьогодні" id="today">
      <h3 class="subhead">Мої завдання</h3>
      {loading && !data ? <Spinner /> : tasks.length ? (
        <ul class="list">
          {tasks.slice(0, 5).map((t) => (
            <li>
              <a class="row-link" href={t.href}>
                <Icon name={t.key.startsWith('i') ? 'map' : 'book'} />
                <span class="grow">
                  <span class="title">{t.title}</span>
                  <br />
                  <span class="small muted">{t.kind}{t.due ? ` · до ${fmtDate(t.due)}` : ''}{t.note ? ` · ${t.note}` : ''}</span>
                </span>
                {t.overdue ? <Badge tone="warn">прострочено</Badge> : t.due ? <Badge tone="info">{fmtRelative(t.due)}</Badge> : null}
              </a>
            </li>
          ))}
        </ul>
      ) : <p class="muted">Відкритих завдань немає. <a href="/learning">Навчання →</a></p>}
      {tasks.length > 5 && <p class="small"><a href="/learning">Усі завдання ({tasks.length}) →</a></p>}

      <h3 class="subhead">Мої поля</h3>
      {fields === null ? <Spinner /> : mine.length ? (
        <ul class="list">
          {mine.slice(0, 6).map((f) => (
            <li class="row-actions">
              <a class="row-link grow" href={`/fields/${f.id}`}>
                <Icon name="leaf" />
                <span class="grow">
                  <span class="title">{f.name}</span>
                  <br />
                  <span class="small muted">{f.current_cycle ? f.current_cycle.crop_name : 'культуру не вказано'}</span>
                </span>
              </a>
              {f.permissions?.can_record && (
                <LinkButton small href={`/observations/new?field_id=${f.id}`} icon="plus" aria-label={`Нове спостереження на полі ${f.name}`}>Спостереження</LinkButton>
              )}
            </li>
          ))}
        </ul>
      ) : <p class="muted">Полів поки немає: викладач призначить вам поле, і воно з’явиться тут.</p>}
    </Card>
  );
}

function TeacherToday({ groups }: { groups: Array<{ id: string; name: string; join_code?: string }> }) {
  return (
    <Card title="Сьогодні" id="today" actions={<a href="/groups" class="small">Усі групи</a>}>
      <ul class="list">
        {groups.slice(0, 4).map((g) => <GroupRow group={g} />)}
      </ul>
    </Card>
  );
}

function GroupRow({ group }: { group: { id: string; name: string; join_code?: string } }) {
  const { data, loading } = useApi<{ kpi: { students: number; to_review: number; observations_pending: number; overdue: number }; attention: unknown[] }>(`/api/v1/groups/${group.id}/dashboard`);
  const k = data?.kpi;
  const parts = k
    ? [
        `студентів ${k.students}`,
        ...(k.to_review ? [`робіт на перевірку: ${k.to_review}`] : []),
        ...(k.observations_pending ? [`спостережень на перевірку: ${k.observations_pending}`] : []),
        ...(data!.attention.length ? [`потребують уваги: ${data!.attention.length}`] : [])
      ]
    : [];
  return (
    <li>
      <a class="row-link" href={`/groups/${group.id}`}>
        <Icon name="users" />
        <span class="grow">
          <span class="title">{group.name}</span>
          {group.join_code && <> <Badge tone="info">код {group.join_code}</Badge></>}
          <br />
          <span class="small muted">{loading && !k ? 'завантаження…' : k && k.students === 0 ? 'студентів ще немає — роздайте код групи' : parts.join(' · ')}</span>
        </span>
        {k && (k.to_review > 0 || k.observations_pending > 0) && <Badge tone="warn">перевірити</Badge>}
      </a>
    </li>
  );
}
