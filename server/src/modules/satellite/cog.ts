// Читання Cloud-Optimized GeoTIFF частинами (HTTP Range) без сторонніх бібліотек: заголовок TIFF/BigTIFF,
// перший IFD (повна роздільність), тайли з DEFLATE/LZW і предиктором, геоприв’язка й EPSG.
// Завантажуються лише тайли, що перетинають поле, — не весь знімок (ТЗ §11.3, ризик «обсяг супутникових даних»).
import { inflate } from 'node:zlib';
import { isPublicHttpsUrl } from '../../http/safe-url.js';
import type { GeoGrid } from '../../../../shared/src/satellite.js';

export interface RangeSource {
  url: string;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export class CogError extends Error {}

export interface HttpSourceOptions {
  timeoutMs?: number;
  /** розмір першого запиту (заголовок і IFD COG зазвичай на початку файлу) */
  headerBytes?: number;
  /** лічильник завантажених байтів (для журналу) */
  stats?: { bytes: number; requests: number };
}

/** Джерело з HTTP Range-запитами; перший блок кешується (заголовок, IFD, масиви зміщень тайлів). */
export function httpRangeSource(url: string, opts: HttpSourceOptions = {}): RangeSource {
  const headerBytes = opts.headerBytes ?? 65536;
  let head: Promise<Uint8Array> | null = null;
  // адресу знімка дає зовнішній каталог STAC — лише https на загальнодоступний сервер (захист від SSRF)
  const localTest = process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url);
  if (!isPublicHttpsUrl(url) && !localTest) throw new CogError('Недозволена адреса знімка');
  const fetchRange = async (offset: number, length: number): Promise<Uint8Array> => {
    const r = await fetch(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
    if (r.status !== 206 && r.status !== 200) throw new CogError(`Знімок недоступний (HTTP ${r.status})`);
    const len = Number(r.headers.get('content-length') ?? 0);
    if (r.status === 200 && len > 64 * 1024 * 1024) throw new CogError('Сервер знімків не підтримує читання частинами');
    let buf = new Uint8Array(await r.arrayBuffer());
    if (r.status === 200) buf = buf.subarray(offset, offset + length);
    if (opts.stats) {
      opts.stats.bytes += buf.length;
      opts.stats.requests++;
    }
    return buf;
  };
  return {
    url,
    async read(offset, length) {
      if (offset + length <= headerBytes) {
        head ??= fetchRange(0, headerBytes).catch((e) => {
          head = null;
          throw e;
        });
        const h = await head;
        if (offset + length <= h.length) return h.subarray(offset, offset + length);
      }
      return fetchRange(offset, length);
    }
  };
}

/** Джерело з байтів у пам’яті (тести). */
export function bytesSource(bytes: Uint8Array, url = 'memory:'): RangeSource {
  return {
    url,
    async read(offset, length) {
      if (offset + length > bytes.length) throw new CogError('Читання за межами файлу');
      return bytes.subarray(offset, offset + length);
    }
  };
}

// ── розпаковування ───────────────────────────────────────────────────────────
function inflateAsync(data: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => inflate(data, (err, out) => (err ? reject(new CogError(`Пошкоджений тайл знімка: ${err.message}`)) : resolve(out))));
}

/** LZW у варіанті TIFF (MSB-first, коди 9–12 біт, рання зміна ширини). */
export function lzwDecode(input: Uint8Array): Uint8Array {
  const out: number[] = [];
  let dict: number[][] = [];
  const reset = () => {
    dict = [];
    for (let i = 0; i < 256; i++) dict.push([i]);
    dict.push([], []); // 256 Clear, 257 EOI
  };
  reset();
  let width = 9;
  let bitPos = 0;
  let prev: number[] | null = null;
  const readCode = (): number => {
    let code = 0;
    for (let i = 0; i < width; i++) {
      const byte = input[bitPos >> 3];
      if (byte === undefined) return 257;
      code = (code << 1) | ((byte >> (7 - (bitPos & 7))) & 1);
      bitPos++;
    }
    return code;
  };
  for (;;) {
    const code = readCode();
    if (code === 257) break;
    if (code === 256) {
      reset();
      width = 9;
      prev = null;
      continue;
    }
    let entry: number[];
    if (code < dict.length) entry = dict[code];
    else if (prev && code === dict.length) entry = [...prev, prev[0]];
    else throw new CogError('Пошкоджені дані LZW');
    for (const b of entry) out.push(b);
    if (prev) dict.push([...prev, entry[0]]);
    prev = entry;
    if (dict.length + 1 >= 1 << width && width < 12) width++;
  }
  return Uint8Array.from(out);
}

// ── структура TIFF ──────────────────────────────────────────────────────────
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8 };

interface Entry {
  tag: number;
  type: number;
  count: number;
  /** зміщення значення у файлі або null, якщо значення вбудоване */
  offset: number | null;
  inline: Uint8Array;
}

export interface TiffInfo {
  width: number;
  height: number;
  bitsPerSample: number;
  sampleFormat: number;
  samplesPerPixel: number;
  compression: number;
  predictor: number;
  tileWidth: number;
  tileHeight: number;
  tiled: boolean;
  offsets: number[];
  byteCounts: number[];
  rowsPerStrip: number;
  nodata: number | null;
  grid: GeoGrid | null;
  epsg: number | null;
  littleEndian: boolean;
}

export class GeoTiff {
  private tileCache = new Map<number, Promise<ArrayLike<number> | null>>();
  constructor(private src: RangeSource, public info: TiffInfo) {}

  static async open(src: RangeSource): Promise<GeoTiff> {
    return new GeoTiff(src, await readInfo(src));
  }

  get url(): string {
    return this.src.url;
  }

  private decodeTile(index: number): Promise<ArrayLike<number> | null> {
    let p = this.tileCache.get(index);
    if (!p) {
      p = this.loadTile(index);
      this.tileCache.set(index, p);
    }
    return p;
  }

  private async loadTile(index: number): Promise<ArrayLike<number> | null> {
    const { info } = this;
    const off = info.offsets[index];
    const cnt = info.byteCounts[index];
    if (off === undefined || cnt === undefined) throw new CogError('Тайл поза межами знімка');
    if (!cnt) return null; // «розріджений» тайл — без даних
    const raw = await this.src.read(off, cnt);
    let data: Uint8Array;
    if (info.compression === 1) data = raw;
    else if (info.compression === 8 || info.compression === 32946) data = await inflateAsync(raw);
    else if (info.compression === 5) data = lzwDecode(raw);
    else throw new CogError(`Непідтримуване стиснення TIFF (${info.compression})`);
    const w = info.tiled ? info.tileWidth : info.width;
    const h = info.tiled ? info.tileHeight : Math.min(info.rowsPerStrip, info.height - index * info.rowsPerStrip);
    return toSamples(data, w, h, info);
  }

  /** Вікно повної роздільності: значення першого каналу, рядок за рядком (поза растром — nodata/0). */
  async readWindow(col0: number, row0: number, width: number, height: number): Promise<Float64Array | Uint16Array | Uint8Array> {
    const { info } = this;
    const out = info.bitsPerSample === 8 && info.sampleFormat === 1 ? new Uint8Array(width * height) : info.bitsPerSample === 16 && info.sampleFormat === 1 ? new Uint16Array(width * height) : new Float64Array(width * height);
    if (info.nodata !== null && info.nodata !== 0) out.fill(info.nodata as never);
    const tw = info.tiled ? info.tileWidth : info.width;
    const th = info.tiled ? info.tileHeight : info.rowsPerStrip;
    const across = Math.ceil(info.width / tw);
    const tx0 = Math.max(0, Math.floor(col0 / tw));
    const tx1 = Math.min(across - 1, Math.floor((col0 + width - 1) / tw));
    const ty0 = Math.max(0, Math.floor(row0 / th));
    const ty1 = Math.min(Math.ceil(info.height / th) - 1, Math.floor((row0 + height - 1) / th));
    const jobs: Array<Promise<void>> = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const index = info.tiled ? ty * across + tx : ty;
        jobs.push(
          this.decodeTile(index).then((tile) => {
            if (!tile) return;
            const spp = info.samplesPerPixel;
            for (let r = Math.max(row0, ty * th); r < Math.min(row0 + height, (ty + 1) * th, info.height); r++) {
              for (let c = Math.max(col0, tx * tw); c < Math.min(col0 + width, (tx + 1) * tw, info.width); c++) {
                out[(r - row0) * width + (c - col0)] = tile[((r - ty * th) * tw + (c - tx * tw)) * spp];
              }
            }
          })
        );
      }
    }
    // обмежуємо кількість одночасних запитів не тут, а кількістю тайлів поля (зазвичай 1–4)
    await Promise.all(jobs);
    return out;
  }
}

function toSamples(data: Uint8Array, w: number, h: number, info: TiffInfo): ArrayLike<number> {
  const spp = info.samplesPerPixel;
  const n = w * h * spp;
  const bytes = info.bitsPerSample / 8;
  if (data.length < n * bytes) throw new CogError('Тайл знімка коротший, ніж очікувалось');
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const le = info.littleEndian;
  let out: Uint8Array | Uint16Array | Int16Array | Uint32Array | Int32Array | Float32Array | Float64Array;
  if (info.sampleFormat === 3) {
    if (info.predictor === 3) throw new CogError('Предиктор із рухомою комою не підтримується');
    out = bytes === 4 ? new Float32Array(n) : new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = bytes === 4 ? dv.getFloat32(i * 4, le) : dv.getFloat64(i * 8, le);
    return out;
  }
  const signed = info.sampleFormat === 2;
  if (bytes === 1) out = signed ? Int8Array.from(data.subarray(0, n), (x) => (x << 24) >> 24) as unknown as Uint8Array : data.slice(0, n);
  else if (bytes === 2) {
    out = signed ? new Int16Array(n) : new Uint16Array(n);
    for (let i = 0; i < n; i++) out[i] = signed ? dv.getInt16(i * 2, le) : dv.getUint16(i * 2, le);
  } else if (bytes === 4) {
    out = signed ? new Int32Array(n) : new Uint32Array(n);
    for (let i = 0; i < n; i++) out[i] = signed ? dv.getInt32(i * 4, le) : dv.getUint32(i * 4, le);
  } else throw new CogError(`Непідтримувана розрядність TIFF (${info.bitsPerSample})`);
  if (info.predictor === 2) {
    // горизонтальне диференціювання: значення = попереднє (того ж каналу) + різниця
    for (let r = 0; r < h; r++) {
      const base = r * w * spp;
      for (let i = spp; i < w * spp; i++) out[base + i] = out[base + i] + out[base + i - spp];
    }
  }
  return out;
}

async function readInfo(src: RangeSource): Promise<TiffInfo> {
  const hdr = await src.read(0, 16);
  const order = String.fromCharCode(hdr[0], hdr[1]);
  if (order !== 'II' && order !== 'MM') throw new CogError('Файл знімка не є TIFF');
  const le = order === 'II';
  const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  const magic = dv.getUint16(2, le);
  const big = magic === 43;
  if (magic !== 42 && !big) throw new CogError('Файл знімка не є TIFF');
  const u64 = (d: DataView, o: number) => Number(d.getBigUint64(o, le));
  const ifdOffset = big ? u64(dv, 8) : dv.getUint32(4, le);

  const countBytes = big ? 8 : 2;
  const cntBuf = await src.read(ifdOffset, countBytes);
  const cdv = new DataView(cntBuf.buffer, cntBuf.byteOffset, cntBuf.byteLength);
  const nEntries = big ? u64(cdv, 0) : cdv.getUint16(0, le);
  const entrySize = big ? 20 : 12;
  const eb = await src.read(ifdOffset + countBytes, nEntries * entrySize);
  const edv = new DataView(eb.buffer, eb.byteOffset, eb.byteLength);
  const entries = new Map<number, Entry>();
  for (let i = 0; i < nEntries; i++) {
    const o = i * entrySize;
    const tag = edv.getUint16(o, le);
    const type = edv.getUint16(o + 2, le);
    const count = big ? u64(edv, o + 4) : edv.getUint32(o + 4, le);
    const size = (TYPE_SIZE[type] ?? 1) * count;
    const inlineCap = big ? 8 : 4;
    const valOff = o + (big ? 12 : 8);
    entries.set(tag, {
      tag,
      type,
      count,
      offset: size > inlineCap ? (big ? u64(edv, valOff) : edv.getUint32(valOff, le)) : null,
      inline: eb.subarray(valOff, valOff + inlineCap)
    });
  }

  const values = async (tag: number): Promise<number[] | null> => {
    const e = entries.get(tag);
    if (!e) return null;
    const size = TYPE_SIZE[e.type] ?? 1;
    const bytes = e.offset === null ? e.inline : await src.read(e.offset, size * e.count);
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out: number[] = [];
    for (let i = 0; i < e.count; i++) {
      const o = i * size;
      switch (e.type) {
        case 1: case 2: case 7: out.push(d.getUint8(o)); break;
        case 6: out.push(d.getInt8(o)); break;
        case 3: out.push(d.getUint16(o, le)); break;
        case 8: out.push(d.getInt16(o, le)); break;
        case 4: out.push(d.getUint32(o, le)); break;
        case 9: out.push(d.getInt32(o, le)); break;
        case 5: out.push(d.getUint32(o, le) / d.getUint32(o + 4, le)); break;
        case 10: out.push(d.getInt32(o, le) / d.getInt32(o + 4, le)); break;
        case 11: out.push(d.getFloat32(o, le)); break;
        case 12: out.push(d.getFloat64(o, le)); break;
        case 16: case 18: out.push(Number(d.getBigUint64(o, le))); break;
        case 17: out.push(Number(d.getBigInt64(o, le))); break;
        default: throw new CogError(`Невідомий тип поля TIFF (${e.type})`);
      }
    }
    return out;
  };
  const one = async (tag: number, d: number): Promise<number> => (await values(tag))?.[0] ?? d;
  const ascii = async (tag: number): Promise<string | null> => {
    const v = await values(tag);
    return v ? String.fromCharCode(...v).replace(/\0+$/, '') : null;
  };

  const width = await one(256, 0);
  const height = await one(257, 0);
  const tiled = entries.has(322);
  const info: TiffInfo = {
    width,
    height,
    bitsPerSample: await one(258, 1),
    sampleFormat: await one(339, 1),
    samplesPerPixel: await one(277, 1),
    compression: await one(259, 1),
    predictor: await one(317, 1),
    tileWidth: tiled ? await one(322, 0) : width,
    tileHeight: tiled ? await one(323, 0) : height,
    tiled,
    offsets: (await values(tiled ? 324 : 273)) ?? [],
    byteCounts: (await values(tiled ? 325 : 279)) ?? [],
    rowsPerStrip: await one(278, height),
    nodata: null,
    grid: null,
    epsg: null,
    littleEndian: le
  };
  if (!width || !height || !info.offsets.length) throw new CogError('Неповний заголовок TIFF');
  if (await one(284, 1) !== 1 && info.samplesPerPixel > 1) throw new CogError('Роздільні площини каналів TIFF не підтримуються');
  const nd = await ascii(42113);
  if (nd !== null && nd.trim() !== '' && Number.isFinite(Number(nd))) info.nodata = Number(nd);

  const scale = await values(33550);
  const tie = await values(33922);
  const mt = await values(34264);
  if (scale && tie && tie.length >= 6) {
    info.grid = { x0: tie[3] - tie[0] * scale[0], y0: tie[4] + tie[1] * scale[1], dx: scale[0], dy: -scale[1] };
  } else if (mt && mt.length >= 16 && mt[1] === 0 && mt[4] === 0) {
    info.grid = { x0: mt[3], y0: mt[7], dx: mt[0], dy: mt[5] };
  }
  const keys = await values(34735);
  if (keys && keys.length >= 4) {
    for (let i = 4; i + 3 < keys.length; i += 4) {
      const [id, loc, , val] = keys.slice(i, i + 4);
      if ((id === 3072 || id === 2048) && loc === 0 && val !== 32767) info.epsg = id === 3072 ? val : info.epsg ?? val;
    }
  }
  return info;
}
