// Захист від SSRF: адреси, на які сервер сам надсилає запити, коли їх задає користувач (push-підписка) або
// зовнішня служба (посилання на знімки в каталозі STAC). Сервер не повинен стукати у внутрішню мережу,
// на сам себе чи до служби метаданих хмари (169.254.169.254), куди звичайний користувач дістатися не може.
// Без node:net — той самий код працює й в автономній версії в браузері.

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
function isIP(h: string): 0 | 4 | 6 {
  const m = h.match(IPV4);
  if (m) return m.slice(1).every((x) => Number(x) <= 255) ? 4 : 0;
  return h.includes(':') && /^[0-9a-f:.]+$/.test(h) ? 6 : 0;
}

/** IPv4/IPv6-літерал з приватного, локального, службового чи зарезервованого діапазону. */
export function isPrivateIp(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  const kind = isIP(h);
  if (kind === 4) {
    const [a, b] = h.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (kind === 6) {
    if (h === '::' || h === '::1') return true;
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(h);
  }
  return false;
}

/** Імена, що ведуть усередину: localhost, служби метаданих хмар, локальні домени. */
export function isInternalHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h === 'metadata' || !h.includes('.');
}

/** Лише https на загальнодоступну адресу (без логіна в URL, без внутрішніх IP чи імен). */
export function isPublicHttpsUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  return !isPrivateIp(u.hostname) && !isInternalHostname(u.hostname);
}

/** Служби доставки Web Push браузерів (Chrome/Edge/Opera — FCM, Firefox — Mozilla, Safari — Apple, Windows — WNS). */
const PUSH_HOST_SUFFIXES = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

/** Push-підписка лише на відомі служби доставки (додаткові — через PUSH_HOSTS у .env). */
export function isAllowedPushEndpoint(raw: string, extraHosts: string[] = []): boolean {
  if (!isPublicHttpsUrl(raw)) return false;
  const host = new URL(raw).hostname.toLowerCase();
  return [...PUSH_HOST_SUFFIXES, ...extraHosts].some((s) => host === s || host.endsWith(`.${s}`));
}
