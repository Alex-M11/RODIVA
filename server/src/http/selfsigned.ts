// Власний центр сертифікації RODIVA для доступу з телефонів у локальній мережі коледжу (режим «LAN»).
// Телефону потрібен https://, щоб працювали GPS («Де я», «Я на полі») і офлайн-режим (service worker);
// публічного домену в локальній мережі немає, тож RODIVA створює власний CA (один раз, ключ лишається
// на комп’ютері) і сертифікат сервера для його IP-адрес. CA встановлюють на телефони один раз.
// Лише node:crypto: ключі ECDSA P-256, підпис SHA-256, X.509 v3 у DER (без зовнішніх залежностей).
import { X509Certificate, createPrivateKey, createPublicKey, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

// ── DER ─────────────────────────────────────────────────────────────────────
function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const octets = (b: Buffer) => tlv(0x04, b);
const bits = (b: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
const explicit = (n: number, body: Buffer) => tlv(0xa0 + n, body);

function integer(b: Buffer): Buffer {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  let v = b.subarray(i);
  if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
}

function oid(s: string): Buffer {
  const p = s.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const n of p.slice(2)) {
    const enc: number[] = [n & 0x7f];
    let x = Math.floor(n / 128);
    while (x > 0) {
      enc.unshift((x & 0x7f) | 0x80);
      x = Math.floor(x / 128);
    }
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d: Date): Buffer {
  const y = d.getUTCFullYear();
  const p = (n: number) => String(n).padStart(2, '0');
  const body = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return y < 2050 ? tlv(0x17, Buffer.from(`${String(y).slice(2)}${body}`)) : tlv(0x18, Buffer.from(`${y}${body}`));
}

const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2',
  cn: '2.5.4.3',
  o: '2.5.4.10',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  nameConstraints: '2.5.29.30',
  serverAuth: '1.3.6.1.5.5.7.3.1'
};

const name = (cn: string) => seq(set(seq(oid(OID.o), utf8('RODIVA'))), set(seq(oid(OID.cn), utf8(cn))));
const ext = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

/** KeyUsage як BIT STRING: біти рахуються від старшого (digitalSignature = 0). */
function keyUsage(bitsSet: number[]): Buffer {
  let v = 0;
  for (const b of bitsSet) v |= 0x80 >> b;
  const unused = (() => {
    for (let i = 0; i < 8; i++) if (v & (1 << i)) return i;
    return 0;
  })();
  return tlv(0x03, Buffer.from([unused, v]));
}

function keyId(pub: KeyObject): Buffer {
  const spki = pub.export({ type: 'spki', format: 'der' });
  return createHash('sha1').update(spki).digest();
}

function isPrivateV4(ip: string): boolean {
  return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

/** SHA-256 відбиток сертифіката (як показують Android, iOS і програма RODIVA для комп’ютера). */
export function fingerprint(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256;
}

function ipBytes(ip: string): Buffer | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return m ? Buffer.from(m.slice(1).map(Number)) : null;
}

function certificate(opts: { subject: string; issuer: string; pub: KeyObject; signer: KeyObject; days: number; extensions: Buffer[] }): string {
  const now = new Date(Date.now() - 5 * 60_000);
  const notAfter = new Date(now.getTime() + opts.days * 86400_000);
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const alg = seq(oid(OID.ecdsaSha256));
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    alg,
    name(opts.issuer),
    seq(time(now), time(notAfter)),
    name(opts.subject),
    opts.pub.export({ type: 'spki', format: 'der' }),
    explicit(3, seq(...opts.extensions))
  );
  const sig = sign('sha256', tbs, { key: opts.signer, dsaEncoding: 'der' });
  const der = seq(tbs, alg, bits(sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
}

export interface CaFiles {
  certPem: string;
  keyPem: string;
}

/** Приватні мережі IPv4 (адреса + маска) — лише їх може засвідчувати центр сертифікації RODIVA. */
const PRIVATE_V4: Array<[string, string]> = [
  ['10.0.0.0', '255.0.0.0'],
  ['172.16.0.0', '255.240.0.0'],
  ['192.168.0.0', '255.255.0.0'],
  ['127.0.0.0', '255.0.0.0']
];

/**
 * Name Constraints: CA RODIVA засвідчує лише адреси локальної мережі (і явно названі адреси цієї установки) та
 * імена localhost / *.local. Навіть з викраденим ключем CA не можна підробити сертифікат стороннього сайту
 * (банку, пошти) для пристроїв, які довіряють CA RODIVA.
 */
function nameConstraints(extraIps: string[]): Buffer {
  const subtrees: Buffer[] = [];
  const nets = [...PRIVATE_V4, ...extraIps.filter((ip) => ipBytes(ip)).map((ip) => [ip, '255.255.255.255'] as [string, string])];
  for (const [ip, mask] of nets) subtrees.push(seq(tlv(0x87, Buffer.concat([ipBytes(ip)!, ipBytes(mask)!]))));
  for (const d of ['localhost', 'local']) subtrees.push(seq(tlv(0x82, Buffer.from(d, 'ascii'))));
  return seq(tlv(0xa0, Buffer.concat(subtrees)));
}

/** Центр сертифікації RODIVA (10 років): лише підписує сертифікати сервера цієї установки в локальній мережі. */
export function createCa(label = 'RODIVA — локальний центр сертифікації', ownIps: string[] = []): CaFiles {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const kid = keyId(publicKey);
  const certPem = certificate({
    subject: label,
    issuer: label,
    pub: publicKey,
    signer: privateKey,
    days: 3650,
    extensions: [
      ext(OID.basicConstraints, true, seq(bool(true), integer(Buffer.from([0])))),
      ext(OID.keyUsage, true, keyUsage([5, 6])), // keyCertSign, cRLSign
      ext(OID.subjectKeyId, false, octets(kid)),
      ext(OID.nameConstraints, true, nameConstraints(ownIps.filter((ip) => !isPrivateV4(ip))))
    ]
  });
  return { certPem, keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

/** Сертифікат сервера для IP-адрес і імен (397 днів — у межах вимог Apple й Chrome). */
export function createServerCert(ca: CaFiles, hosts: { ips: string[]; dns: string[] }): CaFiles {
  const caKey = createPrivateKey(ca.keyPem);
  const caPub = createPublicKey(ca.keyPem);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const names: Buffer[] = [];
  for (const d of hosts.dns) names.push(tlv(0x82, Buffer.from(d, 'ascii')));
  for (const ip of hosts.ips) {
    const b = ipBytes(ip);
    if (b) names.push(tlv(0x87, b));
  }
  const cn = hosts.ips[0] ?? hosts.dns[0] ?? 'RODIVA';
  const issuerCn = new X509Certificate(ca.certPem).subject.split('\n').find((l) => l.startsWith('CN='))?.slice(3) ?? 'RODIVA';
  const certPem = certificate({
    subject: `RODIVA ${cn}`,
    issuer: issuerCn,
    pub: publicKey,
    signer: caKey,
    days: 397,
    extensions: [
      ext(OID.basicConstraints, true, seq()),
      ext(OID.keyUsage, true, keyUsage([0])), // digitalSignature
      ext(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
      ext(OID.subjectAltName, false, seq(...names)),
      ext(OID.subjectKeyId, false, octets(keyId(publicKey))),
      ext(OID.authorityKeyId, false, seq(tlv(0x80, keyId(caPub))))
    ]
  });
  return { certPem, keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

/** Чи підходить наявний сертифікат сервера: підписаний цим CA, усі адреси в ньому, діє ще ≥ 30 днів. */
export function serverCertUsable(ca: CaFiles, server: CaFiles | null, hosts: { ips: string[]; dns: string[] }): boolean {
  if (!server) return false;
  try {
    const cert = new X509Certificate(server.certPem);
    if (!cert.verify(createPublicKey(ca.keyPem))) return false;
    if (new Date(cert.validTo).getTime() < Date.now() + 30 * 86400_000) return false;
    return hosts.ips.every((ip) => cert.checkIP(ip) !== undefined) && hosts.dns.every((d) => cert.checkHost(d) !== undefined);
  } catch {
    return false;
  }
}
