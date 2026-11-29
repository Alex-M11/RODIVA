// QR-генератор: версія за обсягом, шаблони пошуку, інформація про формат з коректним кодом БЧХ,
// SVG без зовнішніх ресурсів. Повну розпізнаваність перевірено декодером OpenCV під час розробки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeQr, qrSvg } from '../src/qr.js';

function formatBits(m: boolean[][]): number {
  let v = 0;
  const cells: Array<[number, number]> = [];
  for (let i = 0; i <= 5; i++) cells.push([8, i]);
  cells.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) cells.push([14 - i, 8]);
  cells.forEach(([x, y], i) => { if (m[y][x]) v |= 1 << i; });
  return v;
}

test('QR: версія й рівень корекції, пошукові шаблони, формат з кодом БЧХ', () => {
  const q = makeQr('https://rodiva.example/fields/0b8f4e1c-3a2d-4c5e-9f00-123456789abc', 'M');
  assert.equal(q.version, 5);
  assert.equal(q.size, 37);
  // пошуковий шаблон 7 × 7 у трьох кутах: рамка й центр 3 × 3
  for (const [ox, oy] of [[0, 0], [q.size - 7, 0], [0, q.size - 7]]) {
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
      assert.equal(q.modules[oy + y][ox + x], d !== 2, `${ox},${oy}: ${x},${y}`);
    }
  }
  // інформація про формат: після зняття маски 0x5412 — 5 біт даних і 10 біт БЧХ без залишку
  const raw = formatBits(q.modules) ^ 0x5412;
  let rem = raw;
  for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  assert.equal(rem, 0);
  assert.equal(raw >> 13, 0); // рівень M = 00
  assert.equal((raw >> 10) & 7, q.mask);
  assert.equal(makeQr('A', 'H').version, 1);
  assert.equal(makeQr('Ж'.repeat(200), 'L').version, 13); // 400 байтів UTF-8
  assert.throws(() => makeQr('x'.repeat(3000), 'H'), /Забагато/);
  const svg = qrSvg('test', { title: 'Поле <№3>' });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.ok(!svg.includes('<№3>'));
});
