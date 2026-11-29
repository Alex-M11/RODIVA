// Автономна версія: секрети TOTP у базі цього браузера. Шифрування ключем, що лежить у тому самому
// браузері, нічого б не захищало, тож секрет лише кодується (замінює server/src/modules/identity/secretbox.ts).
import { Buffer } from './shims/buffer.js';

export function sealSecret(plain: Uint8Array): string {
  return `p1:${Buffer.from(plain).toString('base64')}`;
}

export function openSecret(sealed: string): Buffer {
  if (sealed.startsWith('p1:')) return Buffer.from(sealed.slice(3), 'base64');
  throw new Error('Секрет створено іншою версією RODIVA — увімкніть двофакторний вхід заново');
}
