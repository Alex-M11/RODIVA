// Автономна версія: node:zlib.deflateSync для браузера — zlib-потік зі «збереженими» (нестиснутими)
// блоками. PNG залишається коректним, лише без стиснення (демо-фото маленькі).
import { Buffer } from './buffer.js';

function adler32(d: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < d.length; i += 5552) {
    const end = Math.min(d.length, i + 5552);
    for (let j = i; j < end; j++) {
      a += d[j];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function deflateSync(input: Uint8Array): Buffer {
  const blocks = Math.max(1, Math.ceil(input.length / 65535));
  const out = Buffer.alloc(2 + input.length + blocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let o = 2;
  for (let i = 0; i < blocks; i++) {
    const start = i * 65535;
    const len = Math.min(65535, input.length - start);
    out[o++] = i === blocks - 1 ? 1 : 0;
    out[o++] = len & 0xff;
    out[o++] = len >> 8;
    out[o++] = ~len & 0xff;
    out[o++] = (~len >> 8) & 0xff;
    out.set(input.subarray(start, start + len), o);
    o += len;
  }
  out.writeUInt32BE(adler32(input), o);
  return out;
}

function unsupported(): never {
  throw new Error('Синхронне розпакування zlib недоступне в автономній версії RODIVA');
}
export const inflateSync = unsupported;
export const gzipSync = unsupported;
export const gunzipSync = unsupported;

/** Асинхронне розпакування zlib (тайли супутникових знімків COG) — вбудованим DecompressionStream браузера. */
export function inflate(data: Uint8Array, cb: (err: Error | null, out?: Buffer) => void): void {
  if (typeof DecompressionStream === 'undefined') {
    cb(new Error('Цей браузер не вміє розпаковувати дані (потрібен Chrome 80+, Firefox 113+ або Safari 16.4+)'));
    return;
  }
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate'));
  new Response(stream).arrayBuffer().then(
    (ab) => cb(null, Buffer.from(new Uint8Array(ab))),
    (e) => cb(e instanceof Error ? e : new Error(String(e)))
  );
}

export default { deflateSync, inflateSync, inflate, gzipSync, gunzipSync };
