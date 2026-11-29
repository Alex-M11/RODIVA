// Довіра до зворотного проксі (TRUST_PROXY). Заголовки X-Forwarded-* може надіслати будь-хто, тому вони
// враховуються, лише коли з’єднання прийшло від довіреного проксі (TRUSTED_PROXIES; типово — лише цей комп’ютер,
// loopback; для проксі хостингу в приватній мережі — private або точні адреси). Справжня адреса — крайня праворуч у X-Forwarded-For, яку
// дописав не довірений проксі: ліві значення клієнт підставляє сам, і обмеження частоти за ними обходилися б.
import type { IncomingMessage } from 'node:http';
import { config } from '../config.js';

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function normalizeIp(raw: string): string {
  const s = raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? mapped[1] : s;
}

function v4(ip: string): number | null {
  const m = ip.match(IPV4);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

type Rule = (ip: string) => boolean;

function inV4(ip: string, net: string, bits: number): boolean {
  const n = v4(ip);
  const b = v4(net)!;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return n !== null && ((n & mask) >>> 0) === ((b & mask) >>> 0);
}
/** loopback — лише цей комп’ютер: 127.0.0.0/8 і ::1. */
const isLoopback: Rule = (ip) => ip === '::1' || inV4(ip, '127.0.0.0', 8);
/** private — loopback і приватні мережі RFC 1918 / IPv6 ULA (без службових і CGNAT-діапазонів). */
const isPrivateNet: Rule = (ip) =>
  isLoopback(ip) || inV4(ip, '10.0.0.0', 8) || inV4(ip, '172.16.0.0', 12) || inV4(ip, '192.168.0.0', 16) || /^f[cd][0-9a-f]{0,2}:/.test(ip);

/** Правила з рядка на кшталт «loopback, private, 203.0.113.7, 198.51.100.0/24, ::1». Порожньо — loopback. */
export function parseTrusted(spec: string): Rule[] {
  const items = (spec.trim() ? spec : 'loopback').split(/[\s,]+/).filter(Boolean);
  return items.map((item): Rule => {
    const t = item.toLowerCase();
    if (t === 'loopback' || t === 'local' || t === 'localhost') return isLoopback;
    if (t === 'private') return isPrivateNet;
    const [addr, bitsRaw] = t.split('/');
    const base = v4(addr);
    if (base !== null) {
      const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
      if (!Number.isInteger(bits) || bits < 0 || bits > 32) throw new Error(`TRUSTED_PROXIES: неправильна мережа «${item}»`);
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (ip) => {
        const n = v4(ip);
        return n !== null && ((n & mask) >>> 0) === ((base & mask) >>> 0);
      };
    }
    if (addr.includes(':') && bitsRaw === undefined) return (ip) => ip === normalizeIp(addr);
    throw new Error(`TRUSTED_PROXIES: неправильне значення «${item}» (IPv4, IPv4/маска, IPv6 або private)`);
  });
}

let rules: Rule[] | null = null;
let rulesFor = '';
function trusted(ip: string): boolean {
  if (!rules || rulesFor !== config.trustedProxies) {
    rules = parseTrusted(config.trustedProxies);
    rulesFor = config.trustedProxies;
  }
  const n = normalizeIp(ip);
  return rules.some((r) => r(n));
}

const looksLikeIp = (s: string): boolean => v4(s) !== null || (/^[0-9a-f:.]+$/.test(s) && s.includes(':'));

/** Чи можна вірити заголовкам X-Forwarded-* цього запиту. */
export function fromTrustedProxy(req: IncomingMessage): boolean {
  return config.trustProxy && trusted(req.socket.remoteAddress ?? '');
}

export function clientIp(req: IncomingMessage): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? '');
  if (!fromTrustedProxy(req)) return peer;
  const raw = req.headers['x-forwarded-for'];
  const chain = (Array.isArray(raw) ? raw.join(',') : raw ?? '').split(',').map(normalizeIp).filter(Boolean);
  // справа наліво: пропускаємо довірені проксі; перша недовірена адреса — клієнт
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!looksLikeIp(chain[i])) return peer; // зіпсований ланцюжок — не вгадуємо
    if (!trusted(chain[i])) return chain[i];
  }
  return chain[0] ?? peer;
}

/** Останнє значення заголовка (його ставить найближчий — довірений — проксі). */
function lastValue(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v.join(',') : v ?? '';
  const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

export function forwardedHttps(req: IncomingMessage): boolean {
  return fromTrustedProxy(req) && lastValue(req.headers['x-forwarded-proto']).toLowerCase() === 'https';
}

export function forwardedHost(req: IncomingMessage): string | undefined {
  if (!fromTrustedProxy(req)) return undefined;
  return lastValue(req.headers['x-forwarded-host']) || undefined;
}
