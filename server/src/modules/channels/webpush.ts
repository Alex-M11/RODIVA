// Web Push без сторонніх бібліотек: шифрування повідомлення RFC 8291 (aes128gcm, RFC 8188)
// і автентифікація сервера VAPID RFC 8292 (JWT ES256).
import { isAllowedPushEndpoint } from '../../http/safe-url.js';
import { createCipheriv, createECDH, createHmac, createPrivateKey, createSign, randomBytes } from 'node:crypto';

export const b64u = {
  enc: (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url'),
  dec: (s: string) => Buffer.from(s, 'base64url')
};

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** HKDF-Expand для L ≤ 32 (один блок). */
function expand(prk: Buffer, info: Buffer, len: number): Buffer {
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, len);
}

export interface EncryptOpts {
  /** Для перевірки за тестовим вектором RFC 8291 — фіксовані сіль і ключ сервера. */
  salt?: Buffer;
  asPrivate?: Buffer;
  recordSize?: number;
}

/** Шифрування корисного навантаження для підписки (p256dh, auth) — RFC 8291 §3.4. */
export function encryptPayload(plaintext: Buffer, uaPublicB64: string, authSecretB64: string, opts: EncryptOpts = {}): Buffer {
  const uaPublic = b64u.dec(uaPublicB64);
  const authSecret = b64u.dec(authSecretB64);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('Неправильний ключ підписки p256dh');
  if (authSecret.length !== 16) throw new Error('Неправильний секрет підписки auth');
  const ecdh = createECDH('prime256v1');
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]);
  const ikm = expand(prkKey, keyInfo, 32);
  const salt = opts.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12);
  const rs = opts.recordSize ?? 4096;
  if (plaintext.length + 1 + 16 > rs) throw new Error('Повідомлення завелике для одного запису');
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ct]);
}

export interface VapidKeys {
  publicKey: string; // base64url, 65 байтів (незжатий P-256)
  privateKey: string; // base64url, 32 байти
}

export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u.enc(ecdh.getPublicKey()), privateKey: b64u.enc(ecdh.getPrivateKey()) };
}

/** JWT VAPID (RFC 8292 §2): aud — origin служби доставки, exp ≤ 24 год, sub — контакт. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, ttlSec = 12 * 3600): string {
  const pub = b64u.dec(keys.publicKey);
  const jwk = { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64u.enc(pub.subarray(1, 33)), y: b64u.enc(pub.subarray(33, 65)) };
  const key = createPrivateKey({ key: jwk, format: 'jwk' });
  const header = b64u.enc(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u.enc(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + ttlSec, sub: subject })));
  const signer = createSign('SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign({ key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${payload}.${b64u.enc(sig)}, k=${keys.publicKey}`;
}

export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushResult {
  ok: boolean;
  status: number;
  gone: boolean;
  retry: boolean;
  error?: string;
}

/** Додаткові служби push з .env (PUSH_HOSTS) — без імпорту config, щоб модуль лишався самодостатнім. */
const pushHosts = (): string[] => (process.env.PUSH_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

export async function sendPush(sub: PushSubscription, payload: unknown, keys: VapidKeys, subject: string, opts: { ttl?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string } = {}): Promise<PushResult> {
  const u = new URL(sub.endpoint);
  const local = process.env.NODE_ENV !== 'production' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  if (!local && !(process.env.NODE_ENV === 'test' && u.protocol === 'http:') && !isAllowedPushEndpoint(sub.endpoint, pushHosts())) {
    return { ok: false, status: 0, gone: true, retry: false, error: 'Небезпечна адреса підписки' };
  }
  const body = encryptPayload(Buffer.from(JSON.stringify(payload), 'utf8'), sub.keys.p256dh, sub.keys.auth);
  const headers: Record<string, string> = {
    Authorization: vapidAuthorization(sub.endpoint, keys, subject),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl ?? 24 * 3600),
    Urgency: opts.urgency ?? 'normal'
  };
  if (opts.topic) headers.Topic = opts.topic.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  try {
    const r = await fetch(sub.endpoint, { method: 'POST', headers, body: new Uint8Array(body), signal: AbortSignal.timeout(10_000) });
    const gone = r.status === 404 || r.status === 410;
    const retry = r.status === 429 || r.status >= 500;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, gone, retry, error: r.ok ? undefined : `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, status: 0, gone: false, retry: true, error: (e as Error).message };
  }
}
