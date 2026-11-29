// Автономна версія: node:crypto для браузера — SHA-256 і HMAC-SHA256 (синхронно, як у Node), випадкові
// байти/UUID з crypto.getRandomValues, порівняння за сталий час. Решта (ECDH, підписи) — недоступна.
import { Buffer } from './buffer.js';

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

class Sha256 {
  private h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  private buf = new Uint8Array(64);
  private bufLen = 0;
  private total = 0;
  private w = new Uint32Array(64);

  update(data: Uint8Array): this {
    let i = 0;
    this.total += data.length;
    if (this.bufLen) {
      const take = Math.min(64 - this.bufLen, data.length);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take;
      i = take;
      if (this.bufLen === 64) {
        this.block(this.buf, 0);
        this.bufLen = 0;
      }
    }
    for (; i + 64 <= data.length; i += 64) this.block(data, i);
    if (i < data.length) {
      this.buf.set(data.subarray(i), 0);
      this.bufLen = data.length - i;
    }
    return this;
  }

  private block(d: Uint8Array, o: number): void {
    const w = this.w;
    for (let t = 0; t < 16; t++) w[t] = (d[o + t * 4] << 24) | (d[o + t * 4 + 1] << 16) | (d[o + t * 4 + 2] << 8) | d[o + t * 4 + 3];
    for (let t = 16; t < 64; t++) {
      const a = w[t - 15];
      const b = w[t - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    const h = this.h;
    let a = h[0], b = h[1], c = h[2], dd = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let t = 0; t < 64; t++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[t] + w[t]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (dd + t1) | 0; dd = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + dd) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }

  digest(): Uint8Array {
    const bitLen = this.total * 8;
    const pad = new Uint8Array(((this.bufLen < 56 ? 56 : 120) - this.bufLen) + 8);
    pad[0] = 0x80;
    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen >>> 0;
    const n = pad.length;
    pad[n - 8] = hi >>> 24; pad[n - 7] = hi >>> 16; pad[n - 6] = hi >>> 8; pad[n - 5] = hi;
    pad[n - 4] = lo >>> 24; pad[n - 3] = lo >>> 16; pad[n - 2] = lo >>> 8; pad[n - 1] = lo;
    this.update(pad);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = this.h[i] >>> 24;
      out[i * 4 + 1] = this.h[i] >>> 16;
      out[i * 4 + 2] = this.h[i] >>> 8;
      out[i * 4 + 3] = this.h[i];
    }
    return out;
  }
}

type Data = string | Uint8Array | ArrayBufferView;

function toBytes(d: Data, enc?: string): Uint8Array {
  if (typeof d === 'string') return Buffer.from(d, enc);
  if (d instanceof Uint8Array) return d;
  return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
}

function out(bytes: Uint8Array, enc?: string): Buffer | string {
  const b = Buffer.wrap(bytes);
  return enc ? b.toString(enc) : b;
}

function unsupported(name: string): never {
  throw new Error(`${name} недоступне в автономній версії RODIVA`);
}

export function sha256(data: Uint8Array): Uint8Array {
  return new Sha256().update(data).digest();
}

class Hash {
  private h = new Sha256();
  constructor(alg: string) {
    if (alg.toLowerCase() !== 'sha256') unsupported(`Алгоритм ${alg}`);
  }
  update(d: Data, enc?: string): this {
    this.h.update(toBytes(d, enc));
    return this;
  }
  digest(): Buffer;
  digest(enc: string): string;
  digest(enc?: string): Buffer | string {
    return out(this.h.digest(), enc);
  }
}

class Hmac {
  private inner = new Sha256();
  private outerKey: Uint8Array;
  constructor(alg: string, key: Data) {
    if (alg.toLowerCase() !== 'sha256') unsupported(`Алгоритм ${alg}`);
    let k = toBytes(key);
    if (k.length > 64) k = sha256(k);
    const block = new Uint8Array(64);
    block.set(k);
    const ipad = block.map((x) => x ^ 0x36);
    this.outerKey = block.map((x) => x ^ 0x5c);
    this.inner.update(ipad);
  }
  update(d: Data, enc?: string): this {
    this.inner.update(toBytes(d, enc));
    return this;
  }
  digest(): Buffer;
  digest(enc: string): string;
  digest(enc?: string): Buffer | string {
    const ih = this.inner.digest();
    return out(new Sha256().update(this.outerKey).update(ih).digest(), enc);
  }
}

export function createHash(alg: string): Hash {
  return new Hash(alg);
}

export function createHmac(alg: string, key: Data): Hmac {
  return new Hmac(alg, key);
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const h = new Hmac('sha256', key).update(data).digest();
  return h;
}

export function getRandomValues<T extends ArrayBufferView>(arr: T): T {
  const u = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  for (let i = 0; i < u.length; i += 65536) globalThis.crypto.getRandomValues(u.subarray(i, Math.min(u.length, i + 65536)) as Uint8Array<ArrayBuffer>);
  return arr;
}

export function randomBytes(n: number): Buffer {
  return getRandomValues(Buffer.alloc(n));
}

export function randomInt(minOrMax: number, max?: number): number {
  const lo = max === undefined ? 0 : minOrMax;
  const hi = max === undefined ? minOrMax : max;
  const range = hi - lo;
  if (!(range > 0)) throw new RangeError('randomInt: неправильний діапазон');
  const limit = Math.floor(0x100000000 / range) * range;
  const u = new Uint32Array(1);
  do getRandomValues(u);
  while (u[0] >= limit);
  return lo + (u[0] % range);
}

export function randomUUID(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) throw new RangeError('Input buffers must have the same byte length');
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export function scrypt(): never {
  return unsupported('scrypt');
}
export function createECDH(): never {
  return unsupported('ECDH');
}
export function createSign(): never {
  return unsupported('Цифровий підпис');
}
export function createPrivateKey(): never {
  return unsupported('Ключі');
}
export function createPublicKey(): never {
  return unsupported('Ключі');
}
export function createCipheriv(): never {
  return unsupported('Шифрування');
}
export function generateKeyPairSync(): never {
  return unsupported('Генерація ключів');
}

export const webcrypto = globalThis.crypto;

export default {
  createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual, getRandomValues, scrypt, createECDH, createSign,
  createPrivateKey, createPublicKey, createCipheriv, generateKeyPairSync, webcrypto
};
