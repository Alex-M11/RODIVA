// Тестовий записувач GeoTIFF (тайловий, як COG): DEFLATE/LZW/без стиснення, предиктор 2, геоприв’язка, EPSG.
import { deflateSync } from 'node:zlib';

export interface TiffSpec {
  width: number;
  height: number;
  tile: number;
  bits: 8 | 16;
  value: (col: number, row: number) => number;
  grid: { x0: number; y0: number; dx: number; dy: number };
  epsg: number;
  compression?: 1 | 5 | 8;
  predictor?: 1 | 2;
  nodata?: number | null;
  bigEndian?: boolean;
}

/** LZW у варіанті TIFF (для перевірки декодера). */
export function lzwEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let nbits = 0;
  let width = 9;
  const emit = (code: number) => {
    acc = (acc << width) | code;
    nbits += width;
    while (nbits >= 8) {
      out.push((acc >> (nbits - 8)) & 0xff);
      nbits -= 8;
    }
    acc &= (1 << nbits) - 1;
  };
  let dict = new Map<string, number>();
  let next = 258;
  const reset = () => {
    dict = new Map();
    for (let i = 0; i < 256; i++) dict.set(String.fromCharCode(i), i);
    next = 258;
    width = 9;
  };
  reset();
  emit(256);
  let w = '';
  for (const b of data) {
    const c = String.fromCharCode(b);
    const wc = w + c;
    if (dict.has(wc)) {
      w = wc;
      continue;
    }
    emit(dict.get(w)!);
    dict.set(wc, next++);
    // ширина коду — як у кодувальнику libtiff (декодер додає запис на крок пізніше)
    if (next >= 1 << width && width < 12) width++;
    if (next >= 4093) {
      emit(256);
      reset();
    }
    w = c;
  }
  if (w) emit(dict.get(w)!);
  emit(257);
  if (nbits > 0) out.push((acc << (8 - nbits)) & 0xff);
  return Uint8Array.from(out);
}

export function makeTiff(spec: TiffSpec): Buffer {
  const le = !spec.bigEndian;
  const bpp = spec.bits / 8;
  const across = Math.ceil(spec.width / spec.tile);
  const down = Math.ceil(spec.height / spec.tile);
  const tiles: Buffer[] = [];
  for (let ty = 0; ty < down; ty++) {
    for (let tx = 0; tx < across; tx++) {
      const raw = Buffer.alloc(spec.tile * spec.tile * bpp);
      const vals = new Array(spec.tile * spec.tile).fill(0);
      for (let r = 0; r < spec.tile; r++) {
        for (let c = 0; c < spec.tile; c++) {
          const col = tx * spec.tile + c;
          const row = ty * spec.tile + r;
          vals[r * spec.tile + c] = col < spec.width && row < spec.height ? spec.value(col, row) : spec.nodata ?? 0;
        }
      }
      if (spec.predictor === 2) {
        for (let r = 0; r < spec.tile; r++) {
          for (let c = spec.tile - 1; c > 0; c--) {
            const i = r * spec.tile + c;
            vals[i] = (vals[i] - vals[i - 1]) & (spec.bits === 16 ? 0xffff : 0xff);
          }
        }
      }
      vals.forEach((v, i) => {
        if (spec.bits === 8) raw[i] = v & 0xff;
        else if (le) raw.writeUInt16LE(v & 0xffff, i * 2);
        else raw.writeUInt16BE(v & 0xffff, i * 2);
      });
      const comp = spec.compression ?? 8;
      tiles.push(comp === 8 ? deflateSync(raw) : comp === 5 ? Buffer.from(lzwEncode(raw)) : raw);
    }
  }

  // Поля IFD: [tag, type, values]
  const nodataStr = spec.nodata === null || spec.nodata === undefined ? null : `${spec.nodata}\0`;
  const geoKeys = [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, spec.epsg];
  type E = [number, number, number[]];
  const tileCount = across * down;
  const entries: E[] = [
    [256, 3, [spec.width]],
    [257, 3, [spec.height]],
    [258, 3, [spec.bits]],
    [259, 3, [spec.compression ?? 8]],
    [262, 3, [1]],
    [277, 3, [1]],
    [284, 3, [1]],
    [317, 3, [spec.predictor ?? 1]],
    [322, 3, [spec.tile]],
    [323, 3, [spec.tile]],
    [324, 4, new Array(tileCount).fill(0)],
    [325, 4, tiles.map((t) => t.length)],
    [339, 3, [1]],
    [33550, 12, [spec.grid.dx, -spec.grid.dy, 0]],
    [33922, 12, [0, 0, 0, spec.grid.x0, spec.grid.y0, 0]],
    [34735, 3, geoKeys]
  ];
  if (nodataStr) entries.push([42113, 2, [...nodataStr].map((ch) => ch.charCodeAt(0))]);
  entries.sort((a, b) => a[0] - b[0]);
  const size: Record<number, number> = { 2: 1, 3: 2, 4: 4, 12: 8 };
  const ifdOffset = 8;
  const ifdSize = 2 + entries.length * 12 + 4;
  let extOffset = ifdOffset + ifdSize;
  const extOffsets = new Map<number, number>();
  for (const [tag, type, vals] of entries) {
    const n = size[type] * vals.length;
    if (n > 4) {
      extOffsets.set(tag, extOffset);
      extOffset += n + (n % 2);
    }
  }
  let dataOffset = extOffset;
  const tileOffsets = tiles.map((t) => {
    const o = dataOffset;
    dataOffset += t.length;
    return o;
  });
  entries.find((e) => e[0] === 324)![2] = tileOffsets;
  const buf = Buffer.alloc(dataOffset);
  const u16 = (v: number, o: number) => (le ? buf.writeUInt16LE(v, o) : buf.writeUInt16BE(v, o));
  const u32 = (v: number, o: number) => (le ? buf.writeUInt32LE(v, o) : buf.writeUInt32BE(v, o));
  const f64 = (v: number, o: number) => (le ? buf.writeDoubleLE(v, o) : buf.writeDoubleBE(v, o));
  buf.write(le ? 'II' : 'MM', 0, 'latin1');
  u16(42, 2);
  u32(ifdOffset, 4);
  u16(entries.length, ifdOffset);
  entries.forEach(([tag, type, vals], i) => {
    const o = ifdOffset + 2 + i * 12;
    u16(tag, o);
    u16(type, o + 2);
    u32(vals.length, o + 4);
    const n = size[type] * vals.length;
    const target = n > 4 ? extOffsets.get(tag)! : o + 8;
    if (n > 4) u32(target, o + 8);
    vals.forEach((v, k) => {
      if (type === 2) buf[target + k] = v;
      else if (type === 3) u16(v, target + k * 2);
      else if (type === 4) u32(v, target + k * 4);
      else f64(v, target + k * 8);
    });
  });
  u32(0, ifdOffset + 2 + entries.length * 12);
  tiles.forEach((t, i) => t.copy(buf, tileOffsets[i]));
  return buf;
}
