// Автономна версія: Buffer для браузера — підмножина API Node.js, яку використовує серверний код RODIVA
// (рядки utf8/hex/base64/base64url/latin1, concat, зрізи-представлення, читання/запис цілих чисел).

type Enc = 'utf8' | 'utf-8' | 'hex' | 'base64' | 'base64url' | 'ascii' | 'latin1' | 'binary' | 'ucs2' | 'utf16le';

const te = new TextEncoder();
const td = new TextDecoder('utf-8');

function normEnc(enc?: string): Enc {
  const e = (enc ?? 'utf8').toLowerCase();
  if (e === 'utf-8') return 'utf8';
  return e as Enc;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_REV = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  t['-'.charCodeAt(0)] = 62;
  t['_'.charCodeAt(0)] = 63;
  return t;
})();

function encodeBase64(b: Uint8Array, url: boolean): string {
  let out = '';
  const n = b.length;
  let i = 0;
  const parts: string[] = [];
  for (; i + 2 < n; i += 3) {
    const v = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
    out += B64[(v >> 18) & 63] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63];
    if (out.length > 8192) {
      parts.push(out);
      out = '';
    }
  }
  if (i < n) {
    const v = (b[i] << 16) | ((i + 1 < n ? b[i + 1] : 0) << 8);
    out += B64[(v >> 18) & 63] + B64[(v >> 12) & 63] + (i + 1 < n ? B64[(v >> 6) & 63] : '=') + '=';
  }
  parts.push(out);
  let s = parts.join('');
  if (url) s = s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return s;
}

function decodeBase64(s: string): Uint8Array {
  const clean = s.replace(/[^A-Za-z0-9+/\-_]/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64_REV[clean.charCodeAt(i)];
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

function decodeHex(s: string): Uint8Array {
  const n = Math.floor(s.length / 2);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = parseInt(s.substr(i * 2, 2), 16);
    if (Number.isNaN(v)) return out.subarray(0, i);
    out[i] = v;
  }
  return out;
}

function stringToBytes(s: string, enc?: string): Uint8Array {
  switch (normEnc(enc)) {
    case 'hex':
      return decodeHex(s);
    case 'base64':
    case 'base64url':
      return decodeBase64(s);
    case 'ascii':
    case 'latin1':
    case 'binary': {
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
      return out;
    }
    case 'ucs2':
    case 'utf16le': {
      const out = new Uint8Array(s.length * 2);
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        out[i * 2] = c & 0xff;
        out[i * 2 + 1] = c >> 8;
      }
      return out;
    }
    default:
      return te.encode(s);
  }
}

function bytesToString(b: Uint8Array, enc?: string): string {
  switch (normEnc(enc)) {
    case 'hex': {
      let s = '';
      for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
      return s;
    }
    case 'base64':
      return encodeBase64(b, false);
    case 'base64url':
      return encodeBase64(b, true);
    case 'ascii': {
      let s = '';
      for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i] & 0x7f);
      return s;
    }
    case 'latin1':
    case 'binary': {
      let s = '';
      for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, Array.from(b.subarray(i, i + 8192)));
      return s;
    }
    case 'ucs2':
    case 'utf16le': {
      let s = '';
      for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8));
      return s;
    }
    default:
      return td.decode(b);
  }
}

export class Buffer extends Uint8Array {
  static from(value: unknown, encOrOffset?: unknown, length?: number): Buffer {
    if (typeof value === 'string') return Buffer.wrap(stringToBytes(value, encOrOffset as string | undefined));
    if (value instanceof ArrayBuffer) {
      const off = typeof encOrOffset === 'number' ? encOrOffset : 0;
      return new Buffer(value, off, length ?? value.byteLength - off);
    }
    if (ArrayBuffer.isView(value)) {
      const v = value as ArrayBufferView;
      const copy = new Buffer(v.byteLength);
      copy.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      return copy;
    }
    if (Array.isArray(value)) {
      const b = new Buffer(value.length);
      for (let i = 0; i < value.length; i++) b[i] = Number(value[i]) & 0xff;
      return b;
    }
    if (value && typeof value === 'object' && (value as { type?: string }).type === 'Buffer' && Array.isArray((value as { data?: unknown }).data)) {
      return Buffer.from((value as { data: number[] }).data);
    }
    throw new TypeError('Buffer.from: непідтримуваний тип значення');
  }

  /** Обгортка без копіювання. */
  static wrap(u: Uint8Array): Buffer {
    return new Buffer(u.buffer as ArrayBuffer, u.byteOffset, u.byteLength);
  }

  static alloc(size: number, fill?: number | string, enc?: string): Buffer {
    const b = new Buffer(size);
    if (fill !== undefined && fill !== 0) b.fill(fill as never, 0, size, enc);
    return b;
  }

  static allocUnsafe(size: number): Buffer {
    return new Buffer(size);
  }

  static isBuffer(v: unknown): v is Buffer {
    return v instanceof Buffer;
  }

  static isEncoding(enc: string): boolean {
    return ['utf8', 'utf-8', 'hex', 'base64', 'base64url', 'ascii', 'latin1', 'binary', 'ucs2', 'utf16le'].includes(String(enc).toLowerCase());
  }

  static byteLength(v: unknown, enc?: string): number {
    if (typeof v === 'string') return stringToBytes(v, enc).length;
    if (ArrayBuffer.isView(v)) return v.byteLength;
    if (v instanceof ArrayBuffer) return v.byteLength;
    return 0;
  }

  static concat(list: readonly Uint8Array[], total?: number): Buffer {
    const len = total ?? list.reduce((s, b) => s + b.length, 0);
    const out = new Buffer(len);
    let o = 0;
    for (const b of list) {
      if (o >= len) break;
      const part = b.length > len - o ? b.subarray(0, len - o) : b;
      out.set(part, o);
      o += part.length;
    }
    return out;
  }

  static compare(a: Uint8Array, b: Uint8Array): number {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }

  override toString(enc?: string, start = 0, end = this.length): string {
    return bytesToString(this.subarray(start, end), enc);
  }

  toJSON(): { type: 'Buffer'; data: number[] } {
    return { type: 'Buffer', data: Array.from(this) };
  }

  equals(other: Uint8Array): boolean {
    return Buffer.compare(this, other) === 0;
  }

  compare(other: Uint8Array): number {
    return Buffer.compare(this, other);
  }

  override subarray(start?: number, end?: number): Buffer {
    // конструктор-«вид» (species) — Buffer, тож результат уже Buffer
    return Uint8Array.prototype.subarray.call(this, start, end) as Buffer;
  }

  /** Як у Node: зріз — представлення тих самих байтів, не копія. */
  override slice(start?: number, end?: number): Buffer {
    return this.subarray(start, end);
  }

  copy(target: Uint8Array, targetStart = 0, sourceStart = 0, sourceEnd = this.length): number {
    const src = this.subarray(sourceStart, Math.min(sourceEnd, sourceStart + (target.length - targetStart)));
    target.set(src, targetStart);
    return src.length;
  }

  override fill(value: number | string | Uint8Array, start = 0, end = this.length, enc?: string): this {
    if (typeof value === 'number') {
      Uint8Array.prototype.fill.call(this, value & 0xff, start, end);
      return this;
    }
    const bytes = typeof value === 'string' ? stringToBytes(value, enc) : value;
    if (!bytes.length) {
      Uint8Array.prototype.fill.call(this, 0, start, end);
      return this;
    }
    for (let i = start, j = 0; i < end; i++, j = (j + 1) % bytes.length) this[i] = bytes[j];
    return this;
  }

  write(str: string, offset = 0, lengthOrEnc?: number | string, enc?: string): number {
    const e = typeof lengthOrEnc === 'string' ? lengthOrEnc : enc;
    const bytes = stringToBytes(str, e);
    const max = typeof lengthOrEnc === 'number' ? lengthOrEnc : this.length - offset;
    const n = Math.min(bytes.length, max, this.length - offset);
    this.set(bytes.subarray(0, n), offset);
    return n;
  }

  override indexOf(value: number | string | Uint8Array, from = 0, enc?: string): number {
    if (typeof value === 'number') return Uint8Array.prototype.indexOf.call(this, value & 0xff, from);
    const needle = typeof value === 'string' ? stringToBytes(value, enc) : value;
    if (!needle.length) return Math.min(from, this.length);
    outer: for (let i = Math.max(0, from); i <= this.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (this[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  override includes(value: number | string | Uint8Array, from = 0, enc?: string): boolean {
    return this.indexOf(value, from, enc) !== -1;
  }

  private dv(): DataView {
    return new DataView(this.buffer, this.byteOffset, this.byteLength);
  }

  readUInt8(o = 0): number { return this[o]; }
  readInt8(o = 0): number { return this.dv().getInt8(o); }
  readUInt16BE(o = 0): number { return this.dv().getUint16(o, false); }
  readUInt16LE(o = 0): number { return this.dv().getUint16(o, true); }
  readInt16BE(o = 0): number { return this.dv().getInt16(o, false); }
  readInt16LE(o = 0): number { return this.dv().getInt16(o, true); }
  readUInt32BE(o = 0): number { return this.dv().getUint32(o, false); }
  readUInt32LE(o = 0): number { return this.dv().getUint32(o, true); }
  readInt32BE(o = 0): number { return this.dv().getInt32(o, false); }
  readInt32LE(o = 0): number { return this.dv().getInt32(o, true); }
  readFloatBE(o = 0): number { return this.dv().getFloat32(o, false); }
  readFloatLE(o = 0): number { return this.dv().getFloat32(o, true); }
  readDoubleBE(o = 0): number { return this.dv().getFloat64(o, false); }
  readDoubleLE(o = 0): number { return this.dv().getFloat64(o, true); }

  writeUInt8(v: number, o = 0): number { this[o] = v & 0xff; return o + 1; }
  writeInt8(v: number, o = 0): number { this.dv().setInt8(o, v); return o + 1; }
  writeUInt16BE(v: number, o = 0): number { this.dv().setUint16(o, v, false); return o + 2; }
  writeUInt16LE(v: number, o = 0): number { this.dv().setUint16(o, v, true); return o + 2; }
  writeInt16BE(v: number, o = 0): number { this.dv().setInt16(o, v, false); return o + 2; }
  writeInt16LE(v: number, o = 0): number { this.dv().setInt16(o, v, true); return o + 2; }
  writeUInt32BE(v: number, o = 0): number { this.dv().setUint32(o, v >>> 0, false); return o + 4; }
  writeUInt32LE(v: number, o = 0): number { this.dv().setUint32(o, v >>> 0, true); return o + 4; }
  writeInt32BE(v: number, o = 0): number { this.dv().setInt32(o, v | 0, false); return o + 4; }
  writeInt32LE(v: number, o = 0): number { this.dv().setInt32(o, v | 0, true); return o + 4; }
  writeFloatBE(v: number, o = 0): number { this.dv().setFloat32(o, v, false); return o + 4; }
  writeDoubleBE(v: number, o = 0): number { this.dv().setFloat64(o, v, false); return o + 8; }
}

// Псевдоніми з малою літерою (Node ≥ 14.9)
{
  const P = Buffer.prototype as unknown as Record<string, unknown>;
  for (const k of Object.getOwnPropertyNames(P)) {
    const m = /^(read|write)UInt(\d+.*)$/.exec(k);
    if (m) P[`${m[1]}Uint${m[2]}`] = P[k];
  }
}

/** Перетворити Uint8Array (наприклад, після IndexedDB) на Buffer без копіювання. */
export function asBuffer(u: Uint8Array): Buffer {
  return u instanceof Buffer ? u : Buffer.wrap(u);
}

export default { Buffer };
