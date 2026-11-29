// Навчальний центр (ТЗ §5.13, §12.1, §3 сценарій 2, §32.1): курси з перевіркою на сервері,
// практичні роботи з доказами з реальних записів і оцінюванням, огляд поля за маршрутом, панель викладача.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { login, query, setup, getPool, type TestEnv } from './helpers.js';
import { uuid } from '../../shared/src/ids.js';
import { learningJob } from '../src/modules/learning/learning.jobs.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => env.close());
const X = () => env.s.extra as any;

test('курс: студент бачить призначений курс без правильних відповідей; задача з даними партії; перевірка на сервері', async () => {
  const st = await login(env.base, 'student@rodiva.local');
  const list = await st.get('/api/v1/courses');
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.can_create, false);
  const c = await st.get(`/api/v1/courses/${X().courseId}`);
  assert.equal(c.body.mode, 'learn');
  assert.equal(c.body.lessons.length, 2);
  assert.equal(c.body.lessons[0].steps, undefined, 'студенту — без змісту редактора');
  const lesson = await st.get(`/api/v1/lessons/${c.body.lessons[0].id}`);
  const quiz = lesson.body.steps.find((s: any) => s.kind === 'quiz');
  assert.ok(quiz.questions.every((q: any) => q.correct === undefined && q.explanation === undefined), 'правильні відповіді приховано');
  const task = lesson.body.steps.find((s: any) => s.kind === 'task');
  assert.equal(task.task_data.lot.lot_code, 'ПШ-2026-014');
  assert.deepEqual([task.task_data.inputs.tsw, task.task_data.inputs.germination, task.task_data.inputs.purity], [42, 94, 99], 'дані з партії навчального господарства');
  assert.equal(task.task_data.expected, undefined);
  const lid = c.body.lessons[0].id;
  const step = (sid: string, body: unknown) => st.post(`/api/v1/lessons/${lid}/steps/${sid}`, body);
  // 450 / (0,94 × 0,99 × 0,85) × 42 / 100 ≈ 238,9 кг/га
  const wrong = await step('task', { answer: 200 });
  assert.equal(wrong.body.correct, false);
  assert.equal(wrong.body.expected, undefined);
  assert.match(wrong.body.hint, /допуск/);
  const right = await step('task', { answer: 239 });
  assert.equal(right.body.correct, true, right.text);
  assert.ok(Math.abs(right.body.expected - 238.9) < 0.2, String(right.body.expected));
  assert.equal((await step('task', { answer: 239 })).status, 409);
  const q = await step('quiz', { answers: { q1: 1, q2: [3, 0, 1], q3: 557 } });
  assert.equal(q.body.quiz.score, 3, q.text);
  const short = await step('reflection', { text: 'коротко' });
  assert.equal(short.status, 422);
  for (const sid of ['theory', 'example', 'practice']) await step(sid, {});
  const refl = await step('reflection', { text: 'Норма висіву в кілограмах прямо залежить від маси 1000 насінин і схожості з документа партії.' });
  assert.equal(refl.body.lesson_completed, true);
  const again = await st.get(`/api/v1/lessons/${lid}`);
  const t2 = again.body.steps.find((s: any) => s.kind === 'task');
  assert.ok(t2.done && t2.task_data.expected > 0);
  // викладач бачить прогрес групи
  const teacher = await login(env.base, 'teacher@rodiva.local');
  const prog = await teacher.get(`/api/v1/courses/${X().courseId}/progress?group_id=${env.s.groupId}`);
  const me = prog.body.students.find((s: any) => s.id === env.s.users.student);
  assert.equal(me.completed, 1);
  assert.equal((await st.get(`/api/v1/courses/${X().courseId}/progress?group_id=${env.s.groupId}`)).status, 403);
});

test('курс: чернетка не видна студентам; перевірка змісту кроків; зміна опублікованого курсу — нова версія', async () => {
  const teacher = await login(env.base, 'teacher@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  assert.equal((await st.post('/api/v1/courses', { title: 'Мій курс' })).status, 403);
  const c = await teacher.post('/api/v1/courses', { title: 'Захист рослин: IPM (тест)', farm_id: env.s.farmId });
  assert.equal(c.status, 201);
  assert.equal((await st.get(`/api/v1/courses/${c.body.id}`)).status, 404);
  const badQuiz = await teacher.post(`/api/v1/courses/${c.body.id}/lessons`, { title: 'Урок', steps: [{ id: 'q', kind: 'quiz', title: 'Тест', body: '', questions: [{ id: 'q1', type: 'single', text: 'Питання?', options: ['а', 'б'], correct: 5 }] }] });
  assert.equal(badQuiz.status, 422);
  const badLot = await teacher.post(`/api/v1/courses/${c.body.id}/lessons`, { title: 'Урок', steps: [{ id: 't', kind: 'task', title: 'Задача', body: 'x', task: { calculator: 'seeding_rate', inputs: { targetPlants: 400, expectedLoss: 10 }, bind: { tsw: 'tsw_g', germination: 'declared_germination_pct' }, lot_code: 'НЕМАЄ', output: 'rateKgHa', tolerance_pct: 2 } }] });
  assert.equal(badLot.status, 422);
  assert.match(badLot.body.error.message, /НЕМАЄ/);
  const dup = await teacher.post(`/api/v1/courses/${c.body.id}/lessons`, { title: 'Урок', steps: [{ id: 'a', kind: 'theory', title: 'T', body: 'x' }, { id: 'a', kind: 'theory', title: 'T2', body: 'y' }] });
  assert.equal(dup.status, 422);
  const ok = await teacher.post(`/api/v1/courses/${c.body.id}/lessons`, { title: 'IPM-принципи', steps: [{ id: 'th', kind: 'theory', title: 'Шість кроків IPM', body: 'Профілактика, моніторинг, пороги…' }] });
  assert.equal(ok.status, 201, ok.text);
  assert.equal((await teacher.post(`/api/v1/courses/${c.body.id}/groups`, { group_id: env.s.groupId })).status, 422, 'спершу публікація');
  const pub = await teacher.patch(`/api/v1/courses/${c.body.id}`, { status: 'published' });
  assert.equal(pub.body.course.version, 1);
  const asg = await teacher.post(`/api/v1/courses/${c.body.id}/groups`, { group_id: env.s.groupId });
  assert.equal(asg.body.assigned, true);
  const n = await query("SELECT count(*)::int AS n FROM notifications WHERE type = 'course_assigned' AND dedupe_key = $1", [`course:${c.body.id}:${env.s.groupId}`]);
  assert.equal(n[0].n, 2);
  assert.equal((await st.get(`/api/v1/courses/${c.body.id}`)).status, 200);
  await teacher.put(`/api/v1/lessons/${ok.body.id}`, { title: 'IPM-принципи', steps: [{ id: 'th', kind: 'theory', title: 'Шість кроків IPM', body: 'Оновлено з джерелом FAO.' }] });
  const v2 = await teacher.get(`/api/v1/courses/${c.body.id}`);
  assert.equal(v2.body.course.version, 2, 'зміна опублікованого — нова версія');
  assert.equal((await teacher.patch(`/api/v1/courses/${c.body.id}`, { status: 'draft' })).status, 409);
  const agro = await login(env.base, 'agronomist@rodiva.local');
  assert.equal((await agro.put(`/api/v1/lessons/${ok.body.id}`, { title: 'Чужий урок', steps: [{ id: 'th', kind: 'theory', title: 'T', body: 'y' }] })).status, 403, 'змінює лише автор');
});

test('практична «Посівна кампанія»: докази з плану й факту, оцінювання за критеріями, повернення на доопрацювання', async () => {
  const teacher = await login(env.base, 'teacher@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  const s2 = await login(env.base, 'student2@rodiva.local');
  const aid = X().sowingAssignmentId;
  const mine = await st.get(`/api/v1/assignments/${aid}`);
  assert.equal(mine.body.submission.status, 'submitted');
  assert.ok(mine.body.evidence.comparison.plan_rate && mine.body.evidence.comparison.fact_rate, 'план і факт з реальних записів');
  assert.equal(mine.body.evidence.comparison.rate_diff_pct, 2.3);
  assert.equal((await st.post(`/api/v1/assignments/${aid}/submit`, {})).status, 409);
  // студент 2: план є, факту ще немає — чек-лист показує це
  const w2 = await s2.get(`/api/v1/assignments/${aid}`);
  const cl = Object.fromEntries(w2.body.evidence.checklist.map((c: any) => [c.id, c.done]));
  assert.deepEqual([cl.plan, cl.fact], [true, false]);
  assert.equal(w2.body.field.name, '№1 Дослідне');
  // викладач бачить усіх студентів і роботу конкретного студента
  const t = await teacher.get(`/api/v1/assignments/${aid}`);
  assert.deepEqual(t.body.students.map((x: any) => x.status).sort(), ['not_started', 'submitted']);
  const work = await teacher.get(`/api/v1/assignments/${aid}/students/${env.s.users.student}`);
  assert.equal(work.body.can_grade, true);
  const sub = work.body.submission;
  assert.equal((await st.post(`/api/v1/submissions/${sub.id}/grade`, { version: sub.version, action: 'grade', criteria_scores: {} })).status, 403);
  const over = await teacher.post(`/api/v1/submissions/${sub.id}/grade`, { version: sub.version, action: 'grade', criteria_scores: { plan: 31, fact: 30, emergence: 0, analysis: 20 } });
  assert.equal(over.status, 422);
  const ret = await teacher.post(`/api/v1/submissions/${sub.id}/grade`, { version: sub.version, action: 'return' });
  assert.equal(ret.status, 422, 'повернення — лише з коментарем');
  const back = await teacher.post(`/api/v1/submissions/${sub.id}/grade`, { version: sub.version, action: 'return', feedback: 'Додайте контроль сходів після появи сходів.' });
  assert.equal(back.body.submission.status, 'returned');
  const stale = await teacher.post(`/api/v1/submissions/${sub.id}/grade`, { version: sub.version, action: 'grade', criteria_scores: { plan: 30, fact: 30, emergence: 0, analysis: 20 } });
  assert.equal(stale.status, 409);
  const resub = await st.post(`/api/v1/assignments/${aid}/submit`, { answer: 'Контроль сходів запланований на 10.10 — додам після підрахунку.' });
  assert.equal(resub.status, 200, resub.text);
  const fresh = (await teacher.get(`/api/v1/assignments/${aid}/students/${env.s.users.student}`)).body.submission;
  const g = await teacher.post(`/api/v1/submissions/${fresh.id}/grade`, { version: fresh.version, action: 'grade', criteria_scores: { plan: 30, fact: 28, emergence: 5, analysis: 18 }, feedback: 'Добре: відхилення пояснено.' });
  assert.equal(g.body.submission.score, 81);
  const note = await query("SELECT title FROM notifications WHERE user_id = $1 AND type = 'submission_graded'", [env.s.users.student]);
  assert.match(note[0].title, /81 з 100/);
  assert.equal((await teacher.patch(`/api/v1/assignments/${aid}`, { version: t.body.assignment.version, criteria: [{ id: 'all', text: 'Все', points: 100 }] })).status, 409, 'критерії не змінюються після оцінювання');
});

test('практичні: створення з перевіркою критеріїв, публікація з повідомленням, закріплення поля, відповідь', async () => {
  const teacher = await login(env.base, 'teacher@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  const gid = env.s.groupId;
  assert.equal((await st.post(`/api/v1/groups/${gid}/assignments`, { kind: 'free', title: 'Звіт' })).status, 403);
  const bad = await teacher.post(`/api/v1/groups/${gid}/assignments`, { kind: 'free', title: 'Звіт про практику', criteria: [{ id: 'a', text: 'Повнота', points: 50 }], max_score: 100 });
  assert.equal(bad.status, 422);
  const a = await teacher.post(`/api/v1/groups/${gid}/assignments`, { kind: 'free', title: 'Звіт про практику', description: 'Опишіть, що зробили на полі.', max_score: 12, due_at: new Date(Date.now() + 20 * 3600000).toISOString() });
  assert.equal(a.status, 201, a.text);
  const listBefore = await st.get(`/api/v1/groups/${gid}/assignments`);
  assert.ok(!listBefore.body.items.some((x: any) => x.id === a.body.id), 'чернетку не видно');
  const pub = await teacher.patch(`/api/v1/assignments/${a.body.id}`, { version: 1, status: 'published' });
  assert.equal(pub.status, 200, pub.text);
  const n = await query("SELECT user_id FROM notifications WHERE dedupe_key = $1", [`assignment:${a.body.id}`]);
  assert.equal(n.length, 2);
  const list = await st.get(`/api/v1/groups/${gid}/assignments`);
  const item = list.body.items.find((x: any) => x.id === a.body.id);
  assert.equal(item.submitted, undefined, 'студент не бачить статистику групи');
  assert.equal((await teacher.post(`/api/v1/assignments/${a.body.id}/fields`, { user_id: env.s.users.student, field_id: '00000000-0000-4000-8000-000000000000' })).status, 422, 'поле не з господарства групи');
  assert.equal((await teacher.post(`/api/v1/assignments/${a.body.id}/fields`, { user_id: env.s.users.admin, field_id: env.s.fieldIds.f3 })).status, 422);
  assert.equal((await st.post(`/api/v1/assignments/${a.body.id}/submit`, { answer: 'коротко' })).status, 422);
  const ok = await st.post(`/api/v1/assignments/${a.body.id}/submit`, { answer: 'Провела огляд сходів на полі №3, виміряла густоту на 4 рамках.' });
  assert.equal(ok.status, 200);
  const g = await teacher.post(`/api/v1/submissions/${ok.body.submission.id}/grade`, { version: ok.body.submission.version, action: 'grade', score: 13 });
  assert.equal(g.status, 422);
  // нагадування про строк (до 24 год) — один раз
  const r1 = await learningJob(getPool(), new Date());
  assert.ok(r1.assignments >= 1, JSON.stringify(r1));
  const r2 = await learningJob(getPool(), new Date());
  assert.equal(r2.assignments, 0);
  const due = await query("SELECT user_id FROM notifications WHERE dedupe_key = $1", [`assignment_due:${a.body.id}`]);
  assert.deepEqual(due.map((d) => d.user_id), [env.s.users.student2], 'хто вже здав — без нагадування');
});

test('огляд поля за маршрутом: точки в межах поля, відвідування з GPS і спостереженням, пропуск з причиною, офлайн', async () => {
  const teacher = await login(env.base, 'teacher@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  const s2 = await login(env.base, 'student2@rodiva.local');
  const tid = X().inspectionTaskId;
  const d = await st.get(`/api/v1/inspections/${tid}`);
  assert.equal(d.status, 200);
  assert.equal(d.body.task.points.length, 3);
  assert.equal((await s2.get(`/api/v1/inspections/${tid}`)).status, 404, 'не призначено — не видно');
  const [p1, p2, p3] = d.body.task.points;
  const obs = await st.post('/api/v1/observations', { field_id: env.s.fieldIds.f3, category: 'emergence', symptom: 'uneven_emergence', description: 'Смуга рідших сходів після зупинки сівалки', bbch: 11, severity: 2, distribution: 'edges', observed_at: new Date().toISOString(), location: { type: 'Point', coordinates: [p1.lon, p1.lat] } });
  assert.equal(obs.status, 201, obs.text);
  const v1 = await st.post(`/api/v1/inspections/${tid}/visits`, { point_id: 'P1', status: 'visited', observation_id: obs.body.observation.id, lat: p1.lat + 0.0001, lon: p1.lon, accuracy_m: 8, visited_at: new Date().toISOString() });
  assert.equal(v1.status, 201, v1.text);
  assert.ok(v1.body.visit.distance_m > 5 && v1.body.visit.distance_m < 20);
  assert.equal(v1.body.far, false);
  const far = await st.post(`/api/v1/inspections/${tid}/visits`, { point_id: 'P2', status: 'visited', lat: p2.lat + 0.01, lon: p2.lon, visited_at: new Date().toISOString() });
  assert.equal(far.body.far, true, 'далеко від точки — позначка для викладача');
  assert.equal((await st.post(`/api/v1/inspections/${tid}/visits`, { point_id: 'P3', status: 'skipped', visited_at: new Date().toISOString() })).status, 422);
  assert.equal((await st.post(`/api/v1/inspections/${tid}/visits`, { point_id: 'P9', status: 'visited', visited_at: new Date().toISOString() })).status, 422);
  // офлайн: пропуск точки через синхронізацію; повтор без дубля
  const ev = { client_event_id: uuid(), entity: 'inspection.visit', payload: { task_id: tid, point_id: 'P3', status: 'skipped', skip_reason: 'Вода після дощу, прохід неможливий', visited_at: new Date().toISOString() } };
  const r1 = await st.post('/api/v1/sync/push', { events: [ev] });
  assert.equal(r1.body.results[0].status, 'applied', r1.text);
  assert.equal((await st.post('/api/v1/sync/push', { events: [ev] })).body.results[0].status, 'duplicate');
  const done = await query("SELECT user_id FROM notifications WHERE dedupe_key = $1", [`inspection_done:${tid}:${env.s.users.student}`]);
  assert.deepEqual(done.map((x) => x.user_id), [env.s.users.teacher]);
  const td = await teacher.get(`/api/v1/inspections/${tid}`);
  assert.equal(td.body.progress[0].done, 3);
  assert.equal(td.body.visits.find((v: any) => v.point_id === 'P1').observation_category, 'emergence');
  // створення: точка поза полем, не студент групи, студент не створює
  const base = { field_id: env.s.fieldIds.f3, group_id: env.s.groupId, title: 'Повторний огляд', assignee_ids: [env.s.users.student] };
  assert.equal((await teacher.post('/api/v1/inspections', { ...base, points: [{ label: 'A', lat: 50.5, lon: 30.5 }] })).status, 422);
  assert.equal((await teacher.post('/api/v1/inspections', { ...base, assignee_ids: [env.s.users.agronomist], points: [{ label: 'A', lat: p1.lat, lon: p1.lon }] })).status, 422);
  assert.equal((await st.post('/api/v1/inspections', { ...base, points: [{ label: 'A', lat: p1.lat, lon: p1.lon }] })).status, 403);
  // точка не з маршруту — ні
  const t2 = await teacher.post('/api/v1/inspections', { ...base, points: [{ label: 'A', lat: p1.lat, lon: p1.lon }] });
  assert.equal(t2.status, 201, t2.text);
  assert.equal((await st.post(`/api/v1/inspections/${t2.body.id}/visits`, { point_id: 'P9', status: 'visited', visited_at: new Date().toISOString() })).status, 422);
});

test('панель викладача: KPI виконання практичних, черга перевірки, увага; студент — «Моє навчання»', async () => {
  const teacher = await login(env.base, 'teacher@rodiva.local');
  const st = await login(env.base, 'student@rodiva.local');
  // студент 2 давно нічого не записував у полі (його демо-спостереження «старіють» на 10 днів)
  await query(`UPDATE observations SET created_at = now() - interval '10 days' WHERE created_by = $1`, [env.s.users.student2]);
  const d = await teacher.get(`/api/v1/groups/${env.s.groupId}/dashboard`);
  assert.equal(d.status, 200, d.text);
  assert.equal(d.body.kpi.students, 2);
  assert.ok(d.body.kpi.assignments_completion_pct > 0);
  assert.ok(d.body.assignments.length >= 3);
  assert.ok(d.body.courses.some((c: any) => c.completion_pct > 0));
  assert.ok(d.body.inspections.some((t: any) => t.completion_pct === 100));
  assert.ok(d.body.attention.some((a: any) => a.id === env.s.users.student2));
  assert.equal((await st.get(`/api/v1/groups/${env.s.groupId}/dashboard`)).status, 403);
  // Чернетка видна викладачеві окремим списком і не впливає на KPI
  const before = d.body.kpi.assignments_completion_pct;
  const draft = await teacher.post(`/api/v1/groups/${env.s.groupId}/assignments`, { kind: 'free', title: 'Чернетка для панелі' });
  assert.equal(draft.status, 201, draft.text);
  const d2 = await teacher.get(`/api/v1/groups/${env.s.groupId}/dashboard`);
  assert.ok(d2.body.drafts.some((x: any) => x.id === draft.body.id));
  assert.ok(!d2.body.assignments.some((x: any) => x.id === draft.body.id));
  assert.equal(d2.body.kpi.assignments_completion_pct, before);
  const m = await st.get('/api/v1/me/learning');
  assert.equal(m.status, 200);
  assert.ok(m.body.assignments.some((a: any) => a.status === 'graded' && a.score === 81));
  assert.ok(m.body.inspections.length >= 1);
  assert.equal(m.body.courses.find((c: any) => c.id === X().courseId).lessons_done, 1);
});
