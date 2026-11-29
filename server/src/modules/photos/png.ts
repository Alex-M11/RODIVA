// Мінімальний кодувальник PNG (RGB, 8 біт) — для демо-фото в навчальних даних і тестів, без сторонніх бібліотек.
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** pixel(x, y) → [r, g, b] */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw[o++] = r;
      raw[o++] = g;
      raw[o++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const hex = (h: string): [number, number, number] => {
  const n = parseInt(h.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Умовне «фото» для демо-даних: фон і плями заданих кольорів (детерміновано). */
export function demoPhotoPng(bg: string, spot: string, w = 96, h = 72): Buffer {
  const B = hex(bg);
  const S = hex(spot);
  const spots = [[0.3, 0.4, 0.12], [0.62, 0.55, 0.16], [0.5, 0.25, 0.08]];
  return encodePng(w, h, (x, y) => {
    for (const [cx, cy, r] of spots) if ((x / w - cx) ** 2 + (y / h - cy) ** 2 < r * r) return S;
    const n = ((x * 7 + y * 13) % 17) - 8;
    return [Math.max(0, Math.min(255, B[0] + n)), Math.max(0, Math.min(255, B[1] + n)), Math.max(0, Math.min(255, B[2] + n))];
  });
}
