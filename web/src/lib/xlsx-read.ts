// Читання першого аркуша Excel (.xlsx) у браузері без бібліотек: ZIP (STORE або DEFLATE через
// DecompressionStream) + XML аркуша й спільних рядків. Повертає таблицю тексту з номерами рядків як в Excel.

interface ZipEntry {
  name: string;
  method: number;
  size: number;
  offset: number;
}

function entries(buf: Uint8Array): ZipEntry[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Це не файл Excel (.xlsx). Старий формат .xls збережіть як .xlsx або CSV.');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const offset = dv.getUint32(p + 42, true);
    out.push({ name: dec.decode(buf.subarray(p + 46, p + 46 + nameLen)), method, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function read(buf: Uint8Array, e: ZipEntry): Promise<string> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const start = e.offset + 30 + dv.getUint16(e.offset + 26, true) + dv.getUint16(e.offset + 28, true);
  const raw = buf.subarray(start, start + e.size);
  if (e.method === 0) return new TextDecoder().decode(raw);
  if (e.method !== 8) throw new Error('Непідтримуване стиснення у файлі Excel');
  if (typeof DecompressionStream === 'undefined') throw new Error('Цей браузер не читає Excel — збережіть таблицю як CSV (UTF-8)');
  const stream = new Blob([raw.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).text();
}

const xml = (s: string) => new DOMParser().parseFromString(s, 'application/xml');
const all = (n: Document | Element, tag: string) => Array.from(n.getElementsByTagNameNS('*', tag));
const textOf = (n: Element) => all(n, 't').map((t) => t.textContent ?? '').join('');

/** «AB12» → 27 (номер стовпця з 0). */
function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '').toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function readXlsx(file: Blob): Promise<string[][]> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const list = entries(buf);
  const byName = new Map(list.map((e) => [e.name.replace(/^\//, ''), e]));
  const get = async (name: string) => (byName.has(name) ? read(buf, byName.get(name)!) : null);

  // перший аркуш за порядком у книзі (не обов’язково sheet1.xml)
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const wb = await get('xl/workbook.xml');
  const rels = await get('xl/_rels/workbook.xml.rels');
  if (wb && rels) {
    const first = all(xml(wb), 'sheet')[0];
    const rid = first?.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ?? first?.getAttribute('r:id');
    const target = all(xml(rels), 'Relationship').find((r) => r.getAttribute('Id') === rid)?.getAttribute('Target');
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  }
  const sheet = await get(sheetPath);
  if (!sheet) throw new Error('У файлі Excel не знайдено аркуша з даними');
  const ssXml = await get('xl/sharedStrings.xml');
  const shared = ssXml ? all(xml(ssXml), 'si').map(textOf) : [];

  const table: string[][] = [];
  for (const row of all(xml(sheet), 'row')) {
    const r = Number(row.getAttribute('r')) || table.length + 1;
    const cells: string[] = [];
    let next = 0;
    for (const c of all(row, 'c')) {
      const ref = c.getAttribute('r');
      const i = ref ? colIndex(ref) : next;
      next = i + 1;
      const t = c.getAttribute('t');
      const v = all(c, 'v')[0]?.textContent ?? '';
      cells[i] = t === 's' ? (shared[Number(v)] ?? '') : t === 'inlineStr' ? textOf(c) : t === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v;
    }
    table[r - 1] = Array.from(cells, (x) => x ?? '');
  }
  return Array.from(table, (x) => x ?? []);
}
