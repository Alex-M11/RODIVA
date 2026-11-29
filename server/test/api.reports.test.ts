// Звіти (ТЗ §5.15): перелік, «план vs факт», журнал операцій, залишки складу; CSV із захистом від формул,
// XLSX (справжня книга Excel: ZIP + SpreadsheetML), доступ лише до своїх полів.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { login, setup, type TestEnv } from './helpers.js';
import { buildXlsx, excelDate, zipStore } from '../src/modules/reports/xlsx.js';

let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  await env.close();
});

/** Розбір ZIP (STORE/DEFLATE) за центральним каталогом — для перевірки вмісту XLSX. */
function unzip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lName = buf.readUInt16LE(local + 26);
    const lExtra = buf.readUInt16LE(local + 28);
    const data = buf.subarray(local + 30 + lName + lExtra, local + 30 + lName + lExtra + size);
    out[name] = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

test('XLSX-записувач: частини пакета, типи клітинок, без формул, дата Excel', () => {
  assert.equal(excelDate('2026-09-25'), 46290);
  const x = buildXlsx([{ name: 'Звіт/1', preamble: ['Назва'], columns: [{ title: 'Поле' }, { title: 'Площа', type: 'number' }, { title: 'Дата', type: 'date' }], rows: [['=HYPERLINK("x")', 24.5, '2026-09-25'], ['№3 <Біля ставу>', null, null]] }]);
  const files = unzip(x);
  for (const part of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'docProps/core.xml']) assert.ok(files[part], part);
  const sheet = files['xl/worksheets/sheet1.xml'];
  assert.ok(!sheet.includes('<f>'), 'формули не записуються');
  assert.match(sheet, /<c r="A4" t="inlineStr" s="0"><is><t xml:space="preserve">=HYPERLINK\(&quot;x&quot;\)<\/t>/);
  assert.match(sheet, /<c r="B4" s="0"><v>24.5<\/v><\/c>/);
  assert.match(sheet, /<c r="C4" s="2"><v>46290<\/v><\/c>/);
  assert.match(sheet, /№3 &lt;Біля ставу&gt;/);
  assert.match(files['xl/workbook.xml'], /name="Звіт 1"/);
  assert.equal(zipStore([{ name: 'a.txt', data: Buffer.from('hi') }]).readUInt32LE(0), 0x04034b50);
});

test('звіти: перелік, журнал операцій, склад; CSV і XLSX; доступ до своїх полів', async () => {
  const a = await login(env.base, 'agronomist@rodiva.local');
  const list = await a.get('/api/v1/reports');
  assert.deepEqual(list.body.items.map((r: any) => r.id), ['plan-vs-fact', 'operations', 'stock']);
  const ops = await a.get('/api/v1/reports/operations');
  assert.equal(ops.status, 200, ops.text);
  assert.ok(ops.body.items.length > 0);
  assert.ok(ops.body.items.some((r: any) => r.type_title === 'Посів'), JSON.stringify(ops.body.items[0]));
  assert.match(ops.body.items[0].date, /^\d{4}-\d{2}-\d{2}$/);
  const stock = await a.get('/api/v1/reports/stock');
  assert.ok(stock.body.items.length > 0 && stock.body.items.every((r: any) => r.balance > 0));
  assert.ok(!JSON.stringify(stock.body).includes('@rodiva.local')); // без персональних даних

  const xlsx = await a.req('GET', '/api/v1/reports/operations?format=xlsx');
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(xlsx.headers.get('content-disposition') ?? '', /rodiva-operations-\d{4}-\d{2}-\d{2}\.xlsx/);
  const raw = Buffer.from(await (await fetch(`${env.base}/api/v1/reports/operations?format=xlsx`, { headers: { Cookie: a.cookie } })).arrayBuffer());
  const sheet = unzip(raw)['xl/worksheets/sheet1.xml'];
  assert.match(sheet, /Журнал операцій/);
  const csvRaw = Buffer.from(await (await fetch(`${env.base}/api/v1/reports/plan-vs-fact?format=csv`, { headers: { Cookie: a.cookie } })).arrayBuffer());
  assert.deepEqual([...csvRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf]); // BOM для Excel
  assert.match(csvRaw.subarray(3).toString('utf8'), /^Поле;Площа, га;/);
  assert.equal((await a.get('/api/v1/reports/plan-vs-fact?format=pdf')).status, 400);
  assert.equal((await a.get('/api/v1/reports/unknown')).status, 404);

  // студентка 2 бачить у журналі операцій лише своє поле
  const s2 = await login(env.base, 'student2@rodiva.local');
  const mine = (await s2.get('/api/v1/reports/operations')).body.items;
  assert.ok(mine.every((r: any) => r.field_name.startsWith('№1')), JSON.stringify(mine.map((r: any) => r.field_name)));
});
