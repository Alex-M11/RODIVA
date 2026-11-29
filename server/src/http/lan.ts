// Режим LAN: телефони й інші комп’ютери мережі коледжу відкривають RODIVA за https:// з власним CA.
// Звичайний http:// з мережі показує сторінку «Як підключити телефон» (сертифікат CA і посилання на https://);
// на самому комп’ютері (localhost) http:// працює як завжди — браузер вважає його захищеним.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { config } from '../config.js';

export const lanEnabled = (): boolean => Boolean(config.tlsPort && config.tlsCertFile && config.tlsKeyFile);

const isLoopback = (a: string | undefined) => !a || a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function caPem(): string | null {
  if (!config.tlsCaFile) return null;
  try {
    return readFileSync(config.tlsCaFile, 'utf8');
  } catch {
    return null;
  }
}

/** Сертифікат CA для встановлення на телефон (DER — так його приймають Android і iOS). */
function sendCa(res: ServerResponse): void {
  const pem = caPem();
  if (!pem) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Сертифікат не знайдено');
    return;
  }
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  res.writeHead(200, {
    'Content-Type': 'application/x-x509-ca-cert',
    'Content-Disposition': 'attachment; filename="RODIVA-CA.crt"',
    'Cache-Control': 'no-store',
    'Content-Length': der.length
  });
  res.end(der);
}

function phonePage(req: IncomingMessage, res: ServerResponse): void {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/[^\w.:\-[\]]/g, '');
  const https = `https://${host}:${config.tlsPort}/`;
  const pem = caPem();
  let caFp = '';
  try {
    caFp = pem ? new X509Certificate(pem).fingerprint256 : '';
  } catch {
    /* без відбитка */
  }
  const html = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>RODIVA на телефоні</title>
<style>
body{font:17px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;background:#f5f4ef;color:#1b1f1a}
main{max-width:640px;margin:0 auto;padding:20px 16px 40px}h1{font-size:1.5em;margin:.2em 0 .6em}
h2{font-size:1.1em;margin:1.4em 0 .4em}.card{background:#fff;border:1px solid #d6dbd2;border-radius:12px;padding:14px 16px;margin:12px 0}
.btn{display:inline-block;background:#1d5c36;color:#fff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:700;margin:6px 0}
.btn.alt{background:#fff;color:#1d5c36;border:2px solid #1d5c36}ol{padding-left:1.3em}li{margin:6px 0}code{background:#eef0ea;padding:1px 5px;border-radius:4px}
.muted{color:#4f574c;font-size:.92em}
@media (prefers-color-scheme:dark){body{background:#111511;color:#edf1ea}.card{background:#1a1f1a;border-color:#3a4237}.btn.alt{background:#1a1f1a;color:#7fcf9a;border-color:#7fcf9a}.btn{background:#7fcf9a;color:#0d130e}code{background:#2a3128}.muted{color:#b9c2b4}}
</style></head><body><main>
<h1>RODIVA на телефоні</h1>
<p>Щоб на телефоні працювали <strong>GPS</strong> («Де я», «Я на полі») і <strong>робота без інтернету</strong>, RODIVA відкривається за захищеною адресою <code>${esc(https)}</code>. Для цього один раз установіть на телефон сертифікат RODIVA цього коледжу.</p>
<div class="card"><h2>1. Завантажте сертифікат</h2>
<a class="btn" href="/rodiva-ca.crt" download>Завантажити сертифікат RODIVA</a>
<p class="muted">Сертифікат обмежено адресами локальної мережі: ним можна засвідчити лише сервери в мережі коледжу, а не сторонні сайти.</p>
${caFp ? `<p class="muted"><strong>Перед установленням звірте відбиток</strong> з тим, що показує адміністратор (рядок «Відбиток SHA-256 сертифіката RODIVA» у вікні RODIVA на комп’ютері коледжу). Телефон показує його в подробицях сертифіката. Не збігається — не встановлюйте й повідомте адміністратора.<br><code style="word-break:break-all">${esc(caFp)}</code></p>` : ''}</div>
<div class="card"><h2>2. Установіть його</h2>
<p><strong>Android:</strong></p><ol>
<li>Налаштування → Безпека (або «Безпека та конфіденційність») → Шифрування й облікові дані → Установити сертифікат → <strong>Сертифікат ЦС</strong>.</li>
<li>Підтвердьте «Усе одно встановити» й виберіть завантажений файл <code>RODIVA-CA.crt</code>.</li></ol>
<p><strong>iPhone / iPad:</strong></p><ol>
<li>Відкрийте цю сторінку в Safari й завантажте сертифікат → «Дозволити».</li>
<li>Параметри → «Профіль завантажено» → Інсталювати.</li>
<li>Параметри → Загальні → Про пристрій → Параметри довіри сертифікатам → увімкніть RODIVA.</li></ol></div>
<div class="card"><h2>3. Відкрийте RODIVA</h2>
<a class="btn" href="${esc(https)}">Відкрити ${esc(https)}</a>
<p class="muted">Додайте сторінку на головний екран (меню браузера → «Додати на головний екран») — RODIVA відкриватиметься як застосунок.
Без сертифіката браузер покаже попередження («Додатково» → «Перейти на сайт»): RODIVA працюватиме, але без роботи офлайн, а GPS — залежно від браузера.</p></div>
<p class="muted">Телефон має бути в тій самій мережі (Wi-Fi коледжу), що й комп’ютер з RODIVA.</p>
</main></body></html>`;
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/**
 * Обробити запит, якщо він стосується режиму LAN. true — відповідь уже надіслано.
 *  - /rodiva-ca.crt — сертифікат CA (і за http, і за https);
 *  - http:// не з цього комп’ютера — сторінка «RODIVA на телефоні».
 */
export function handleLan(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  if (!lanEnabled()) return false;
  if (path === '/rodiva-ca.crt') {
    sendCa(res);
    return true;
  }
  const encrypted = Boolean((req.socket as TLSSocket).encrypted);
  if (!encrypted && !isLoopback(req.socket.remoteAddress) && path !== '/healthz') {
    phonePage(req, res);
    return true;
  }
  return false;
}
