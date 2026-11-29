// Навчальний центр (ТЗ §5.13, §12.1): курси з кроками «теорія → приклад → задача → практика →
// перевірка → рефлексія»; задача може брати дані з реальної партії навчального господарства;
// перевірка відповідей — лише на сервері (студент не бачить правильних відповідей наперед).
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { Router, conflict, created, forbidden, idParam, me, noContent, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v, type Infer } from '../../../../shared/src/validation.js';
import { findCalculator } from '../../../../shared/src/calculators.js';
import { UNITS } from '../../../../shared/src/units.js';
import { checkTaskAnswer, gradeQuiz, publicStep, STEP_KINDS, taskExpected, type Step } from '../../../../shared/src/learning.js';
import { audit } from '../audit/audit.js';
import { notifyUsers } from '../notifications/notify.js';
import { getGroupAccess, groupStudentIds, isEditor, studentGroupIds } from './access.js';

const questionSchema = v.object({
  id: v.string({ min: 1, max: 40 }),
  type: v.enum(['single', 'multi', 'numeric'] as const),
  text: v.string({ min: 3, max: 2000 }),
  options: v.optional(v.array(v.string({ min: 1, max: 500 }), { max: 10 })),
  correct: v.any(),
  tolerance: v.optional(v.number({ min: 0, max: 1e6 })),
  unit: v.optional(v.string({ max: 40 })),
  explanation: v.optional(v.string({ max: 2000 }))
});
const taskSchema = v.object({
  calculator: v.string({ min: 2, max: 60 }),
  inputs: v.record(4000),
  bind: v.optional(v.record(2000)),
  lot_code: v.optional(v.string({ max: 60 })),
  output: v.string({ min: 1, max: 60 }),
  tolerance_pct: v.number({ min: 0, max: 50 })
});
const stepSchema = v.object({
  id: v.string({ min: 1, max: 40, pattern: /^[A-Za-z0-9_-]+$/, patternMessage: 'латиниця, цифри, - або _' }),
  kind: v.enum(STEP_KINDS.map((s) => s.id) as unknown as readonly ['theory', 'example', 'task', 'practice', 'quiz', 'reflection']),
  title: v.string({ min: 1, max: 200 }),
  body: v.string({ max: 20000, trim: false }),
  link: v.optional(v.nullable(v.string({ max: 500, pattern: /^\/(?![/\\])\S*$/, patternMessage: 'внутрішнє посилання, напр. /calculators' }))),
  questions: v.optional(v.array(questionSchema, { max: 30 })),
  task: v.optional(v.nullable(taskSchema))
});
const lessonSchema = v.object({ title: v.string({ min: 2, max: 200 }), steps: v.array(stepSchema, { min: 1, max: 30 }), position: v.optional(v.number({ int: true, min: 1, max: 500 })) });
type LessonInput = Infer<typeof lessonSchema>;

async function lotForCourse(db: Queryable, farmId: string | null, code: string | undefined) {
  if (!code || !farmId) return null;
  return one<{ lot_code: string; tsw_g: number | null; declared_germination_pct: number | null; purity_pct: number | null; name: string }>(
    'SELECT lot_code, name, tsw_g::float8 AS tsw_g, declared_germination_pct::float8 AS declared_germination_pct, purity_pct::float8 AS purity_pct FROM input_lots WHERE farm_id = $1 AND lot_code = $2',
    [farmId, code],
    db
  );
}

/** Перевірка кроків перед збереженням: питання з правильними відповідями, задача рахується. */
async function validateSteps(db: Queryable, course: { farm_id: string | null }, steps: LessonInput['steps']): Promise<void> {
  const ids = new Set<string>();
  for (const [i, s] of steps.entries()) {
    const p = `steps.${i}`;
    if (ids.has(s.id)) throw unprocessable(`Крок ${i + 1}: ідентифікатор «${s.id}» повторюється`, [{ path: `${p}.id`, message: 'Повтор' }]);
    ids.add(s.id);
    if (s.kind === 'quiz') {
      if (!s.questions?.length) throw unprocessable(`Крок «${s.title}»: додайте хоча б одне питання`, [{ path: `${p}.questions`, message: 'Немає питань' }]);
      for (const q of s.questions) {
        const n = q.options?.length ?? 0;
        if (q.type === 'single' && !(Number.isInteger(q.correct) && (q.correct as number) >= 0 && (q.correct as number) < n)) throw unprocessable(`Питання «${q.text.slice(0, 40)}»: вкажіть номер правильного варіанта`);
        if (q.type === 'multi' && !(Array.isArray(q.correct) && q.correct.length && q.correct.every((c: unknown) => Number.isInteger(c) && (c as number) >= 0 && (c as number) < n))) throw unprocessable(`Питання «${q.text.slice(0, 40)}»: вкажіть правильні варіанти`);
        if ((q.type === 'single' || q.type === 'multi') && n < 2) throw unprocessable(`Питання «${q.text.slice(0, 40)}»: потрібно щонайменше 2 варіанти`);
        if (q.type === 'numeric' && typeof q.correct !== 'number') throw unprocessable(`Питання «${q.text.slice(0, 40)}»: правильна відповідь — число`);
      }
    }
    if (s.kind === 'task') {
      if (!s.task) throw unprocessable(`Крок «${s.title}»: опишіть задачу (калькулятор і вхідні дані)`);
      const calc = findCalculator(s.task.calculator);
      if (!calc) throw unprocessable(`Крок «${s.title}»: невідомий калькулятор «${s.task.calculator}»`);
      if (s.task.bind && !s.task.lot_code) throw unprocessable(`Крок «${s.title}»: для даних з партії вкажіть її код`);
      const lot = await lotForCourse(db, course.farm_id, s.task.lot_code);
      if (s.task.lot_code && !lot) throw unprocessable(`Крок «${s.title}»: партію «${s.task.lot_code}» не знайдено в господарстві курсу`);
      try {
        const r = taskExpected(s.task as Step['task'] & object, lot);
        if (r.missing.length) throw new Error(`у партії немає даних: ${r.missing.join(', ')}`);
        if (!Number.isFinite(r.value)) throw new Error(`немає результату «${s.task.output}»`);
      } catch (e) {
        throw unprocessable(`Крок «${s.title}»: задача не рахується — ${(e as Error).message}`);
      }
    }
  }
}

async function getCourse(db: Queryable, id: string) {
  const c = await one('SELECT * FROM courses WHERE id = $1', [id], db);
  if (!c) throw notFound('Курс не знайдено');
  return c;
}

/** Студент бачить опублікований курс, призначений одній з його груп; редактори — усі опубліковані й свої. */
async function canView(db: Queryable, user: AuthUser, c: any): Promise<'edit' | 'view' | 'learn'> {
  if (user.role === 'admin' || c.author_id === user.id) return 'edit';
  if (isEditor(user) && c.status !== 'draft') return 'view';
  if (c.status === 'published') {
    const ok = await one('SELECT 1 FROM course_groups cg JOIN group_members gm ON gm.group_id = cg.group_id WHERE cg.course_id = $1 AND gm.user_id = $2', [c.id, user.id], db);
    if (ok) return 'learn';
  }
  throw notFound('Курс не знайдено');
}

async function bumpIfPublished(db: Queryable, courseId: string) {
  await query(`UPDATE courses SET version = version + CASE WHEN status = 'published' THEN 1 ELSE 0 END, updated_at = now() WHERE id = $1`, [courseId], db);
}

async function listCourses(ctx: Ctx) {
  const user = me(ctx);
  if (isEditor(user)) {
    const rows = await query(
      `SELECT c.id, c.title, c.summary, c.status, c.version, c.author_id, u.display_name AS author_name, c.updated_at,
              (SELECT count(*)::int FROM course_lessons l WHERE l.course_id = c.id) AS lessons,
              (SELECT json_agg(json_build_object('id', g.id, 'name', g.name)) FROM course_groups cg JOIN groups g ON g.id = cg.group_id WHERE cg.course_id = c.id) AS groups
         FROM courses c JOIN users u ON u.id = c.author_id
        WHERE c.status <> 'draft' OR c.author_id = $1 OR $2 = 'admin' ORDER BY c.status = 'published' DESC, c.updated_at DESC`,
      [user.id, user.role]
    );
    return { items: rows, can_create: true };
  }
  const rows = await query(
    `SELECT DISTINCT ON (c.id) c.id, c.title, c.summary, c.version, u.display_name AS author_name,
            (SELECT count(*)::int FROM course_lessons l WHERE l.course_id = c.id) AS lessons,
            (SELECT count(*)::int FROM lesson_progress p JOIN course_lessons l ON l.id = p.lesson_id WHERE l.course_id = c.id AND p.user_id = $1 AND p.completed_at IS NOT NULL) AS lessons_done
       FROM courses c JOIN users u ON u.id = c.author_id JOIN course_groups cg ON cg.course_id = c.id JOIN group_members gm ON gm.group_id = cg.group_id
      WHERE gm.user_id = $1 AND c.status = 'published' ORDER BY c.id, c.title`,
    [user.id]
  );
  return { items: rows, can_create: false };
}

const courseSchema = v.object({
  title: v.string({ min: 3, max: 200 }),
  summary: v.optional(v.nullable(v.string({ max: 2000 }))),
  source_note: v.optional(v.nullable(v.string({ max: 1000 }))),
  farm_id: v.optional(v.nullable(v.uuid()))
});

async function createCourse(ctx: Ctx) {
  const user = me(ctx);
  if (!isEditor(user)) throw forbidden('Курси створюють викладач або агроном');
  const b = await ctx.body(courseSchema);
  return tx(async (db) => {
    if (b.farm_id && !(await one('SELECT 1 FROM farm_members WHERE farm_id = $1 AND user_id = $2', [b.farm_id, user.id], db)) && user.role !== 'admin') throw forbidden('Курс з даними господарства створює його працівник');
    const c = await one('INSERT INTO courses (title, summary, source_note, farm_id, author_id) VALUES ($1, $2, $3, $4, $5) RETURNING *', [b.title, b.summary ?? null, b.source_note ?? null, b.farm_id ?? null, user.id], db);
    await audit(db, ctx, { action: 'course.create', objectType: 'course', objectId: c.id, after: { title: c.title } });
    return created(c);
  });
}

async function courseDetail(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const c = await getCourse(db, id);
  const mode = await canView(db, user, c);
  const lessons = await query('SELECT id, position, title, steps, updated_at FROM course_lessons WHERE course_id = $1 ORDER BY position', [id]);
  const progress = await query('SELECT lesson_id, completed_steps, completed_at, quiz_score, quiz_max FROM lesson_progress WHERE user_id = $1 AND lesson_id = ANY($2)', [user.id, lessons.map((l) => l.id)]);
  const groups = mode === 'learn' ? [] : await query('SELECT g.id, g.name FROM course_groups cg JOIN groups g ON g.id = cg.group_id WHERE cg.course_id = $1', [id]);
  return {
    course: c,
    mode,
    groups,
    lessons: lessons.map((l) => {
      const p = progress.find((x) => x.lesson_id === l.id);
      const steps = (l.steps as Step[]) ?? [];
      return {
        id: l.id, position: l.position, title: l.title, steps_count: steps.length,
        step_kinds: steps.map((s) => s.kind),
        steps: mode === 'edit' ? steps : undefined,
        done_steps: p ? (p.completed_steps as string[]).length : 0,
        completed_at: p?.completed_at ?? null,
        quiz: p?.quiz_max ? { score: p.quiz_score, max: p.quiz_max } : null
      };
    })
  };
}

const coursePatch = v.object({
  title: v.optional(v.string({ min: 3, max: 200 })),
  summary: v.optional(v.nullable(v.string({ max: 2000 }))),
  source_note: v.optional(v.nullable(v.string({ max: 1000 }))),
  status: v.optional(v.enum(['draft', 'published', 'retired'] as const))
});

async function patchCourse(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(coursePatch);
  return tx(async (db) => {
    const c = await getCourse(db, id);
    if (c.author_id !== user.id && user.role !== 'admin') throw forbidden('Змінювати курс може автор');
    if (b.status === 'published') {
      const n = await one<{ n: number }>('SELECT count(*)::int AS n FROM course_lessons WHERE course_id = $1', [id], db);
      if (!n?.n) throw unprocessable('Додайте хоча б один урок перед публікацією');
    }
    if (b.status === 'draft' && c.status !== 'draft') throw conflict('Опублікований курс не повертається в чернетку — зміни зберігаються як нова версія');
    const contentChanged = (b.title && b.title !== c.title) || ('summary' in b && b.summary !== c.summary);
    const row = await one(
      `UPDATE courses SET title = $2, summary = $3, source_note = $4, status = $5,
              published_at = CASE WHEN $5 = 'published' AND published_at IS NULL THEN now() ELSE published_at END,
              version = version + CASE WHEN status = 'published' AND $6 THEN 1 ELSE 0 END, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id, b.title ?? c.title, 'summary' in b ? b.summary ?? null : c.summary, 'source_note' in b ? b.source_note ?? null : c.source_note, b.status ?? c.status, Boolean(contentChanged)],
      db
    );
    await audit(db, ctx, { action: 'course.update', objectType: 'course', objectId: id, before: { status: c.status, version: c.version }, after: { status: row.status, version: row.version } });
    return { course: row };
  });
}

async function addLesson(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(lessonSchema);
  return tx(async (db) => {
    const c = await getCourse(db, id);
    if (c.author_id !== user.id && user.role !== 'admin') throw forbidden('Змінювати курс може автор');
    if (c.status === 'retired') throw conflict('Курс архівовано');
    await validateSteps(db, c, b.steps);
    const pos = b.position ?? ((await one<{ m: number | null }>('SELECT max(position) AS m FROM course_lessons WHERE course_id = $1', [id], db))?.m ?? 0) + 1;
    const l = await one('INSERT INTO course_lessons (course_id, position, title, steps) VALUES ($1, $2, $3, $4) RETURNING *', [id, pos, b.title, JSON.stringify(b.steps)], db);
    await bumpIfPublished(db, id);
    await audit(db, ctx, { action: 'course.lesson_add', objectType: 'course', objectId: id, after: { lesson_id: l.id, title: b.title } });
    return created(l);
  });
}

async function updateLesson(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(lessonSchema);
  return tx(async (db) => {
    const l = await one('SELECT * FROM course_lessons WHERE id = $1', [id], db);
    if (!l) throw notFound('Урок не знайдено');
    const c = await getCourse(db, l.course_id);
    if (c.author_id !== user.id && user.role !== 'admin') throw forbidden('Змінювати курс може автор');
    if (c.status === 'retired') throw conflict('Курс архівовано');
    await validateSteps(db, c, b.steps);
    const row = await one('UPDATE course_lessons SET title = $2, steps = $3, position = COALESCE($4, position), updated_at = now() WHERE id = $1 RETURNING *', [id, b.title, JSON.stringify(b.steps), b.position ?? null], db);
    await bumpIfPublished(db, c.id);
    await audit(db, ctx, { action: 'course.lesson_update', objectType: 'course', objectId: c.id, after: { lesson_id: id } });
    return { lesson: row };
  });
}

async function deleteLesson(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  return tx(async (db) => {
    const l = await one('SELECT * FROM course_lessons WHERE id = $1', [id], db);
    if (!l) throw notFound('Урок не знайдено');
    const c = await getCourse(db, l.course_id);
    if (c.author_id !== user.id && user.role !== 'admin') throw forbidden('Змінювати курс може автор');
    const used = await one<{ n: number }>('SELECT count(*)::int AS n FROM lesson_progress WHERE lesson_id = $1', [id], db);
    if (used?.n) throw conflict('Урок уже проходять студенти — замість видалення змініть його (буде нова версія курсу)');
    await query('DELETE FROM course_lessons WHERE id = $1', [id], db);
    await bumpIfPublished(db, c.id);
    await audit(db, ctx, { action: 'course.lesson_delete', objectType: 'course', objectId: c.id, after: { lesson_id: id, title: l.title } });
    return noContent();
  });
}

async function assignToGroup(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ group_id: v.uuid() }));
  return tx(async (db) => {
    const c = await getCourse(db, id);
    if (c.status !== 'published') throw unprocessable('Призначити можна лише опублікований курс');
    const { group } = await getGroupAccess(db, user, b.group_id, 'teach');
    const r = await one('INSERT INTO course_groups (course_id, group_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING course_id', [id, group.id, user.id], db);
    if (r) {
      await notifyUsers(db, await groupStudentIds(db, group.id), {
        category: 'learning', type: 'course_assigned', title: `Новий курс: ${c.title}`, body: `Викладач додав курс для групи «${group.name}».`, link: `/learning/courses/${id}`, dedupeKey: `course:${id}:${group.id}`
      });
      await audit(db, ctx, { action: 'course.assign', objectType: 'course', objectId: id, after: { group_id: group.id } });
    }
    return { assigned: Boolean(r) };
  });
}

async function unassign(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const gid = idParam(ctx, 'groupId');
  return tx(async (db) => {
    await getGroupAccess(db, user, gid, 'teach');
    await query('DELETE FROM course_groups WHERE course_id = $1 AND group_id = $2', [id, gid], db);
    await audit(db, ctx, { action: 'course.unassign', objectType: 'course', objectId: id, after: { group_id: gid } });
    return noContent();
  });
}

// ── Проходження уроку ───────────────────────────────────────────────────────
async function lessonFor(db: Queryable, user: AuthUser, lessonId: string) {
  const l = await one('SELECT * FROM course_lessons WHERE id = $1', [lessonId], db);
  if (!l) throw notFound('Урок не знайдено');
  const c = await getCourse(db, l.course_id);
  const mode = await canView(db, user, c);
  return { l, c, mode, steps: (l.steps as Step[]) ?? [] };
}

async function lessonView(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const { l, c, mode, steps } = await lessonFor(db, user, id);
  const p = await one('SELECT * FROM lesson_progress WHERE lesson_id = $1 AND user_id = $2', [id, user.id]);
  const siblings = await query('SELECT id, position, title FROM course_lessons WHERE course_id = $1 ORDER BY position', [c.id]);
  const out: any[] = [];
  for (const s of steps) {
    const res = (p?.results ?? {})[s.id];
    const step: any = mode === 'edit' ? { ...s } : publicStep(s);
    if (s.kind === 'task' && s.task) {
      const lot = await lotForCourse(db, c.farm_id, s.task.lot_code);
      const e = taskExpected(s.task, lot);
      const calc = findCalculator(s.task.calculator);
      // Підписи вхідних даних українською з одиницями — студент бачить «Маса 1000 насінин, г», а не ключ
      const order = [...(calc?.inputs.map((i) => i.key) ?? []), ...Object.keys(e.inputs)].filter((k, i, a) => k in e.inputs && a.indexOf(k) === i);
      const input_labels = Object.fromEntries(order.map((k) => {
        const d = calc?.inputs.find((i) => i.key === k);
        return [k, d ? `${d.label}, ${d.unit === 'g_1000' ? 'г' : UNITS[d.unit]?.label ?? d.unit}` : k];
      }));
      step.task_data = { lot: lot ? { lot_code: lot.lot_code, name: lot.name, tsw_g: lot.tsw_g, declared_germination_pct: lot.declared_germination_pct, purity_pct: lot.purity_pct } : null, inputs: e.inputs, input_labels, calculator: calc?.title, output: s.task.output };
      if (mode === 'edit' || res?.correct || (res?.attempts ?? 0) >= 3) step.task_data.expected = Math.round(e.value * 100) / 100;
    }
    if (s.kind === 'quiz' && res && mode !== 'edit') step.questions = s.questions?.map((q) => ({ ...publicStep({ ...s, questions: [q] }).questions![0], explanation: q.explanation, expected: res.items?.find((x: any) => x.id === q.id)?.correct ? undefined : q.correct }));
    out.push({ ...step, done: (p?.completed_steps ?? []).includes(s.id), result: res ?? null });
  }
  return {
    course: { id: c.id, title: c.title, version: c.version },
    lesson: { id: l.id, title: l.title, position: l.position },
    mode,
    steps: out,
    progress: p ? { completed_at: p.completed_at, course_version: p.course_version, reflection: p.reflection } : null,
    siblings
  };
}

const stepAction = v.object({
  answers: v.optional(v.record(10000)),
  answer: v.optional(v.number({ min: -1e9, max: 1e9 })),
  text: v.optional(v.string({ max: 5000 }))
});

async function completeStep(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const stepId = ctx.params.stepId;
  const b = await ctx.body(stepAction);
  return tx(async (db) => {
    const { c, mode, steps } = await lessonFor(db, user, id);
    if (mode !== 'learn' && mode !== 'edit') throw forbidden('Проходити курс можуть студенти групи');
    const s = steps.find((x) => x.id === stepId);
    if (!s) throw notFound('Крок не знайдено');
    await query(
      `INSERT INTO lesson_progress (lesson_id, user_id, course_version) VALUES ($1, $2, $3) ON CONFLICT (lesson_id, user_id) DO NOTHING`,
      [id, user.id, c.version],
      db
    );
    const p = await one('SELECT * FROM lesson_progress WHERE lesson_id = $1 AND user_id = $2 FOR UPDATE', [id, user.id], db);
    const results = { ...(p.results ?? {}) };
    const done = new Set<string>(p.completed_steps ?? []);
    let response: Record<string, unknown> = {};
    let quiz: { score: number; max: number } | null = null;
    let reflection: string | null = p.reflection;
    if (s.kind === 'quiz') {
      if (!b.answers) throw unprocessable('Дайте відповіді на питання');
      const r = gradeQuiz(s.questions ?? [], b.answers);
      results[s.id] = r;
      quiz = { score: r.score, max: r.max };
      done.add(s.id);
      response = { quiz: r };
    } else if (s.kind === 'task' && s.task) {
      if (b.answer === undefined) throw unprocessable('Введіть відповідь числом');
      const lot = await lotForCourse(db, c.farm_id, s.task.lot_code);
      const e = taskExpected(s.task, lot);
      const prev = results[s.id] ?? { attempts: 0, correct: false };
      if (prev.correct) throw conflict('Задачу вже розв’язано');
      const correct = checkTaskAnswer(e.value, b.answer, s.task.tolerance_pct);
      const attempts = (prev.attempts ?? 0) + 1;
      results[s.id] = { attempts, correct, answer: b.answer };
      if (correct || attempts >= 3) done.add(s.id);
      const reveal = correct || attempts >= 3;
      response = { correct, attempts, expected: reveal ? Math.round(e.value * 100) / 100 : undefined, hint: correct ? null : attempts >= 3 ? 'Розберіть хід розрахунку в калькуляторі з тими самими даними' : `Не збігається (допуск ±${s.task.tolerance_pct} %). Спробуйте ще раз.` };
    } else if (s.kind === 'reflection') {
      if (!b.text || b.text.trim().length < 20) throw unprocessable('Напишіть кілька речень (щонайменше 20 символів)');
      reflection = b.text.trim();
      results[s.id] = { saved: true };
      done.add(s.id);
    } else {
      done.add(s.id);
    }
    const allDone = steps.every((x) => done.has(x.id));
    const totalQuiz = Object.values(results).filter((r: any) => typeof r?.max === 'number').reduce((acc: { s: number; m: number }, r: any) => ({ s: acc.s + r.score, m: acc.m + r.max }), { s: 0, m: 0 });
    await query(
      `UPDATE lesson_progress SET completed_steps = $3, results = $4, reflection = $5, quiz_score = $6, quiz_max = $7, course_version = $8,
              completed_at = CASE WHEN $9 THEN COALESCE(completed_at, now()) ELSE completed_at END, updated_at = now()
        WHERE lesson_id = $1 AND user_id = $2`,
      [id, user.id, JSON.stringify([...done]), JSON.stringify(results), reflection, totalQuiz.m ? totalQuiz.s : quiz?.score ?? null, totalQuiz.m || null, c.version, allDone],
      db
    );
    return { ...response, done: done.has(s.id), lesson_completed: allDone };
  });
}

/** Прогрес групи за курсом — для викладача. */
async function courseProgress(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const gid = ctx.query.get('group_id') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(gid)) throw unprocessable('Вкажіть групу');
  const db = getPool();
  await getCourse(db, id);
  const { group } = await getGroupAccess(db, user, gid, 'read');
  if (user.role === 'student') throw forbidden();
  const lessons = await query('SELECT id, title, position FROM course_lessons WHERE course_id = $1 ORDER BY position', [id]);
  const rows = await query(
    `SELECT u.id, u.display_name,
            (SELECT json_agg(json_build_object('lesson_id', p.lesson_id, 'completed_at', p.completed_at, 'quiz_score', p.quiz_score, 'quiz_max', p.quiz_max, 'steps', jsonb_array_length(p.completed_steps)))
               FROM lesson_progress p WHERE p.user_id = u.id AND p.lesson_id = ANY($2)) AS progress
       FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = $1 ORDER BY u.display_name`,
    [group.id, lessons.map((l) => l.id)]
  );
  return { lessons, students: rows.map((r) => ({ ...r, progress: r.progress ?? [], completed: (r.progress ?? []).filter((p: any) => p.completed_at).length })) };
}

export function registerCourseRoutes(r: Router): void {
  r.get('/api/v1/courses', listCourses, { auth: true });
  r.post('/api/v1/courses', createCourse, { auth: true });
  r.get('/api/v1/courses/:id', courseDetail, { auth: true });
  r.patch('/api/v1/courses/:id', patchCourse, { auth: true });
  r.post('/api/v1/courses/:id/lessons', addLesson, { auth: true });
  r.post('/api/v1/courses/:id/groups', assignToGroup, { auth: true });
  r.delete('/api/v1/courses/:id/groups/:groupId', unassign, { auth: true });
  r.get('/api/v1/courses/:id/progress', courseProgress, { auth: true });
  r.get('/api/v1/lessons/:id', lessonView, { auth: true });
  r.put('/api/v1/lessons/:id', updateLesson, { auth: true });
  r.delete('/api/v1/lessons/:id', deleteLesson, { auth: true });
  r.post('/api/v1/lessons/:id/steps/:stepId', completeStep, { auth: true });
}

export { studentGroupIds };
