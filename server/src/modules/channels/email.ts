// Email-канал (ТЗ §31.3, §31.4 «Веб-версія: … email»). Власний мінімальний SMTP-клієнт
// (RFC 5321 + STARTTLS RFC 3207 + AUTH PLAIN RFC 4616) без сторонніх залежностей.
// SMTP_URL: smtp://user:pass@host:587 (STARTTLS, якщо сервер підтримує) або smtps://…:465.
import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  headers?: Record<string, string>;
}

export interface MailResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

/** Останні листи (для режиму без SMTP і для тестів). */
export const mailOutbox: Array<MailMessage & { at: string }> = [];

function encodeHeader(s: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function addrOnly(s: string): string {
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim();
}

function assertSafeHeader(v: string): void {
  if (/[\r\n]/.test(v)) throw new Error('Заголовок листа містить перенос рядка');
}

export function buildMessage(m: MailMessage, from = config.mailFrom): string {
  for (const v of [m.to, m.subject, from, ...Object.values(m.headers ?? {})]) assertSafeHeader(v);
  const fromName = from.includes('<') ? from.slice(0, from.indexOf('<')).trim() : '';
  const fromHeader = fromName ? `${encodeHeader(fromName)} <${addrOnly(from)}>` : addrOnly(from);
  const domain = addrOnly(from).split('@')[1] ?? 'rodiva.local';
  const lines = [
    `From: ${fromHeader}`,
    `To: ${addrOnly(m.to)}`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    ...Object.entries(m.headers ?? {}).map(([k, val]) => `${k}: ${val}`),
    '',
    Buffer.from(m.text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')
  ];
  return lines.join('\r\n');
}

class SmtpConn {
  private buf = '';
  private waiters: Array<(line: { code: number; text: string }) => void> = [];
  constructor(public socket: net.Socket | tls.TLSSocket) {
    this.attach(socket);
  }
  attach(socket: net.Socket | tls.TLSSocket): void {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (d: string) => {
      this.buf += d;
      // відповідь завершена, коли останній рядок має «NNN » (пробіл після коду)
      for (;;) {
        const lines = this.buf.split('\r\n');
        let endIdx = -1;
        for (let i = 0; i < lines.length - 1; i++) {
          if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) { endIdx = i; break; }
        }
        if (endIdx < 0) break;
        const resp = lines.slice(0, endIdx + 1);
        this.buf = lines.slice(endIdx + 1).join('\r\n');
        const code = Number(resp[endIdx].slice(0, 3));
        const w = this.waiters.shift();
        if (w) w({ code, text: resp.join('\n') });
      }
    });
  }
  read(): Promise<{ code: number; text: string }> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  async cmd(line: string, expect: number[]): Promise<{ code: number; text: string }> {
    this.socket.write(line + '\r\n');
    const r = await this.read();
    if (!expect.includes(r.code)) throw new Error(`SMTP: ${line.split(' ')[0]} → ${r.text.slice(0, 200)}`);
    return r;
  }
}

/** Вхід без шифрування — лише до сервера на цьому ж комп’ютері або за явним дозволом (?insecure_auth=1). */
export function plaintextAuthAllowed(host: string, explicit = false): boolean {
  return explicit || host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

export async function smtpSend(url: string, from: string, to: string, data: string, timeoutMs = 15000): Promise<void> {
  const u = new URL(url);
  const secure = u.protocol === 'smtps:';
  const port = Number(u.port || (secure ? 465 : 587));
  const host = u.hostname;
  const tlsOpts = { servername: host, rejectUnauthorized: u.searchParams.get('tls_insecure') !== '1' };
  const socket: net.Socket = secure ? tls.connect({ host, port, ...tlsOpts }) : net.connect({ host, port });
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP: тайм-аут')));
  const conn = new SmtpConn(socket);
  const failed = new Promise<never>((_, reject) => socket.once('error', reject));
  const run = async () => {
    const greet = await conn.read();
    if (greet.code !== 220) throw new Error(`SMTP: привітання ${greet.text}`);
    let ehlo = await conn.cmd('EHLO rodiva.local', [250]);
    let encrypted = secure;
    if (!secure && /STARTTLS/i.test(ehlo.text) && u.searchParams.get('starttls') !== '0') {
      await conn.cmd('STARTTLS', [220]);
      const upgraded = tls.connect({ socket, ...tlsOpts });
      await new Promise<void>((res, rej) => { upgraded.once('secureConnect', () => res()); upgraded.once('error', rej); });
      conn.attach(upgraded);
      encrypted = true;
      ehlo = await conn.cmd('EHLO rodiva.local', [250]);
    }
    if (u.username) {
      // пароль поштової скриньки не йде відкритим текстом через мережу (OWASP ASVS V9)
      if (!encrypted && !plaintextAuthAllowed(host, u.searchParams.get('insecure_auth') === '1')) {
        throw new Error('SMTP: сервер не запропонував шифрування (STARTTLS) — пароль не надіслано. Використайте smtps://…:465 або сервер із STARTTLS');
      }
      const user = decodeURIComponent(u.username);
      const pass = decodeURIComponent(u.password);
      const token = Buffer.from(`\u0000${user}\u0000${pass}`, 'utf8').toString('base64');
      await conn.cmd(`AUTH PLAIN ${token}`, [235]);
    }
    await conn.cmd(`MAIL FROM:<${addrOnly(from)}>`, [250]);
    await conn.cmd(`RCPT TO:<${addrOnly(to)}>`, [250, 251]);
    await conn.cmd('DATA', [354]);
    // крапка на початку рядка подвоюється (тіло в base64, але заголовки теж перевіряємо)
    const stuffed = data.replace(/\r\n\./g, '\r\n..');
    await conn.cmd(`${stuffed}\r\n.`, [250]);
    await conn.cmd('QUIT', [221]).catch(() => undefined);
  };
  try {
    await Promise.race([run(), failed]);
  } finally {
    conn.socket.end();
    socket.destroy();
  }
}

export async function sendMail(m: MailMessage): Promise<MailResult> {
  mailOutbox.push({ ...m, at: new Date().toISOString() });
  if (mailOutbox.length > 50) mailOutbox.shift();
  if (!config.smtpUrl) {
    if (config.env !== 'test') console.log(`[email] SMTP не налаштовано — лист «${m.subject}» для ${m.to} не надіслано (див. SMTP_URL)`);
    return { ok: false, skipped: true };
  }
  try {
    await smtpSend(config.smtpUrl, config.mailFrom, m.to, buildMessage(m));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function appUrl(path: string): string {
  const base = config.publicUrl || `http://localhost:${config.port}`;
  return base.replace(/\/$/, '') + path;
}

/** Службові листи про доступ надсилаються без підписки на сповіщення: людина чекає на рішення адміністратора. */
const SERVICE_HEADERS = { 'Auto-Submitted': 'auto-generated' };

/** Адміністраторові: новий запит на доступ (адміністратор може вимкнути ці листи в «Налаштуваннях коледжу»). */
export async function sendAccessRequestEmail(to: string, adminName: string, a: { name: string; email: string; note: string | null }): Promise<MailResult> {
  return sendMail({
    to,
    subject: `RODIVA: запит на доступ — ${a.name}`,
    text: `Вітаємо, ${adminName}!\n\n${a.name} (${a.email}) просить доступ до RODIVA.${a.note ? `\nКоментар: ${a.note}` : ''}\n\nПризначте роль (студент, викладач, агроном…) або відхиліть запит:\n${appUrl('/admin?tab=users')}\n\nВи отримали цей лист як адміністратор RODIVA. Вимкнути такі листи: «Адміністрування → Налаштування коледжу → Безпека входу».\n`,
    headers: SERVICE_HEADERS
  });
}

/** Людині, що надіслала запит: рішення адміністратора. */
export async function sendAccessDecisionEmail(to: string, name: string, d: { approved: boolean; role?: string; group?: string | null; note?: string | null }): Promise<MailResult> {
  const text = d.approved
    ? `Вітаємо, ${name}!\n\nАдміністратор підтвердив ваш доступ до RODIVA. Ваша роль: ${d.role}${d.group ? `, група ${d.group}` : ''}.\nУвійдіть зі своїм email і паролем, який ви вказали в запиті:\n${appUrl('/login')}\n`
    : `Вітаємо, ${name}!\n\nАдміністратор відхилив ваш запит на доступ до RODIVA${d.note ? `: ${d.note}` : '.'}\nЯкщо це помилка, зверніться до адміністратора коледжу.\n`;
  return sendMail({ to, subject: d.approved ? 'RODIVA: доступ підтверджено' : 'RODIVA: запит на доступ відхилено', text, headers: SERVICE_HEADERS });
}

export async function sendPasswordResetEmail(to: string, name: string, token: string): Promise<MailResult> {
  const link = appUrl(`/reset?token=${encodeURIComponent(token)}`);
  return sendMail({
    to,
    subject: 'RODIVA: відновлення пароля',
    text: `Вітаємо, ${name}!\n\nХтось (можливо, ви) попросив відновити пароль до RODIVA.\nПосилання діє 60 хвилин і спрацює один раз:\n\n${link}\n\nЯкщо ви не просили — просто проігноруйте цей лист; пароль не зміниться.\n`
  });
}
