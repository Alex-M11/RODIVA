// Шифрування секретів у базі (ключ TOTP): AES-256-GCM, ключ виводиться з APP_SECRET. Витік бази без
// APP_SECRET не розкриває секрети двофакторного входу (ТЗ §15.2, OWASP ASVS V6).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.js';

function key(): Buffer {
  return createHash('sha256').update(`rodiva-secretbox:v1:${config.appSecret}`).digest();
}

export function sealSecret(plain: Uint8Array): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
}

export function openSecret(sealed: string): Buffer {
  if (!sealed.startsWith('v1:')) throw new Error('Невідомий формат секрету');
  const raw = Buffer.from(sealed.slice(3), 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}
