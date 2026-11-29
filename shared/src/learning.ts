// Навчальний контур (ТЗ §12.1, §5.13): курс = теорія → приклад → задача → практика → перевірка → рефлексія.
// Задача може брати вхідні дані з реального навчального поля/партії; перевірка — на сервері.
import { round } from './units.js';
import { runCalculator } from './calculators.js';

export type StepKind = 'theory' | 'example' | 'task' | 'practice' | 'quiz' | 'reflection';
export const STEP_KINDS: Array<{ id: StepKind; title: string }> = [
  { id: 'theory', title: 'Теорія' },
  { id: 'example', title: 'Приклад' },
  { id: 'task', title: 'Задача' },
  { id: 'practice', title: 'Практика' },
  { id: 'quiz', title: 'Перевірка' },
  { id: 'reflection', title: 'Рефлексія' }
];
export const stepKindTitle = (k: string): string => STEP_KINDS.find((s) => s.id === k)?.title ?? k;

export interface QuizQuestion {
  id: string;
  type: 'single' | 'multi' | 'numeric';
  text: string;
  options?: string[];
  /** single: індекс; multi: індекси; numeric: число */
  correct?: number | number[];
  tolerance?: number;
  unit?: string;
  explanation?: string;
}

/** Задача з даними навчального поля: очікувану відповідь рахує той самий калькулятор, що й у застосунку. */
export interface CalcTask {
  calculator: string;
  inputs: Record<string, number>;
  /** вхідне значення ← поле партії насіння (напр., tsw ← tsw_g) */
  bind?: Record<string, 'tsw_g' | 'declared_germination_pct' | 'purity_pct'>;
  lot_code?: string;
  output: string;
  tolerance_pct: number;
}

export interface Step {
  id: string;
  kind: StepKind;
  title: string;
  body: string;
  questions?: QuizQuestion[];
  task?: CalcTask;
  /** practice: посилання на практичну роботу або дію в застосунку */
  link?: string | null;
}

/** Що бачить студент до відповіді: без правильних відповідей і пояснень. */
export function publicStep(s: Step): Step {
  return {
    ...s,
    questions: s.questions?.map(({ correct: _c, explanation: _e, tolerance: _t, ...q }) => q),
    task: s.task ? { ...s.task, tolerance_pct: s.task.tolerance_pct } : undefined
  };
}

export interface QuizResult {
  score: number;
  max: number;
  items: Array<{ id: string; correct: boolean; explanation?: string; expected?: unknown }>;
}

export function gradeQuiz(questions: QuizQuestion[], answers: Record<string, unknown>): QuizResult {
  const items: QuizResult['items'] = [];
  for (const q of questions) {
    const a = answers[q.id];
    let ok = false;
    if (q.type === 'single') ok = typeof a === 'number' && a === q.correct;
    else if (q.type === 'multi') {
      const exp = [...((q.correct as number[]) ?? [])].sort();
      const got = Array.isArray(a) ? [...new Set(a.filter((x): x is number => typeof x === 'number'))].sort() : [];
      ok = exp.length === got.length && exp.every((x, i) => x === got[i]);
    } else if (q.type === 'numeric') {
      const n = typeof a === 'number' ? a : typeof a === 'string' ? Number(a.replace(',', '.')) : NaN;
      ok = Number.isFinite(n) && Math.abs(n - (q.correct as number)) <= (q.tolerance ?? 0) + 1e-9;
    }
    items.push({ id: q.id, correct: ok, explanation: q.explanation, expected: ok ? undefined : q.correct });
  }
  return { score: items.filter((i) => i.correct).length, max: questions.length, items };
}

/** Очікувана відповідь задачі з урахуванням даних партії навчального господарства. */
export function taskExpected(t: CalcTask, lot: Partial<Record<'tsw_g' | 'declared_germination_pct' | 'purity_pct', number | null>> | null): { value: number; inputs: Record<string, number>; missing: string[] } {
  const inputs: Record<string, number> = { ...t.inputs };
  const missing: string[] = [];
  for (const [key, src] of Object.entries(t.bind ?? {})) {
    const v = lot?.[src];
    if (v === null || v === undefined) missing.push(key);
    else inputs[key] = Number(v);
  }
  if (missing.length) return { value: NaN, inputs, missing };
  const r = runCalculator(t.calculator, inputs);
  return { value: r.outputs[t.output].value, inputs, missing };
}

export function checkTaskAnswer(expected: number, answer: number, tolerancePct: number): boolean {
  if (!Number.isFinite(expected) || !Number.isFinite(answer)) return false;
  return Math.abs(answer - expected) <= Math.abs(expected) * (tolerancePct / 100) + 1e-9;
}

// ── Практичні роботи ─────────────────────────────────────────────────────────
export type AssignmentKind = 'sowing_campaign' | 'observations' | 'calculation' | 'inspection' | 'free';
export const ASSIGNMENT_KINDS: Array<{ id: AssignmentKind; title: string; hint: string }> = [
  { id: 'sowing_campaign', title: 'Посівна кампанія', hint: 'План і факт посіву на закріпленому полі; викладач порівнює план із фактом' },
  { id: 'observations', title: 'Польові спостереження', hint: 'Мінімальна кількість спостережень за період; враховуються підтверджені агрономом' },
  { id: 'calculation', title: 'Розрахунок', hint: 'Збережений розрахунок вибраним калькулятором' },
  { id: 'inspection', title: 'Огляд поля за маршрутом', hint: 'Пройти контрольні точки, на кожній — спостереження' },
  { id: 'free', title: 'Відповідь / звіт', hint: 'Текстова відповідь студента' }
];
export const assignmentKindTitle = (k: string): string => ASSIGNMENT_KINDS.find((x) => x.id === k)?.title ?? k;

export type SubmissionStatus = 'not_started' | 'in_progress' | 'submitted' | 'returned' | 'graded';
export const SUBMISSION_STATUS_TEXT: Record<SubmissionStatus, string> = {
  not_started: 'не розпочато',
  in_progress: 'виконується',
  submitted: 'здано на перевірку',
  returned: 'повернуто на доопрацювання',
  graded: 'оцінено'
};

export interface Criterion {
  id: string;
  text: string;
  points: number;
}

export function validateCriteria(c: Criterion[], maxScore: number): string | null {
  if (!c.length) return null;
  const sum = c.reduce((s, x) => s + x.points, 0);
  if (round(sum, 2) !== maxScore) return `Сума балів за критеріями (${sum}) має дорівнювати максимальній оцінці (${maxScore})`;
  if (new Set(c.map((x) => x.id)).size !== c.length) return 'Ідентифікатори критеріїв повторюються';
  return null;
}

/** Відстань між двома точками (м) — для відмітки «на точці огляду». */
export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371008.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Радіус «на точці»: GPS у полі на телефоні має похибку 5–30 м. */
export const POINT_RADIUS_M = 50;
