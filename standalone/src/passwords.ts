// Автономна версія: паролі — PBKDF2-SHA256 (WebCrypto, вбудований у браузер) з унікальною сіллю.
// Замінює server/src/modules/identity/passwords.ts (scrypt Node.js) з тим самим інтерфейсом.
import { Buffer } from './shims/buffer.js';
import { hmacSha256, randomBytes, timingSafeEqual } from './shims/crypto.js';

const ITERATIONS = 210_000;
const KEYLEN = 32;

async function pbkdf2(password: string, salt: Uint8Array, iterations: number, keylen: number): Promise<Buffer> {
  const pw = new TextEncoder().encode(password.normalize('NFKC'));
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const key = await subtle.importKey('raw', pw, 'PBKDF2', false, ['deriveBits']);
      const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations }, key, keylen * 8);
      return Buffer.from(new Uint8Array(bits));
    } catch {
      /* без WebCrypto — нижче, повільніше */
    }
  }
  const out = Buffer.alloc(keylen);
  const blocks = Math.ceil(keylen / 32);
  for (let i = 1; i <= blocks; i++) {
    const s = new Uint8Array(salt.length + 4);
    s.set(salt);
    s[salt.length] = i >>> 24;
    s[salt.length + 1] = i >>> 16;
    s[salt.length + 2] = i >>> 8;
    s[salt.length + 3] = i;
    let u = hmacSha256(pw, s);
    const t = new Uint8Array(u);
    for (let j = 1; j < iterations; j++) {
      u = hmacSha256(pw, u);
      for (let k = 0; k < t.length; k++) t[k] ^= u[k];
    }
    out.set(t.subarray(0, Math.min(32, keylen - (i - 1) * 32)), (i - 1) * 32);
  }
  return out;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await pbkdf2(password, salt, ITERATIONS, KEYLEN);
  return `pbkdf2-sha256$${ITERATIONS}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const [, it, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await pbkdf2(password, Buffer.from(saltB64, 'base64'), Number(it), expected.length);
  return key.length === expected.length && timingSafeEqual(key, expected);
}

let dummyHash: string | null = null;
export async function dummyVerify(password: string): Promise<void> {
  if (!dummyHash) dummyHash = await hashPassword('dummy-password-for-timing');
  await verifyPassword(password, dummyHash);
}
