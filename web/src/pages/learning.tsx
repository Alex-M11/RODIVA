// Навчальний центр (ТЗ §5.13, §12.1): «Моє навчання» студента, курси з кроками, практичні роботи
// з доказами з польових записів, огляд поля за маршрутом, панель викладача групи.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { errorMessage, fieldErrors, patch, post, put, useApi } from '../lib/api.js';
import { navigate, useLocation } from '../lib/router.js';
import { currentProfile, hasRole } from '../lib/session.js';
import { enqueue, flush, listOutbox, onApplied } from '../lib/sync.js';
import { getPosition } from '../lib/media.js';
import { fmtDate, fmtDateTime, fmtNum, fmtRelative, localDateTimeInput, fromLocalInput } from '../lib/format.js';
import { Alert, askConfirm, Badge, Button, Card, Checkbox, Empty, ErrorBox, KV, LinkButton, PageHead, Select, Sheet, Spinner, StaleNote, TabPanel, Tabs, TextArea, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { RoutePointsMap, type RoutePoint } from '../components/map.js';
import { ASSIGNMENT_KINDS, POINT_RADIUS_M, STEP_KINDS, SUBMISSION_STATUS_TEXT, assignmentKindTitle, stepKindTitle, type AssignmentKind, type StepKind, type SubmissionStatus } from '../../../shared/src/learning.js';
import { CALCULATORS } from '../../../shared/src/calculators.js';
import { OBS_CATEGORIES } from '../../../shared/src/observations.js';
import { uuid } from '../../../shared/src/ids.js';
import { QrSheet } from '../components/qr.js';

const STATUS_TONE: Record<SubmissionStatus, 'ok' | 'warn' | 'danger' | 'info' | 'default'> = { not_started: 'default', in_progress: 'info', submitted: 'info', returned: 'warn', graded: 'ok' };

/** Текст уроку: абзаци й списки без HTML (вміст від редактора не виконується як розмітка). */
export function Prose({ text }: { text: string }) {
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  return (
    <div class="prose">
      {blocks.map((b) => {
        const lines = b.split('\n');
        if (lines.every((l) => /^\s*[•\-–]\s+/.test(l))) return <ul>{lines.map((l) => <li>{l.replace(/^\s*[•\-–]\s+/, '')}</li>)}</ul>;
        return <p>{lines.map((l, i) => <>{i > 0 && <br />}{l}</>)}</p>;
      })}
    </div>
  );
}

function Progress({ value, label }: { value: number; label: string }) {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <span style="display:block">
      <span class="progress" style="display:block" role="progressbar" aria-valuenow={v} aria-valuemin={0} aria-valuemax={100} aria-label={label}><span style={`width:${v}%`} /></span>
      <span class="small muted">{label}: {v} %</span>
    </span>
  );
}

const dueText = (due: string | null, overdue?: boolean) => (due ? <span class={overdue ? 'danger-text' : ''}>до {fmtDateTime(due)}{overdue ? ' — прострочено' : ''}</span> : <span class="muted">без строку</span>);

// ── «Навчання» ───────────────────────────────────────────────────────────────
export function LearningPage() {
  const p = currentProfile()!;
  if (p.user.role === 'student') return <MyLearning />;
  return <StaffLearning />;
}

function MyLearning() {
  const { data, loading, error, reload, stale, at } = useApi<{ assignments: any[]; inspections: any[]; courses: any[]; groups: number }>('/api/v1/me/learning');
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  return (
    <div>
      <PageHead title="Навчання" />
      <StaleNote stale={stale} at={at} />
      {!data.groups && <Alert tone="info">Ви ще не в групі. Приєднайтеся за кодом від викладача на сторінці <a href="/groups">«Групи»</a>.</Alert>}
      <Card title="Практичні роботи" id="my-assignments">
        {!data.assignments.length ? <p class="muted">Завдань поки немає.</p> : (
          <ul class="list">
            {data.assignments.map((a) => (
              <li>
                <a class="row-link" href={`/learning/assignments/${a.id}`}>
                  <Icon name="book" />
                  <span class="grow"><span class="title">{a.title}</span>{a.required && <> <Badge tone="warn">обов’язкова</Badge></>}<br /><span class="small muted">{a.kind_title} · {a.group_name} · {dueText(a.due_at, a.overdue)}</span></span>
                  <Badge tone={STATUS_TONE[a.status as SubmissionStatus]}>{SUBMISSION_STATUS_TEXT[a.status as SubmissionStatus]}{a.status === 'graded' ? `: ${fmtNum(a.score)} з ${a.max_score}` : ''}</Badge>
                </a>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Огляди полів" id="my-inspections">
        {!data.inspections.length ? <p class="muted">Призначених оглядів немає.</p> : (
          <ul class="list">
            {data.inspections.map((t) => (
              <li>
                <a class="row-link" href={`/learning/inspections/${t.id}`}>
                  <Icon name="map" />
                  <span class="grow"><span class="title">{t.title}</span>{t.required && <> <Badge tone="warn">обов’язковий</Badge></>}<br /><span class="small muted">{t.field_name}{t.due_date ? ` · до ${fmtDate(t.due_date)}` : ''}</span></span>
                  <Badge tone={t.done === t.points ? 'ok' : 'info'}>{t.done} з {t.points} точок</Badge>
                </a>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Курси" id="my-courses">
        {!data.courses.length ? <p class="muted">Курсів поки не призначено.</p> : (
          <ul class="list">
            {data.courses.map((c) => (
              <li>
                <a class="row-link" href={`/learning/courses/${c.id}`}>
                  <Icon name="book" />
                  <span class="grow"><span class="title">{c.title}</span><br /><span class="small muted">{c.summary}</span><span class="progress-line"><Progress value={c.lessons ? (c.lessons_done / c.lessons) * 100 : 0} label="Уроків пройдено" /></span></span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function StaffLearning() {
  const loc = useLocation();
  const tab = ['courses', 'inspections'].includes(loc.query.get('tab') ?? '') ? loc.query.get('tab')! : 'groups';
  const groups = useApi<{ items: any[] }>('/api/v1/groups');
  const courses = useApi<{ items: any[]; can_create: boolean }>('/api/v1/courses');
  const insp = useApi<{ items: any[] }>('/api/v1/inspections');
  const [creating, setCreating] = useState(false);
  return (
    <div>
      <PageHead title="Навчання" actions={tab === 'courses' && courses.data?.can_create && <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>Новий курс</Button>}>
        <p class="muted">Курси, практичні роботи й огляди полів для груп. Аналітика групи — на сторінці групи.</p>
      </PageHead>
      <Tabs label="Розділи" active={tab} onChange={(t) => navigate(`/learning${t === 'groups' ? '' : `?tab=${t}`}`, { replace: true })} tabs={[{ id: 'groups', label: 'Групи' }, { id: 'courses', label: 'Курси' }, { id: 'inspections', label: 'Огляди полів' }]} />
      <TabPanel id={tab}>
        {tab === 'groups' && (groups.loading ? <Spinner /> : !groups.data?.items.length ? <Empty icon="users">Груп немає. <a href="/groups">Створити групу</a></Empty> : (
          <ul class="list">{groups.data.items.map((g) => <li><a class="row-link" href={`/groups/${g.id}`}><Icon name="users" /><span class="grow"><span class="title">{g.name}</span><br /><span class="small muted">учасників: {g.members} · {g.farm_name}</span></span><Icon name="chevron" /></a></li>)}</ul>
        ))}
        {tab === 'courses' && (courses.loading ? <Spinner /> : !courses.data?.items.length ? <Empty icon="book">Курсів ще немає.</Empty> : (
          <ul class="list">
            {courses.data.items.map((c) => (
              <li><a class="row-link" href={`/learning/courses/${c.id}`}><Icon name="book" /><span class="grow"><span class="title">{c.title}</span> <Badge tone={c.status === 'published' ? 'ok' : 'default'}>{c.status === 'published' ? `опубліковано, версія ${c.version}` : c.status === 'draft' ? 'чернетка' : 'архів'}</Badge><br /><span class="small muted">уроків: {c.lessons} · автор: {c.author_name}{c.groups?.length ? ` · групи: ${c.groups.map((g: any) => g.name).join(', ')}` : ''}</span></span></a></li>
            ))}
          </ul>
        ))}
        {tab === 'inspections' && <InspectionsList items={insp.data?.items ?? []} loading={insp.loading} />}
      </TabPanel>
      {creating && <NewCourse onClose={() => setCreating(false)} />}
    </div>
  );
}

function InspectionsList({ items, loading }: { items: any[]; loading: boolean }) {
  if (loading && !items.length) return <Spinner />;
  if (!items.length) return <Empty icon="map">Оглядів немає. Створіть огляд зі сторінки групи.</Empty>;
  return (
    <ul class="list">
      {items.map((t) => (
        <li><a class="row-link" href={`/learning/inspections/${t.id}`}><Icon name="map" /><span class="grow"><span class="title">{t.title}</span> {t.status === 'closed' && <Badge>закрито</Badge>}<br /><span class="small muted">{t.field_name} · точок {t.points} · студентів {t.assignees}{t.due_date ? ` · до ${fmtDate(t.due_date)}` : ''}</span></span><Badge tone="info">{t.assignees && t.points ? Math.round((t.visits / (t.points * t.assignees)) * 100) : 0} %</Badge></a></li>
      ))}
    </ul>
  );
}

function NewCourse({ onClose }: { onClose: () => void }) {
  const p = currentProfile()!;
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [farm, setFarm] = useState(p.farms.find((f) => f.type !== 'virtual')?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Sheet title="Новий курс" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label="Назва курсу" value={title} onInput={setTitle} required />
      <TextArea label="Короткий опис" value={summary} onInput={setSummary} />
      <Select label="Господарство (для задач з реальними даними)" value={farm} onChange={setFarm} placeholder="Без прив’язки" options={p.farms.map((f) => ({ value: f.id, label: f.name }))} />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={title.trim().length < 3} onClick={async () => {
          setBusy(true);
          try {
            const c = await post<{ id: string }>('/api/v1/courses', { title, summary: summary || null, farm_id: farm || null });
            navigate(`/learning/courses/${c.id}`);
          } catch (e) {
            setErr(errorMessage(e));
            setBusy(false);
          }
        }}>Створити</Button>
      </div>
    </Sheet>
  );
}

// ── Курс ────────────────────────────────────────────────────────────────────
export function CoursePage({ id }: { id: string }) {
  const { data, loading, error, reload } = useApi<any>(`/api/v1/courses/${id}`);
  const groups = useApi<{ items: any[] }>(hasRole('teacher', 'admin') ? '/api/v1/groups' : null);
  const [editing, setEditing] = useState<any | null>(null);
  const [group, setGroup] = useState('');
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const c = data.course;
  const edit = data.mode === 'edit';
  const setStatus = async (status: string) => {
    try {
      await patch(`/api/v1/courses/${id}`, { status });
      toast(status === 'published' ? 'Курс опубліковано' : 'Курс архівовано');
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  return (
    <div>
      <PageHead title={c.title} back={{ href: '/learning?tab=courses', label: 'Навчання' }} actions={edit && (
        <div class="row">
          {c.status === 'draft' && <Button variant="primary" onClick={() => setStatus('published')}>Опублікувати</Button>}
          {c.status === 'published' && <Button variant="ghost" onClick={() => void askConfirm('Архівувати курс? Студенти більше не бачитимуть його.', { ok: 'Архівувати' }).then((ok) => { if (ok) void setStatus('retired'); })}>Архівувати</Button>}
          <Button icon="plus" onClick={() => setEditing({ title: '', steps: [] })}>Урок</Button>
        </div>
      )}>
        {c.summary && <p class="muted">{c.summary}</p>}
        <p class="small muted">Версія {c.version}{c.source_note ? ` · ${c.source_note}` : ''}</p>
      </PageHead>
      {edit && c.status === 'published' && (
        <Card title="Групи" id="course-groups">
          <p>{data.groups.length ? data.groups.map((g: any) => g.name).join(', ') : 'Курс ще не призначено жодній групі.'}</p>
          {groups.data && (
            <div class="search-row">
              <Select label="Призначити групі" value={group} onChange={setGroup} placeholder="Оберіть групу" options={groups.data.items.filter((g) => !data.groups.some((x: any) => x.id === g.id)).map((g) => ({ value: g.id, label: g.name }))} />
              <Button disabled={!group} onClick={async () => { try { await post(`/api/v1/courses/${id}/groups`, { group_id: group }); toast('Курс призначено — студенти отримають сповіщення'); setGroup(''); reload(); } catch (e) { toast(errorMessage(e), 'error'); } }}>Призначити</Button>
            </div>
          )}
        </Card>
      )}
      <Card title="Уроки" id="lessons">
        {!data.lessons.length ? <Empty icon="book">Уроків ще немає.</Empty> : (
          <ol class="list">
            {data.lessons.map((l: any) => (
              <li class="row between" style="padding:10px 0;border-bottom:1px solid var(--border)">
                <a class="grow" href={`/learning/lessons/${l.id}`}>
                  <strong>{l.position}. {l.title}</strong>
                  <div class="small muted">{l.step_kinds.map((k: string) => stepKindTitle(k)).join(' → ')}</div>
                </a>
                <span class="row" style="gap:6px">
                  {l.completed_at ? <Badge tone="ok">пройдено</Badge> : l.done_steps ? <Badge tone="info">{l.done_steps} з {l.steps_count}</Badge> : null}
                  {l.quiz && <Badge>тест {l.quiz.score}/{l.quiz.max}</Badge>}
                  {edit && <Button small onClick={() => setEditing(l)}>Змінити</Button>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </Card>
      {editing && <LessonEditor courseId={id} lesson={editing} published={c.status === 'published'} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
    </div>
  );
}

interface EditStep {
  id: string;
  kind: StepKind;
  title: string;
  body: string;
  link: string;
  questions: Array<{ id: string; type: 'single' | 'multi' | 'numeric'; text: string; options: string; correct: string; tolerance: string; unit: string; explanation: string }>;
  task: { calculator: string; inputs: string; bind: string; lot_code: string; output: string; tolerance_pct: string };
}

function toEdit(s: any): EditStep {
  return {
    id: s.id, kind: s.kind, title: s.title, body: s.body ?? '', link: s.link ?? '',
    questions: (s.questions ?? []).map((q: any) => ({
      id: q.id, type: q.type, text: q.text, options: (q.options ?? []).join('\n'), unit: q.unit ?? '', explanation: q.explanation ?? '', tolerance: q.tolerance !== undefined ? String(q.tolerance) : '',
      correct: q.type === 'multi' ? (q.correct ?? []).map((x: number) => x + 1).join(', ') : q.type === 'single' ? String((q.correct ?? 0) + 1) : String(q.correct ?? '')
    })),
    task: s.task ? {
      calculator: s.task.calculator, output: s.task.output, lot_code: s.task.lot_code ?? '', tolerance_pct: String(s.task.tolerance_pct),
      inputs: Object.entries(s.task.inputs ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'), bind: Object.entries(s.task.bind ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')
    } : { calculator: 'seeding_rate', inputs: '', bind: '', lot_code: '', output: 'rateKgHa', tolerance_pct: '2' }
  };
}

function fromEdit(s: EditStep): Record<string, unknown> {
  const kv = (text: string, num: boolean) => Object.fromEntries(text.split('\n').map((l) => l.split('=').map((x) => x.trim())).filter((p) => p[0] && p[1]).map(([k, v]) => [k, num ? Number(v.replace(',', '.')) : v]));
  const out: Record<string, unknown> = { id: s.id, kind: s.kind, title: s.title, body: s.body, link: s.link || null };
  if (s.kind === 'quiz') {
    out.questions = s.questions.map((q) => ({
      id: q.id, type: q.type, text: q.text, options: q.type === 'numeric' ? undefined : q.options.split('\n').map((o) => o.trim()).filter(Boolean),
      correct: q.type === 'numeric' ? Number(q.correct.replace(',', '.')) : q.type === 'multi' ? q.correct.split(/[,\s]+/).filter(Boolean).map((x) => Number(x) - 1) : Number(q.correct) - 1,
      tolerance: q.type === 'numeric' && q.tolerance ? Number(q.tolerance.replace(',', '.')) : undefined, unit: q.unit || undefined, explanation: q.explanation || undefined
    }));
  }
  if (s.kind === 'task') {
    const bind = kv(s.task.bind, false);
    out.task = { calculator: s.task.calculator, inputs: kv(s.task.inputs, true), bind: Object.keys(bind).length ? bind : undefined, lot_code: s.task.lot_code || undefined, output: s.task.output, tolerance_pct: Number(s.task.tolerance_pct.replace(',', '.')) || 0 };
  }
  return out;
}

function LessonEditor({ courseId, lesson, published, onClose, onDone }: { courseId: string; lesson: any; published: boolean; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState<string>(lesson.title ?? '');
  const [steps, setSteps] = useState<EditStep[]>(() => (lesson.steps ?? []).map(toEdit));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const upd = (i: number, p: Partial<EditStep>) => setSteps(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  const add = (kind: StepKind) => setSteps([...steps, toEdit({ id: `${kind}-${steps.length + 1}`, kind, title: stepKindTitle(kind), body: '' })]);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body = { title, steps: steps.map(fromEdit) };
      if (lesson.id) await put(`/api/v1/lessons/${lesson.id}`, body);
      else await post(`/api/v1/courses/${courseId}/lessons`, body);
      toast(published ? 'Збережено — це нова версія курсу' : 'Урок збережено');
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={lesson.id ? 'Урок' : 'Новий урок'} onClose={onClose} wide>
      {err && <Alert tone="danger">{err}</Alert>}
      {published && <Alert tone="info">Курс опубліковано: зміна створить нову версію (прогрес студентів зберігається).</Alert>}
      <TextInput label="Назва уроку" value={title} onInput={setTitle} required />
      {steps.map((s, i) => (
        <Card title={`${i + 1}. ${stepKindTitle(s.kind)}`} id={`edit-${i}`} headingLevel={3} actions={<div class="row"><Button small variant="ghost" disabled={i === 0} onClick={() => { const n = [...steps]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; setSteps(n); }} aria-label="Вище">↑</Button><Button small variant="ghost" onClick={() => setSteps(steps.filter((_, j) => j !== i))}>Прибрати</Button></div>}>
          <TextInput label="Заголовок кроку" value={s.title} onInput={(v) => upd(i, { title: v })} />
          <TextArea label="Текст (абзаци через порожній рядок; список — рядки з «• »)" value={s.body} onInput={(v) => upd(i, { body: v })} rows={4} />
          {s.kind === 'practice' && <TextInput label="Посилання в застосунку" value={s.link} onInput={(v) => upd(i, { link: v })} hint="Напр.: /calculators, /fields" />}
          {s.kind === 'quiz' && (
            <div>
              {s.questions.map((q, k) => (
                <div style="border-top:1px solid var(--border);padding-top:8px">
                  <div class="inline-fields">
                    <TextInput label={`Питання ${k + 1}`} value={q.text} onInput={(v) => upd(i, { questions: s.questions.map((x, m) => (m === k ? { ...x, text: v } : x)) })} />
                    <Select label="Тип" value={q.type} onChange={(v) => upd(i, { questions: s.questions.map((x, m) => (m === k ? { ...x, type: v as 'single' } : x)) })} options={[{ value: 'single', label: 'Одна відповідь' }, { value: 'multi', label: 'Кілька відповідей' }, { value: 'numeric', label: 'Число' }]} />
                  </div>
                  {q.type !== 'numeric' && <TextArea label="Варіанти (кожен з нового рядка)" value={q.options} onInput={(v) => upd(i, { questions: s.questions.map((x, m) => (m === k ? { ...x, options: v } : x)) })} rows={3} />}
                  <div class="inline-fields">
                    <TextInput label={q.type === 'numeric' ? 'Правильна відповідь' : q.type === 'multi' ? 'Правильні номери (через кому)' : 'Номер правильного варіанта'} value={q.correct} onInput={(v) => upd(i, { questions: s.questions.map((x, m) => (m === k ? { ...x, correct: v } : x)) })} />
                    {q.type === 'numeric' && <TextInput label="Допуск ±" value={q.tolerance} onInput={(v) => upd(i, { questions: s.questions.map((x, m) => (m === k ? { ...x, tolerance: v } : x)) })} />}
                  </div>
                  <TextInput label="Пояснення після відповіді" value={q.explanation} onInput={(v) => upd(i, { questions: s.questions.map((x, m) => (m === k ? { ...x, explanation: v } : x)) })} />
                </div>
              ))}
              <Button small icon="plus" onClick={() => upd(i, { questions: [...s.questions, { id: `q${s.questions.length + 1}`, type: 'single', text: '', options: '', correct: '1', tolerance: '', unit: '', explanation: '' }] })}>Питання</Button>
            </div>
          )}
          {s.kind === 'task' && (
            <div>
              <div class="inline-fields">
                <Select label="Калькулятор" value={s.task.calculator} onChange={(v) => upd(i, { task: { ...s.task, calculator: v } })} options={CALCULATORS.map((c) => ({ value: c.id, label: c.title }))} />
                <TextInput label="Результат (ключ)" value={s.task.output} onInput={(v) => upd(i, { task: { ...s.task, output: v } })} hint="Напр.: rateKgHa" />
                <TextInput label="Допуск, %" value={s.task.tolerance_pct} onInput={(v) => upd(i, { task: { ...s.task, tolerance_pct: v } })} />
              </div>
              <TextArea label="Вхідні дані (ключ=значення, по рядку)" value={s.task.inputs} onInput={(v) => upd(i, { task: { ...s.task, inputs: v } })} rows={3} />
              <div class="inline-fields">
                <TextInput label="Код партії навчального господарства" value={s.task.lot_code} onInput={(v) => upd(i, { task: { ...s.task, lot_code: v } })} />
                <TextArea label="З партії (ключ=tsw_g / declared_germination_pct / purity_pct)" value={s.task.bind} onInput={(v) => upd(i, { task: { ...s.task, bind: v } })} rows={3} />
              </div>
            </div>
          )}
        </Card>
      ))}
      <div class="chip-row" role="group" aria-label="Додати крок">{STEP_KINDS.map((k) => <button type="button" class="chip" onClick={() => add(k.id)}>+ {k.title}</button>)}</div>
      <div class="row end" style="margin-top:12px">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={title.trim().length < 2 || !steps.length} onClick={save}>Зберегти урок</Button>
      </div>
    </Sheet>
  );
}

// ── Урок (проходження) ───────────────────────────────────────────────────────
export function LessonPage({ id }: { id: string }) {
  const { data, loading, error, reload } = useApi<any>(`/api/v1/lessons/${id}`);
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const idx = data.siblings.findIndex((s: any) => s.id === id);
  const prev = data.siblings[idx - 1];
  const next = data.siblings[idx + 1];
  const done = data.steps.filter((s: any) => s.done).length;
  return (
    <div class="narrow">
      <PageHead title={data.lesson.title} back={{ href: `/learning/courses/${data.course.id}`, label: data.course.title }}>
        <Progress value={(done / data.steps.length) * 100} label="Кроків виконано" />
      </PageHead>
      {data.progress?.completed_at && <Alert tone="ok">Урок пройдено {fmtDateTime(data.progress.completed_at)}.</Alert>}
      {data.steps.map((s: any, i: number) => <StepCard lessonId={id} step={s} n={i + 1} canDo={data.mode !== 'view'} onChange={reload} />)}
      <div class="row between">
        {prev ? <LinkButton href={`/learning/lessons/${prev.id}`}>← {prev.title}</LinkButton> : <span />}
        {next ? <LinkButton href={`/learning/lessons/${next.id}`} variant="primary">{next.title} →</LinkButton> : <LinkButton href={`/learning/courses/${data.course.id}`}>До курсу</LinkButton>}
      </div>
    </div>
  );
}

function StepCard({ lessonId, step, n, canDo, onChange }: { lessonId: string; step: any; n: number; canDo: boolean; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [answers, setAnswers] = useState<Record<string, any>>({});
  const [num, setNum] = useState('');
  const [text, setText] = useState('');
  const [result, setResult] = useState<any | null>(null);
  const send = async (body: unknown) => {
    setBusy(true);
    try {
      const r = await post(`/api/v1/lessons/${lessonId}/steps/${step.id}`, body);
      setResult(r);
      if (r.lesson_completed) toast('Урок пройдено!');
      onChange();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  // Вид кроку — окремою міткою; не повторюємо, якщо назва вже з нього починається («Приклад: …», «Перевірка»)
  const kind = stepKindTitle(step.kind);
  const showKind = !String(step.title).toLowerCase().startsWith(kind.toLowerCase());
  const title = <>{n}. {step.title} {step.done && <Badge tone="ok">виконано</Badge>}</>;
  return (
    <Card title={title} id={`step-${step.id}`} headingLevel={2}>
      {showKind && <span class="step-kind">{kind}</span>}
      {step.body && <Prose text={step.body} />}
      {step.kind === 'task' && step.task_data && (
        <div>
          <KV items={[
            ['Калькулятор', step.task_data.calculator ?? '—'],
            ...(step.task_data.lot ? [['Партія', `${step.task_data.lot.lot_code} — ${step.task_data.lot.name}`] as [string, string]] : []),
            ...Object.keys(step.task_data.input_labels ?? step.task_data.inputs).map((k) => [step.task_data.input_labels?.[k] ?? k, fmtNum(Number(step.task_data.inputs[k]))] as [string, string])
          ]} />
          {step.task_data.expected !== undefined && <p class="ok-text">Правильна відповідь: {fmtNum(step.task_data.expected)}</p>}
          {canDo && !step.done && (
            <div class="search-row">
              <TextInput label="Ваша відповідь" value={num} onInput={setNum} inputMode="decimal" />
              <Button variant="primary" busy={busy} disabled={!num.trim()} onClick={() => send({ answer: Number(num.replace(',', '.')) })}>Перевірити</Button>
            </div>
          )}
          {result && 'correct' in result && <p role="status" class={result.correct ? 'ok-text' : 'warn-text'}>{result.correct ? 'Правильно!' : result.hint}{result.expected !== undefined && !result.correct ? ` Очікувалось ≈ ${fmtNum(result.expected)}.` : ''}</p>}
          {step.result && !result && <p class="small muted">Спроб: {step.result.attempts}{step.result.correct ? ' · розв’язано' : ''}</p>}
          <p class="small"><a href="/calculators">Відкрити калькулятори</a> — там видно хід розрахунку й джерело методики.</p>
        </div>
      )}
      {step.kind === 'quiz' && (
        <div>
          {step.questions.map((q: any) => {
            const res = (result?.quiz ?? step.result)?.items?.find((x: any) => x.id === q.id);
            return (
              <fieldset class="field" style="border:1px solid var(--border);border-radius:var(--radius-sm);padding:10px 12px">
                <legend><strong>{q.text}</strong></legend>
                {q.type === 'numeric' ? (
                  <TextInput label={`Відповідь${q.unit ? `, ${q.unit}` : ''}`} value={answers[q.id] ?? ''} onInput={(v) => setAnswers({ ...answers, [q.id]: v })} inputMode="decimal" />
                ) : q.options.map((o: string, k: number) => (
                  <label class="check">
                    <input type={q.type === 'single' ? 'radio' : 'checkbox'} name={`${step.id}-${q.id}`} checked={q.type === 'single' ? answers[q.id] === k : (answers[q.id] ?? []).includes(k)}
                      onChange={(e) => setAnswers({ ...answers, [q.id]: q.type === 'single' ? k : (e.currentTarget as HTMLInputElement).checked ? [...(answers[q.id] ?? []), k] : (answers[q.id] ?? []).filter((x: number) => x !== k) })} />
                    <span>{o}</span>
                  </label>
                ))}
                {res && <p class={res.correct ? 'ok-text' : 'warn-text'}>{res.correct ? '✓ Правильно' : '✗ Неправильно'}{res.explanation || q.explanation ? ` — ${res.explanation ?? q.explanation}` : ''}</p>}
              </fieldset>
            );
          })}
          {(result?.quiz ?? step.result) && <p role="status"><strong>Результат: {(result?.quiz ?? step.result).score} з {(result?.quiz ?? step.result).max}</strong></p>}
          {canDo && <Button variant="primary" busy={busy} onClick={() => send({ answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, typeof v === 'string' ? Number(v.replace(',', '.')) : v])) })}>{step.done ? 'Пройти ще раз' : 'Перевірити відповіді'}</Button>}
        </div>
      )}
      {step.kind === 'reflection' && canDo && (
        step.done ? <p class="small muted">Відповідь збережено.</p> : (
          <div>
            <TextArea label="Ваші думки" value={text} onInput={setText} rows={4} hint="Щонайменше кілька речень — їх побачить викладач" />
            <Button variant="primary" busy={busy} disabled={text.trim().length < 20} onClick={() => send({ text })}>Зберегти</Button>
          </div>
        )
      )}
      {step.kind === 'practice' && step.link && <p><LinkButton href={step.link}>Перейти до практики</LinkButton></p>}
      {['theory', 'example', 'practice'].includes(step.kind) && canDo && !step.done && <Button busy={busy} icon="check" onClick={() => send({})}>{step.kind === 'practice' ? 'Виконано' : 'Зрозуміло'}</Button>}
    </Card>
  );
}

// ── Практична робота ─────────────────────────────────────────────────────────
function EvidenceView({ e }: { e: any }) {
  if (!e) return null;
  const c = e.comparison;
  return (
    <div>
      {e.checklist?.length > 0 && (
        <ul class="list" aria-label="Чек-лист виконання">
          {e.checklist.map((x: any) => <li style="padding:4px 0">{x.done ? <span class="ok-text">✓</span> : <span class="muted">○</span>} {x.text}</li>)}
        </ul>
      )}
      {e.kind === 'sowing_campaign' && c && (
        <div class="table-wrap" style="margin-top:8px">
          <table>
            <caption class="sr-only">План і факт посіву</caption>
            <thead><tr><th scope="col">Показник</th><th scope="col">План</th><th scope="col">Факт</th></tr></thead>
            <tbody>
              <tr><th scope="row">Поле</th><td colSpan={2}>{c.field_name} · {c.crop_name}{c.variety_name ? ` «${c.variety_name}»` : ''}</td></tr>
              <tr><th scope="row">Дата посіву</th><td>{fmtDate(c.plan_date)}</td><td>{fmtDate(c.fact_date)}{c.days_shift !== null ? ` (${c.days_shift > 0 ? '+' : ''}${c.days_shift} дн.)` : ''}</td></tr>
              <tr><th scope="row">Норма висіву</th><td>{c.plan_rate ?? '—'}</td><td>{c.fact_rate ?? '—'}{c.rate_diff_pct !== null ? ` (${c.rate_diff_pct > 0 ? '+' : ''}${fmtNum(c.rate_diff_pct)} %)` : ''}</td></tr>
              <tr><th scope="row">Глибина, см</th><td>{c.plan_depth_cm ?? '—'}</td><td>{c.fact_depth_cm ?? '—'}</td></tr>
              <tr><th scope="row">Густота, рослин/м²</th><td>{c.target_density ?? e.target_density ?? '—'}</td><td>{c.plants_m2 ?? '—'}{c.field_germination_pct ? ` (схожість ${fmtNum(c.field_germination_pct)} %)` : ''}</td></tr>
            </tbody>
          </table>
        </div>
      )}
      {e.kind === 'observations' && <p>Спостережень: {e.total} (підтверджено {e.confirmed}, відхилено {e.rejected}); потрібно щонайменше {e.min_count}.</p>}
      {e.kind === 'calculation' && <p>Збережених розрахунків: {e.calculations.length}{e.calculator ? ` («${e.calculator}»)` : ''}.</p>}
      {e.kind === 'inspection' && <p>Точок пройдено: {e.visited} з {e.total_points}{e.skipped ? `, пропущено з поясненням: ${e.skipped}` : ''}. <a href={`/learning/inspections/${e.inspection_task_id}`}>Відкрити огляд</a></p>}
      {e.snapshot_at && <p class="small muted">Знімок на момент здачі: {fmtDateTime(e.snapshot_at)}</p>}
    </div>
  );
}

export function AssignmentPage({ id }: { id: string }) {
  const { data, loading, error, reload } = useApi<any>(`/api/v1/assignments/${id}`);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState(false);
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const a = data.assignment;
  const student = currentProfile()!.user.role === 'student';
  return (
    <div class={student ? 'narrow' : ''}>
      <PageHead title={a.title} back={student ? { href: '/learning', label: 'Навчання' } : { href: `/groups/${data.group.id}`, label: data.group.name }} actions={!student && <Button icon="qr" onClick={() => setQr(true)}>QR</Button>}>
        {qr && <QrSheet title={a.title} subtitle={`Завдання · ${data.group.name}`} path={`/learning/assignments/${a.id}`} onClose={() => setQr(false)} />}
        <p class="muted">{a.kind_title} · {data.group.name} · {dueText(a.due_at, a.due_at && new Date(a.due_at) < new Date())}{a.required ? ' · обов’язкова' : ''}{a.status !== 'published' ? ` · ${a.status === 'draft' ? 'чернетка' : 'прийом закрито'}` : ''}</p>
      </PageHead>
      {a.description && <Card title="Завдання" id="desc"><Prose text={a.description} /></Card>}
      {a.criteria?.length > 0 && (
        <Card title={`Критерії оцінювання (макс. ${a.max_score})`} id="criteria">
          <ul>{a.criteria.map((c: any) => <li>{c.text} — {c.points} б.</li>)}</ul>
        </Card>
      )}
      {student ? (
        <>
          {data.field && <Alert tone="info">Закріплене поле: <a href={`/fields/${data.field.field_id}`}>{data.field.name}</a></Alert>}
          {data.submission && (
            <Card title="Стан" id="state">
              <p><Badge tone={STATUS_TONE[data.submission.status as SubmissionStatus]}>{SUBMISSION_STATUS_TEXT[data.submission.status as SubmissionStatus]}</Badge>{data.submission.status === 'graded' && <strong> {fmtNum(data.submission.score)} з {a.max_score}</strong>}</p>
              {data.submission.feedback && <Alert tone={data.submission.status === 'returned' ? 'warn' : 'ok'} title="Коментар викладача">{data.submission.feedback}</Alert>}
            </Card>
          )}
          <Card title="Виконання (з ваших записів)" id="evidence"><EvidenceView e={data.evidence} /></Card>
          {a.status === 'published' && (!data.submission || ['in_progress', 'returned'].includes(data.submission.status)) && (
            <Card title="Здати роботу" id="submit">
              <TextArea label={a.kind === 'free' ? 'Відповідь' : 'Висновки й пояснення відхилень'} value={answer} onInput={setAnswer} rows={5} required={a.kind === 'free'} />
              <Button variant="primary" busy={busy} onClick={async () => {
                setBusy(true);
                try {
                  const r = await post<{ warnings: string[] }>(`/api/v1/assignments/${id}/submit`, { answer: answer || null });
                  toast(r.warnings.length ? r.warnings[0] : 'Роботу здано на перевірку');
                  reload();
                } catch (e) {
                  toast(errorMessage(e), 'error');
                } finally {
                  setBusy(false);
                }
              }}>Здати на перевірку</Button>
            </Card>
          )}
        </>
      ) : <TeacherAssignment data={data} reload={reload} />}
    </div>
  );
}

function TeacherAssignment({ data, reload }: { data: any; reload: () => void }) {
  const a = data.assignment;
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const farmFields = fields.data?.items ?? [];
  const setStatus = async (status: string) => {
    try {
      await patch(`/api/v1/assignments/${a.id}`, { version: a.version, status });
      toast(status === 'published' ? 'Опубліковано — студенти отримають сповіщення' : 'Прийом робіт закрито');
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const bind = async (userId: string, fieldId: string) => {
    try {
      await post(`/api/v1/assignments/${a.id}/fields`, { user_id: userId, field_id: fieldId || null });
      toast('Поле закріплено');
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  return (
    <>
      {data.can_edit && (
        <div class="row">
          {a.status === 'draft' && <Button variant="primary" onClick={() => setStatus('published')}>Опублікувати</Button>}
          {a.status === 'published' && <Button variant="ghost" onClick={() => setStatus('closed')}>Закрити прийом</Button>}
        </div>
      )}
      <Card title="Студенти" id="students">
        <div class="table-wrap">
          <table>
            <caption class="sr-only">Виконання роботи студентами</caption>
            <thead><tr><th scope="col">Студент</th><th scope="col">Стан</th><th scope="col">Оцінка</th>{a.kind === 'sowing_campaign' && <th scope="col">Поле</th>}<th scope="col"><span class="sr-only">Дії</span></th></tr></thead>
            <tbody>
              {data.students.map((s: any) => (
                <tr>
                  <th scope="row">{s.display_name}</th>
                  <td><Badge tone={STATUS_TONE[s.status as SubmissionStatus]}>{SUBMISSION_STATUS_TEXT[s.status as SubmissionStatus]}</Badge>{s.submitted_at ? <div class="small muted">{fmtRelative(s.submitted_at)}</div> : null}</td>
                  <td>{s.score !== null && s.score !== undefined ? `${fmtNum(s.score)} / ${a.max_score}` : '—'}</td>
                  {a.kind === 'sowing_campaign' && <td>{data.can_edit ? <select aria-label={`Поле для ${s.display_name}`} value={s.field_id ?? ''} onChange={(e) => bind(s.id, (e.currentTarget as HTMLSelectElement).value)}><option value="">не закріплено</option>{farmFields.map((f) => <option value={f.id}>{f.name}</option>)}</select> : s.field_name ?? '—'}</td>}
                  <td><a href={`/learning/assignments/${a.id}/students/${s.id}`}>{s.status === 'submitted' ? 'Перевірити' : 'Переглянути'}</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}

export function StudentWorkPage({ id, userId }: { id: string; userId: string }) {
  const { data, loading, error, reload } = useApi<any>(`/api/v1/assignments/${id}/students/${userId}`);
  const [scores, setScores] = useState<Record<string, string>>({});
  const [score, setScore] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const a = data.assignment;
  const s = data.submission;
  const crit = a.criteria ?? [];
  // Повторне оцінювання: незмінені поля беруть попередні бали, а не 0
  const raw = (c: any): string => scores[c.id] ?? (s?.criteria_scores?.[c.id] !== undefined ? String(s.criteria_scores[c.id]) : '');
  const total = crit.reduce((acc: number, c: any) => acc + (Number(raw(c).replace(',', '.')) || 0), 0);
  const act = async (action: 'grade' | 'return') => {
    setBusy(true);
    setErr(null);
    try {
      await post(`/api/v1/submissions/${s.id}/grade`, {
        version: s.version, action, feedback: feedback || null,
        ...(crit.length ? { criteria_scores: Object.fromEntries(crit.map((c: any) => [c.id, Number(raw(c).replace(',', '.'))])) } : { score: score ? Number(score.replace(',', '.')) : null })
      });
      toast(action === 'grade' ? 'Оцінено — студент отримає сповіщення' : 'Повернуто на доопрацювання');
      reload();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <PageHead title={`${data.student.display_name}: ${a.title}`} back={{ href: `/learning/assignments/${a.id}`, label: a.title }}>
        {s ? <p><Badge tone={STATUS_TONE[s.status as SubmissionStatus]}>{SUBMISSION_STATUS_TEXT[s.status as SubmissionStatus]}</Badge>{s.submitted_at ? ` · здано ${fmtDateTime(s.submitted_at)}` : ''}{s.status === 'graded' ? ` · ${fmtNum(s.score)} з ${a.max_score}` : ''}</p> : <p class="muted">Ще не здано</p>}
      </PageHead>
      <div class={data.evidence?.kind === 'sowing_campaign' ? '' : 'grid-2'}>
        <Card title={s?.status === 'submitted' || s?.status === 'graded' ? 'Виконання на момент здачі' : 'Виконання зараз'} id="ev"><EvidenceView e={data.evidence} /></Card>
        <Card title="Відповідь студента" id="answer">{s?.answer ? <Prose text={s.answer} /> : <p class="muted">Без текстової відповіді.</p>}</Card>
      </div>
      {s && data.can_grade && (s.status === 'submitted' || s.status === 'graded') && (
        <Card title="Оцінювання" id="grade">
          {err && <Alert tone="danger">{err}</Alert>}
          {crit.length ? crit.map((c: any) => <TextInput label={`${c.text} (0–${c.points})`} value={raw(c)} onInput={(v) => setScores({ ...scores, [c.id]: v })} inputMode="decimal" />)
            : <TextInput label={`Оцінка (0–${a.max_score})`} value={score} onInput={setScore} inputMode="decimal" />}
          {crit.length > 0 && <p>Разом: <strong>{fmtNum(total)} з {a.max_score}</strong></p>}
          <TextArea label="Коментар студенту" value={feedback} onInput={setFeedback} />
          <div class="row end">
            <Button busy={busy} onClick={() => act('return')}>Повернути на доопрацювання</Button>
            <Button variant="primary" busy={busy} onClick={() => act('grade')}>Оцінити</Button>
          </div>
        </Card>
      )}
      {s?.history?.length > 0 && <p class="small muted">Історія: {s.history.map((h: any) => `${fmtDateTime(h.at)} — ${h.action === 'submitted' ? 'здано' : h.action === 'graded' ? `оцінено (${h.score})` : 'повернуто'}`).join('; ')}</p>}
    </div>
  );
}

// ── Огляд поля за маршрутом ──────────────────────────────────────────────────
export function InspectionPage({ id }: { id: string }) {
  const { data, loading, error, reload, stale, at } = useApi<any>(`/api/v1/inspections/${id}`);
  const [me, setMe] = useState<{ lat: number; lon: number; accuracy: number } | null>(null);
  const [skip, setSkip] = useState<any | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [qr, setQr] = useState(false);
  // Відмітки, збережені офлайн, з’являються на сторінці, щойно черга їх надіслала
  useEffect(() => onApplied((item) => { if (item.entity === 'inspection.visit') reload(); }), [reload]);
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const t = data.task;
  const myVisits = new Map<string, any>(data.visits.filter((v: any) => v.user_id === currentProfile()!.user.id).map((v: any) => [v.point_id, v]));
  const points: RoutePoint[] = t.points.map((p: any) => ({ ...p, state: data.assigned ? myVisits.get(p.id)?.status ?? 'pending' : 'pending' }));
  const locate = async () => {
    try {
      setMe(await getPosition());
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const visitHere = async (p: any) => {
    setBusy(p.id);
    try {
      const fix = me ?? (await getPosition().catch(() => null));
      const item = await enqueue('inspection.visit', { task_id: id, id: uuid(), point_id: p.id, status: 'visited', lat: fix?.lat ?? null, lon: fix?.lon ?? null, accuracy_m: fix?.accuracy ?? null, visited_at: new Date().toISOString() }, `Огляд: ${t.title}, точка ${p.label}`);
      await flush();
      const left = (await listOutbox()).find((i) => i.client_event_id === item.client_event_id);
      toast(left ? 'Немає мережі — відмітку збережено на пристрої' : 'Точку відмічено');
      reload();
    } finally {
      setBusy(null);
    }
  };
  return (
    <div>
      <PageHead title={t.title} back={{ href: '/learning', label: 'Навчання' }} actions={<Button icon="qr" onClick={() => setQr(true)}>QR</Button>}>
        {qr && <QrSheet title={t.title} subtitle={`Польовий огляд · ${t.field_name}`} path={`/learning/inspections/${t.id}`} onClose={() => setQr(false)} />}
        <p class="muted">{t.field_name}{t.due_date ? ` · до ${fmtDate(t.due_date)}` : ''}{t.required ? ' · обов’язковий' : ''}{t.status === 'closed' ? ' · закрито' : ''}</p>
      </PageHead>
      <StaleNote stale={stale} at={at} />
      {data.blocked && <Alert tone="danger" title="Огляд заблоковано">{data.blocked}</Alert>}
      {t.instructions && <Card title="Що робити" id="instr"><Prose text={t.instructions} /></Card>}
      <RoutePointsMap boundary={t.boundary} points={points} me={me} />
      {data.assigned && !data.blocked && t.status === 'open' && <p><Button icon="map" onClick={locate}>Показати, де я</Button>{me && <span class="small muted"> ±{me.accuracy} м</span>}</p>}
      <Card title="Точки маршруту" id="points">
        <ol class="list">
          {t.points.map((p: any) => {
            const v = myVisits.get(p.id);
            const dist = me ? Math.round(Math.hypot((p.lat - me.lat) * 111320, (p.lon - me.lon) * 111320 * Math.cos((p.lat * Math.PI) / 180))) : null;
            return (
              <li style="padding:10px 0;border-bottom:1px solid var(--border)">
                <div class="row between">
                  <strong>{p.label}</strong>
                  {v ? <Badge tone={v.status === 'visited' ? 'ok' : 'default'}>{v.status === 'visited' ? 'відвідано' : 'пропущено'}</Badge> : data.assigned ? <Badge tone="info">не пройдено</Badge> : null}
                </div>
                {p.note && <div class="small">{p.note}</div>}
                {dist !== null && <div class={`small ${dist > POINT_RADIUS_M ? 'warn-text' : 'ok-text'}`}>До точки ≈ {dist} м{dist > POINT_RADIUS_M ? ' — підійдіть ближче' : ''}</div>}
                {v && (
                  <div class="small muted">
                    {[
                      v.status === 'skipped' ? `причина пропуску: ${v.skip_reason}` : v.distance_m !== null && v.distance_m !== undefined ? `відмітка за ${fmtNum(v.distance_m, 0)} м від точки` : 'відмітка без GPS',
                      v.observation_text ? `спостереження: ${v.observation_text}` : '',
                      fmtDateTime(v.visited_at)
                    ].filter(Boolean).join(' · ')}
                  </div>
                )}
                {data.assigned && !data.blocked && t.status === 'open' && (
                  <div class="row" style="margin-top:6px">
                    <LinkButton small variant="primary" href={`/observations/new?field_id=${t.field_id}&inspection=${id}&point=${p.id}&description=${encodeURIComponent(`Точка ${p.label}: `)}`}>Спостереження тут</LinkButton>
                    <Button small busy={busy === p.id} onClick={() => visitHere(p)}>Відмітити без запису</Button>
                    <Button small variant="ghost" onClick={() => setSkip(p)}>Пропустити</Button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </Card>
      {!data.assigned && data.progress.length > 0 && (
        <Card title="Виконання" id="progress">
          <ul class="list">{data.progress.map((p: any) => <li style="padding:6px 0"><strong>{p.display_name}</strong>: {p.done} з {p.total} точок <Progress value={(p.done / p.total) * 100} label="Пройдено" /></li>)}</ul>
          {data.visits.length > 0 && (
            <div class="table-wrap">
              <table>
                <caption class="sr-only">Відмітки на точках</caption>
                <thead><tr><th scope="col">Студент</th><th scope="col">Точка</th><th scope="col">Стан</th><th scope="col">Відстань</th><th scope="col">Спостереження</th><th scope="col">Час</th></tr></thead>
                <tbody>{data.visits.map((v: any) => <tr><td>{v.display_name}</td><td>{t.points.find((p: any) => p.id === v.point_id)?.label ?? v.point_id}</td><td>{v.status === 'visited' ? 'відвідано' : `пропущено: ${v.skip_reason}`}</td><td class={v.distance_m > POINT_RADIUS_M ? 'warn-text' : ''}>{v.distance_m !== null ? `${fmtNum(v.distance_m, 0)} м` : 'без GPS'}</td><td>{v.observation_id ? <a href={`/observations/${v.observation_id}`}>{v.observation_text ?? 'відкрити'}</a> : '—'}</td><td>{fmtDateTime(v.visited_at)}</td></tr>)}</tbody>
              </table>
            </div>
          )}
          {data.can_manage && t.status === 'open' && <Button onClick={async () => { await patch(`/api/v1/inspections/${id}`, { status: 'closed' }); reload(); }}>Закрити огляд</Button>}
        </Card>
      )}
      {skip && <SkipSheet taskId={id} point={skip} onClose={() => setSkip(null)} onDone={() => { setSkip(null); reload(); }} />}
    </div>
  );
}

function SkipSheet({ taskId, point, onClose, onDone }: { taskId: string; point: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Sheet title={`Пропустити точку ${point.label}`} onClose={onClose}>
      <TextArea label="Чому точку не пройдено" value={reason} onInput={setReason} required hint="Напр.: вода після дощу, доступ закрито, небезпека" />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={reason.trim().length < 3} onClick={async () => {
          setBusy(true);
          await enqueue('inspection.visit', { task_id: taskId, id: uuid(), point_id: point.id, status: 'skipped', skip_reason: reason.trim(), visited_at: new Date().toISOString() }, `Огляд: пропуск точки ${point.label}`);
          await flush();
          setBusy(false);
          onDone();
        }}>Пропустити</Button>
      </div>
    </Sheet>
  );
}

/** Після спостереження з кнопки «Спостереження тут» — відмітити точку огляду тим самим записом (офлайн теж). */
export async function inspectionAfterObservation(payload: Record<string, any>, q: URLSearchParams): Promise<string | null> {
  const task = q.get('inspection');
  const point = q.get('point');
  if (!task || !point) return null;
  const coords = payload.location?.coordinates as [number, number] | undefined;
  await enqueue('inspection.visit', {
    task_id: task, id: uuid(), point_id: point, status: 'visited', observation_id: payload.id,
    lat: coords ? coords[1] : null, lon: coords ? coords[0] : null, accuracy_m: payload.location_accuracy_m ?? null, visited_at: payload.observed_at
  }, `Огляд: точка ${point}`);
  await flush();
  return `/learning/inspections/${task}`;
}

export function NewInspectionPage() {
  const loc = useLocation();
  const groupId = loc.query.get('group_id') ?? '';
  const group = useApi<{ group: any; members: any[] }>(groupId ? `/api/v1/groups/${groupId}` : null);
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const [fieldId, setFieldId] = useState('');
  const field = useApi<{ field: any }>(fieldId ? `/api/v1/fields/${fieldId}` : null);
  const [title, setTitle] = useState('Огляд посівів');
  const [instructions, setInstructions] = useState('На кожній точці: фото, фаза BBCH, опис стану. Якщо точка недоступна — пропустіть з поясненням.');
  const [due, setDue] = useState('');
  const [required, setRequired] = useState(false);
  const [points, setPoints] = useState<Array<{ label: string; lat: number; lon: number }>>([]);
  const [who, setWho] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setPoints([]), [fieldId]);
  const farmFields = useMemo(() => (fields.data?.items ?? []).filter((f) => f.farm_id === group.data?.group.farm_id && f.boundary), [fields.data, group.data]);
  if (!groupId) return <ErrorBox error={{ message: 'Огляд створюється зі сторінки групи' }} />;
  if (group.loading || fields.loading) return <Spinner />;
  if (!group.data) return <ErrorBox error={group.error} />;
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ id: string }>('/api/v1/inspections', { group_id: groupId, field_id: fieldId, title, instructions, due_date: due || null, required, points: points.map((p, i) => ({ id: `P${i + 1}`, ...p })), assignee_ids: who });
      toast('Огляд призначено');
      navigate(`/learning/inspections/${r.id}`);
    } catch (e) {
      setErr(errorMessage(e));
      fieldErrors(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <PageHead title="Новий огляд поля" back={{ href: `/groups/${groupId}`, label: group.data.group.name }} />
      {err && <Alert tone="danger">{err}</Alert>}
      <div class="grid-2">
        <Card title="Що й де" id="what">
          <Select label="Поле" value={fieldId} onChange={setFieldId} placeholder="Оберіть поле" options={farmFields.map((f) => ({ value: f.id, label: f.name }))} hint="Лише поля з межами на мапі — точки огляду ставляться всередині поля" />
          <TextInput label="Назва" value={title} onInput={setTitle} required />
          <TextArea label="Інструкція" value={instructions} onInput={setInstructions} />
          <div class="inline-fields">
            <TextInput label="Виконати до" type="date" value={due} onInput={setDue} />
            <div class="field"><span class="label" aria-hidden="true">&nbsp;</span><Checkbox checked={required} onChange={setRequired} label="Обов’язковий" /></div>
          </div>
          <fieldset class="field" style="border:0;padding:0">
            <legend><strong>Хто виконує</strong></legend>
            {group.data.members.map((m: any) => <Checkbox checked={who.includes(m.id)} onChange={(v) => setWho(v ? [...who, m.id] : who.filter((x) => x !== m.id))} label={m.display_name} />)}
          </fieldset>
        </Card>
        <Card title={`Точки маршруту (${points.length})`} id="route">
          {!fieldId ? <p class="muted">Оберіть поле — і натискайте на карті, щоб додати точки.</p> : field.data && (
            <>
              <RoutePointsMap boundary={field.data.field.boundary} points={points.map((p, i) => ({ id: String(i), label: p.label, lat: p.lat, lon: p.lon }))} onAdd={(p) => setPoints([...points, { label: `Т${points.length + 1}`, ...p }])} />
              <ol class="list">{points.map((p, i) => <li class="row between" style="padding:4px 0"><span>{p.label} · {p.lat.toFixed(5)}, {p.lon.toFixed(5)}</span><Button small variant="ghost" onClick={() => setPoints(points.filter((_, j) => j !== i).map((x, j) => ({ ...x, label: `Т${j + 1}` })))}>Прибрати</Button></li>)}</ol>
            </>
          )}
        </Card>
      </div>
      <div class="row end"><Button variant="primary" busy={busy} disabled={!fieldId || !points.length || !who.length || title.trim().length < 3} onClick={submit}>Призначити огляд</Button></div>
    </div>
  );
}

// ── Панель викладача на сторінці групи ───────────────────────────────────────
export function GroupLearningPanel({ groupId }: { groupId: string; group: any; members: any[] }) {
  const d = useApi<any>(`/api/v1/groups/${groupId}/dashboard`);
  const [creating, setCreating] = useState(false);
  if (d.loading && !d.data) return <Spinner />;
  if (!d.data) return null;
  const k = d.data.kpi;
  return (
    <div>
      <div class="grid-3">
        <Card title="Практичні виконано" id="kpi-done"><p class="stat"><span class="value">{k.assignments_completion_pct ?? '—'}{k.assignments_completion_pct !== null ? ' %' : ''}</span><span class="label">KPI «Освіта»</span></p></Card>
        <Card title="Чекають перевірки" id="kpi-review"><p class="stat"><span class="value">{k.to_review}</span><span class="label">робіт · спостережень: {k.observations_pending}</span></p></Card>
        <Card title="Прострочено" id="kpi-overdue"><p class="stat"><span class="value">{k.overdue}</span><span class="label">незданих робіт після строку</span></p></Card>
      </div>
      <Card title="Практичні роботи" id="assignments" actions={d.data.can_edit && <Button small icon="plus" onClick={() => setCreating(true)}>Нова</Button>}>
        {!d.data.assignments.length ? <p class="muted">Опублікованих робіт немає.</p> : (
          <ul class="list">
            {d.data.assignments.map((a: any) => (
              <li><a class="row-link" href={`/learning/assignments/${a.id}`}><Icon name="book" /><span class="grow"><span class="title">{a.title}</span><br /><span class="small muted">{a.kind_title} · {dueText(a.due_at, a.overdue)} · здано {a.submitted}, оцінено {a.graded}{a.avg_score !== null ? `, середня ${fmtNum(a.avg_score)}` : ''}</span><span class="progress-line"><Progress value={a.completion_pct} label="Здано" /></span></span>{a.to_review > 0 && <Badge tone="warn">перевірити: {a.to_review}</Badge>}</a></li>
            ))}
          </ul>
        )}
        {d.data.drafts?.length > 0 && (
          <>
            <h3 class="small muted" style="margin:12px 0 4px">Чернетки (студенти їх не бачать)</h3>
            <ul class="list">{d.data.drafts.map((a: any) => <li><a class="row-link" href={`/learning/assignments/${a.id}`}><Icon name="edit" /><span class="grow"><span class="title">{a.title}</span><br /><span class="small muted">{a.kind_title} · змінено {fmtRelative(a.updated_at)}</span></span><Badge>чернетка</Badge></a></li>)}</ul>
          </>
        )}
      </Card>
      <div class="grid-2">
        <Card title="Курси групи" id="courses">
          {!d.data.courses.length ? <p class="muted">Курсів не призначено. <a href="/learning?tab=courses">Курси</a></p> : <ul class="list">{d.data.courses.map((c: any) => <li style="padding:6px 0"><a href={`/learning/courses/${c.id}`}>{c.title}</a><Progress value={c.completion_pct} label="Уроків пройдено групою" /></li>)}</ul>}
        </Card>
        <Card title="Огляди полів" id="inspections" actions={d.data.can_edit && <LinkButton small icon="plus" href={`/learning/inspections/new?group_id=${groupId}`}>Огляд</LinkButton>}>
          {!d.data.inspections.length ? <p class="muted">Оглядів не призначено.</p> : <ul class="list">{d.data.inspections.map((t: any) => <li style="padding:6px 0"><a href={`/learning/inspections/${t.id}`}>{t.title}</a> <span class="small muted">· {t.field_name}{t.due_date ? ` · до ${fmtDate(t.due_date)}` : ''}</span><Progress value={t.completion_pct} label="Точок пройдено" /></li>)}</ul>}
        </Card>
      </div>
      {d.data.attention.length > 0 && (
        <Card title="Потребують уваги" id="attention">
          <ul class="list">{d.data.attention.map((s: any) => <li style="padding:6px 0"><strong>{s.display_name}</strong>: {s.reasons.join('; ')}<span class="small muted"> · {s.last_activity ? `останній польовий запис ${fmtRelative(s.last_activity)}` : 'польових записів ще не було'}</span></li>)}</ul>
        </Card>
      )}
      {creating && <NewAssignment groupId={groupId} onClose={() => setCreating(false)} onDone={(id) => navigate(`/learning/assignments/${id}`)} />}
    </div>
  );
}

function NewAssignment({ groupId, onClose, onDone }: { groupId: string; onClose: () => void; onDone: (id: string) => void }) {
  const crops = useApi<{ crops: any[] }>('/api/v1/reference/crops');
  const insp = useApi<{ items: any[] }>(`/api/v1/inspections?group_id=${groupId}`);
  const [kind, setKind] = useState<AssignmentKind>('sowing_campaign');
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [due, setDue] = useState('');
  const [required, setRequired] = useState(false);
  const [crop, setCrop] = useState('winter_wheat');
  const [season, setSeason] = useState('2027');
  const [minCount, setMinCount] = useState('3');
  const [category, setCategory] = useState('');
  const [calc, setCalc] = useState('seeding_rate');
  const [inspection, setInspection] = useState('');
  const [maxScore, setMaxScore] = useState('100');
  const [criteria, setCriteria] = useState('План посіву=30\nФакт посіву=30\nКонтроль сходів=20\nАналіз відхилень=20');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const crit = criteria.split('\n').map((l) => l.split('=')).filter((p) => p[0]?.trim() && p[1]?.trim()).map(([t, p], i) => ({ id: `c${i + 1}`, text: t.trim(), points: Number(p.replace(',', '.')) }));
  const sum = crit.reduce((s, c) => s + c.points, 0);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    const params: Record<string, unknown> = kind === 'sowing_campaign' ? { crop_id: crop, season_year: Number(season) || null } : kind === 'observations' ? { min_count: Number(minCount) || 3, category: category || null } : kind === 'calculation' ? { calculator_id: calc } : {};
    try {
      const a = await post<{ id: string }>(`/api/v1/groups/${groupId}/assignments`, {
        kind, title, description: desc || null, params, criteria: crit, max_score: Number(maxScore), due_at: due ? fromLocalInput(due) : null, required, inspection_task_id: kind === 'inspection' ? inspection || null : null
      });
      toast('Чернетку створено — перевірте й опублікуйте');
      onDone(a.id);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="Нова практична робота" onClose={onClose} wide>
      {err && <Alert tone="danger">{err}</Alert>}
      <Select label="Вид роботи" value={kind} onChange={(v) => setKind(v as AssignmentKind)} options={ASSIGNMENT_KINDS.map((k) => ({ value: k.id, label: k.title }))} hint={ASSIGNMENT_KINDS.find((k) => k.id === kind)?.hint} />
      <TextInput label="Назва" value={title} onInput={setTitle} required />
      <TextArea label="Завдання й вихідні дані" value={desc} onInput={setDesc} rows={4} />
      {kind === 'sowing_campaign' && (
        <div class="inline-fields">
          <Select label="Культура" value={crop} onChange={setCrop} options={(crops.data?.crops ?? []).filter((c) => c.id !== 'fallow').map((c) => ({ value: c.id, label: c.name }))} />
          <TextInput label="Сезон (рік збору)" value={season} onInput={setSeason} inputMode="numeric" />
        </div>
      )}
      {kind === 'observations' && (
        <div class="inline-fields">
          <TextInput label="Мінімум спостережень" value={minCount} onInput={setMinCount} inputMode="numeric" />
          <Select label="Категорія" value={category} onChange={setCategory} placeholder="Будь-яка" options={OBS_CATEGORIES.map((c) => ({ value: c.id, label: c.title }))} />
        </div>
      )}
      {kind === 'calculation' && <Select label="Калькулятор" value={calc} onChange={setCalc} options={CALCULATORS.map((c) => ({ value: c.id, label: c.title }))} />}
      {kind === 'inspection' && <Select label="Огляд поля" value={inspection} onChange={setInspection} placeholder={insp.data?.items.length ? 'Оберіть огляд' : 'Спершу створіть огляд'} options={(insp.data?.items ?? []).map((t) => ({ value: t.id, label: `${t.title} · ${t.field_name}` }))} />}
      <div class="inline-fields">
        <TextInput label="Здати до" type="datetime-local" value={due} onInput={setDue} />
        <TextInput label="Максимальна оцінка" value={maxScore} onInput={setMaxScore} inputMode="numeric" />
        <div class="field"><span class="label" aria-hidden="true">&nbsp;</span><Checkbox checked={required} onChange={setRequired} label="Обов’язкова" /></div>
      </div>
      <TextArea label="Критерії (критерій=бали, по рядку; можна порожньо)" value={criteria} onInput={setCriteria} rows={4} hint={crit.length ? `Сума балів: ${sum}${sum !== Number(maxScore) ? ` — має дорівнювати ${maxScore}` : ''}` : 'Без критеріїв — одна загальна оцінка'} />
      <p class="small muted">Студенти не можуть примусово отримати сповіщення: позначка «обов’язкова» видна в застосунку.</p>
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={title.trim().length < 3 || (crit.length > 0 && sum !== Number(maxScore))} onClick={submit}>Створити чернетку</Button>
      </div>
    </Sheet>
  );
}
