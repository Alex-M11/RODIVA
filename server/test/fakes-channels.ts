// Підставні служби каналів сповіщень для тестів: служба Web Push (з розшифруванням і перевіркою
// VAPID), SMTP-сервер, Telegram Bot API.
import { createDecipheriv, createECDH, createHmac, createPublicKey, createVerify, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
const expand = (prk: Buffer, info: Buffer, len: number) => hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, len);

/** Ключі «браузера» (user agent) для підписки. */
export function uaKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: auth.toString('base64url'),
    authBuf: auth
  };
}

/** Розшифрування aes128gcm (RFC 8291 §3.4, RFC 8188) — так, як це робить браузер. */
export function decryptPush(body: Buffer, ua: ReturnType<typeof uaKeys>): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const uaPublic = ua.ecdh.getPublicKey();
  const secret = ua.ecdh.computeSecret(asPublic);
  const prkKey = hmac(ua.authBuf, secret);
  const ikm = expand(prkKey, Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]), 32);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error('немає роздільника останнього запису');
  return plain.subarray(0, end).toString('utf8');
}

/** Перевірка заголовка Authorization: vapid t=<jwt>, k=<key> (RFC 8292). */
export function verifyVapid(header: string, expectedAud: string): { ok: boolean; claims?: any; error?: string } {
  const m = header.match(/^vapid t=([^,]+),\s*k=(.+)$/);
  if (!m) return { ok: false, error: 'формат' };
  const [h, p, s] = m[1].split('.');
  const pub = Buffer.from(m[2], 'base64url');
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  const ver = createVerify('SHA256');
  ver.update(`${h}.${p}`);
  if (!ver.verify({ key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))) return { ok: false, error: 'підпис' };
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  if (claims.aud !== expectedAud) return { ok: false, error: 'aud' };
  if (claims.exp <= Date.now() / 1000 || claims.exp > Date.now() / 1000 + 24 * 3600) return { ok: false, error: 'exp' };
  return { ok: true, claims };
}

export interface PushRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export async function startFakePush() {
  const state = { requests: [] as PushRequest[], status: new Map<string, number>() };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '/';
      state.requests.push({ path, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(state.status.get(path) ?? 201);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export interface SmtpMessage {
  from: string;
  to: string[];
  data: string;
  auth: string | null;
}

/** Мінімальний SMTP-сервер: без STARTTLS, AUTH PLAIN, запам'ятовує листи. */
export async function startFakeSmtp(port = 0) {
  const state = { messages: [] as SmtpMessage[], failMailFrom: 0 };
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let cur: SmtpMessage = { from: '', to: [], data: '', auth: null };
    const send = (s: string) => sock.write(s + '\r\n');
    send('220 fake.smtp ESMTP');
    sock.on('data', (d: string) => {
      buf += d;
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          cur.data = buf.slice(0, end).replace(/\r\n\.\./g, '\r\n.');
          buf = buf.slice(end + 5);
          inData = false;
          state.messages.push(cur);
          cur = { from: '', to: [], data: '', auth: cur.auth };
          send('250 2.0.0 queued');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') send('250-fake.smtp\r\n250-AUTH PLAIN\r\n250 8BITMIME');
        else if (cmd === 'AUTH') { cur.auth = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString('utf8'); send('235 2.7.0 ok'); }
        else if (cmd === 'MAIL') {
          if (state.failMailFrom > 0) { state.failMailFrom--; send('451 4.3.0 try later'); }
          else { cur.from = line.slice(10); send('250 ok'); }
        } else if (cmd === 'RCPT') { cur.to.push(line.slice(8)); send('250 ok'); }
        else if (cmd === 'DATA') { inData = true; send('354 go'); }
        else if (cmd === 'QUIT') { send('221 bye'); sock.end(); return; }
        else if (cmd === 'RSET' || cmd === 'NOOP') send('250 ok');
        else send('502 unknown');
      }
    });
    sock.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const actual = (server.address() as AddressInfo).port;
  return { server, port: actual, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Тіло листа (base64) → текст. */
export function mailText(data: string): string {
  const [, body] = data.split('\r\n\r\n');
  return Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

export function mailHeader(data: string, name: string): string | null {
  const head = data.split('\r\n\r\n')[0];
  const line = head.split('\r\n').find((l) => l.toLowerCase().startsWith(name.toLowerCase() + ':'));
  return line ? line.slice(name.length + 1).trim() : null;
}

export interface TgCall {
  method: string;
  body: any;
}

export async function startFakeTelegram(token = '123456:TEST', port = 0) {
  const state = { calls: [] as TgCall[], blocked: new Set<number>(), updates: [] as any[], fail5xx: 0 };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const m = (req.url ?? '').match(/^\/bot([^/]+)\/(\w+)$/);
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (!m || m[1] !== token) return json(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      state.calls.push({ method: m[2], body });
      switch (m[2]) {
        case 'getMe': return json(200, { ok: true, result: { id: 1, is_bot: true, username: 'rodiva_test_bot' } });
        case 'sendMessage':
          if (state.fail5xx > 0) { state.fail5xx--; return json(502, { ok: false, error_code: 502, description: 'Bad Gateway' }); }
          if (state.blocked.has(Number(body.chat_id))) return json(403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' });
          return json(200, { ok: true, result: { message_id: state.calls.length } });
        case 'getUpdates': {
          const ups = state.updates.filter((u) => u.update_id >= (body.offset ?? 0));
          return json(200, { ok: true, result: ups });
        }
        default: return json(200, { ok: true, result: true });
      }
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, token, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}
