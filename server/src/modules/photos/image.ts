// Перевірка й очищення зображень (ТЗ §14.2, §15.3, OWASP ASVS 5.0 V5): лише JPEG/PNG/WebP за
// magic bytes (не за розширенням), розумні розміри, видалення EXIF/XMP/IPTC/коментарів (у т.ч. GPS).
// Перепакування в стандартний формат робить клієнт (canvas → JPEG); сервер не довіряє і перевіряє структуру.

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp';

export interface CleanImage {
  mime: ImageMime;
  data: Buffer;
  width: number;
  height: number;
  removed: string[];
}

export class ImageError extends Error {}

export const MAX_DIMENSION = 12000;
export const MAX_PIXELS = 60_000_000;

export function sniffMime(buf: Buffer): ImageMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function cleanJpeg(buf: Buffer): CleanImage {
  const out: Buffer[] = [buf.subarray(0, 2)];
  const removed: string[] = [];
  let pos = 2;
  let width = 0;
  let height = 0;
  while (pos < buf.length) {
    if (buf[pos] !== 0xff) throw new ImageError('Пошкоджений JPEG');
    let marker = buf[pos + 1];
    while (marker === 0xff) { pos++; marker = buf[pos + 1]; }
    if (marker === 0xd9) { out.push(buf.subarray(pos, pos + 2)); pos += 2; break; }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { out.push(buf.subarray(pos, pos + 2)); pos += 2; continue; }
    if (pos + 4 > buf.length) throw new ImageError('Пошкоджений JPEG');
    const len = buf.readUInt16BE(pos + 2);
    if (len < 2 || pos + 2 + len > buf.length) throw new ImageError('Пошкоджений JPEG');
    const seg = buf.subarray(pos, pos + 2 + len);
    const payload = buf.subarray(pos + 4, pos + 2 + len);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      height = payload.readUInt16BE(1);
      width = payload.readUInt16BE(3);
    }
    if (marker === 0xda) {
      // SOS: далі — стиснені дані до кінця файлу (включно з EOI)
      out.push(buf.subarray(pos));
      pos = buf.length;
      break;
    }
    const isApp = marker >= 0xe0 && marker <= 0xef;
    let keep = true;
    if (marker === 0xfe) { keep = false; removed.push('COM'); }
    else if (isApp) {
      const id = payload.toString('latin1', 0, Math.min(14, payload.length));
      if (marker === 0xe0 && id.startsWith('JFIF')) keep = true;
      else if (marker === 0xe2 && id.startsWith('ICC_PROFILE')) keep = true; // колірний профіль — не персональні дані
      else if (marker === 0xee && id.startsWith('Adobe')) keep = true; // потрібен для правильних кольорів
      else { keep = false; removed.push(`APP${marker - 0xe0}${id.startsWith('Exif') ? ' (EXIF)' : id.startsWith('http') ? ' (XMP)' : ''}`); }
    }
    if (keep) out.push(seg);
    pos += 2 + len;
  }
  if (!width || !height) throw new ImageError('Не вдалося визначити розмір зображення JPEG');
  return { mime: 'image/jpeg', data: Buffer.concat(out), width, height, removed };
}

function cleanPng(buf: Buffer): CleanImage {
  const out: Buffer[] = [buf.subarray(0, 8)];
  const removed: string[] = [];
  let pos = 8;
  let width = 0;
  let height = 0;
  let sawEnd = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || pos + 12 + len > buf.length) throw new ImageError('Пошкоджений PNG');
    const chunk = buf.subarray(pos, pos + 12 + len);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
    }
    if (['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME'].includes(type)) removed.push(type);
    else out.push(chunk);
    pos += 12 + len;
    if (type === 'IEND') { sawEnd = true; break; }
  }
  if (!sawEnd || !width || !height) throw new ImageError('Пошкоджений PNG');
  return { mime: 'image/png', data: Buffer.concat(out), width, height, removed };
}

function cleanWebp(buf: Buffer): CleanImage {
  const removed: string[] = [];
  const chunks: Buffer[] = [];
  let pos = 12;
  let width = 0;
  let height = 0;
  let vp8xIndex = -1;
  const riffEnd = Math.min(buf.length, 8 + buf.readUInt32LE(4));
  while (pos + 8 <= riffEnd) {
    const type = buf.toString('ascii', pos, pos + 4);
    const len = buf.readUInt32LE(pos + 4);
    const padded = len + (len & 1);
    if (pos + 8 + len > buf.length) throw new ImageError('Пошкоджений WebP');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'VP8X') {
      width = 1 + data.readUIntLE(4, 3);
      height = 1 + data.readUIntLE(7, 3);
    } else if (type === 'VP8 ' && !width) {
      width = data.readUInt16LE(6) & 0x3fff;
      height = data.readUInt16LE(8) & 0x3fff;
    } else if (type === 'VP8L' && !width) {
      const b = data.readUInt32LE(1);
      width = (b & 0x3fff) + 1;
      height = ((b >> 14) & 0x3fff) + 1;
    }
    if (type === 'EXIF' || type === 'XMP ') removed.push(type.trim());
    else {
      if (type === 'VP8X') vp8xIndex = chunks.length;
      chunks.push(Buffer.from(buf.subarray(pos, pos + 8 + padded)));
    }
    pos += 8 + padded;
  }
  if (!width || !height) throw new ImageError('Пошкоджений WebP');
  if (vp8xIndex >= 0 && removed.length) {
    const c = chunks[vp8xIndex];
    c[8] = c[8] & ~0x08 & ~0x04; // прапорці EXIF і XMP
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'ascii');
  return { mime: 'image/webp', data: Buffer.concat([header, body]), width, height, removed };
}

export function cleanImage(buf: Buffer, declaredMime?: string): CleanImage {
  const mime = sniffMime(buf);
  if (!mime) throw new ImageError('Підтримуються лише фото JPEG, PNG або WebP');
  if (declaredMime && declaredMime !== mime && !(declaredMime === 'image/jpg' && mime === 'image/jpeg')) {
    throw new ImageError('Тип файлу не відповідає його вмісту');
  }
  const r = mime === 'image/jpeg' ? cleanJpeg(buf) : mime === 'image/png' ? cleanPng(buf) : cleanWebp(buf);
  if (r.width > MAX_DIMENSION || r.height > MAX_DIMENSION || r.width * r.height > MAX_PIXELS) {
    throw new ImageError('Зображення завелике за розміром у пікселях — зменште його');
  }
  return r;
}
