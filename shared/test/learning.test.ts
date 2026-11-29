// Навчальний контур: перевірка тестів, задача з даними партії, критерії, відстань до точки огляду.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTaskAnswer, distanceM, gradeQuiz, publicStep, taskExpected, validateCriteria, type QuizQuestion } from '../src/learning.js';

test('тест: одна/кілька відповідей, число з допуском; студент не бачить відповідей', () => {
  const qs: QuizQuestion[] = [
    { id: 'a', type: 'single', text: '?', options: ['x', 'y'], correct: 1, explanation: 'бо y' },
    { id: 'b', type: 'multi', text: '?', options: ['x', 'y', 'z'], correct: [0, 2] },
    { id: 'c', type: 'numeric', text: '?', correct: 84, tolerance: 1 }
  ];
  const r = gradeQuiz(qs, { a: 1, b: [2, 0, 0], c: '84,6' });
  assert.equal(r.score, 3);
  const w = gradeQuiz(qs, { a: 0, b: [0], c: 86 });
  assert.equal(w.score, 0);
  assert.deepEqual(w.items[0].expected, 1);
  assert.equal(gradeQuiz(qs, {}).score, 0);
  const pub = publicStep({ id: 's', kind: 'quiz', title: 't', body: '', questions: qs });
  assert.ok(pub.questions!.every((q) => q.correct === undefined && q.explanation === undefined && q.tolerance === undefined));
});

test('задача з даними партії: очікувана відповідь — тим самим калькулятором; бракує даних — видно що саме', () => {
  const t = { calculator: 'seeding_rate', inputs: { targetPlants: 450, expectedLoss: 15 }, bind: { tsw: 'tsw_g', germination: 'declared_germination_pct', purity: 'purity_pct' } as const, output: 'rateKgHa', tolerance_pct: 2 };
  const e = taskExpected(t, { tsw_g: 42, declared_germination_pct: 94, purity_pct: 99 });
  assert.ok(Math.abs(e.value - 238.9) < 0.1, String(e.value));
  assert.equal(checkTaskAnswer(e.value, 239, 2), true);
  assert.equal(checkTaskAnswer(e.value, 230, 2), false);
  assert.deepEqual(taskExpected(t, { tsw_g: 42, declared_germination_pct: null, purity_pct: 99 }).missing, ['germination']);
});

test('критерії оцінювання й відстань до точки огляду', () => {
  assert.equal(validateCriteria([{ id: 'a', text: 'x', points: 60 }, { id: 'b', text: 'y', points: 40 }], 100), null);
  assert.match(validateCriteria([{ id: 'a', text: 'x', points: 60 }], 100)!, /Сума балів/);
  assert.match(validateCriteria([{ id: 'a', text: 'x', points: 50 }, { id: 'a', text: 'y', points: 50 }], 100)!, /повторюються/);
  assert.equal(validateCriteria([], 12), null);
  const d = distanceM({ lat: 49.8, lon: 30.1 }, { lat: 49.8009, lon: 30.1 });
  assert.ok(Math.abs(d - 100) < 1, String(d));
});
