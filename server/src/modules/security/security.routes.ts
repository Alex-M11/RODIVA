// «Стан безпеки» для адміністратора: справжні перевірки цієї установки (а не самотест прапорців),
// цілісність журналу аудиту й перелік зовнішніх сервісів, яким RODIVA передає дані.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import type { Role } from '../../../../shared/src/domain.js';
import { audit } from '../audit/audit.js';
import { checkControlCode, verifyChain, type ChainReport } from '../audit/chain.js';
import { googleMapsKey, googleMapsHere } from '../settings/settings.routes.js';
import { loadConsultant } from '../consultant/settings.js';
import { setupNeeded } from '../setup/setup.routes.js';
import { verifyPassword } from '../identity/passwords.js';
import { passwordPolicy } from '../settings/policy.js';
import { DEFAULT_ADMIN_PASSWORD } from '../../../../shared/src/domain.js';

/** Паролі, опубліковані в інструкції й демо-даних: акаунт з таким паролем може відкрити будь-хто. */
const PUBLISHED_PASSWORDS = ['Pole-2026-demo', DEFAULT_ADMIN_PASSWORD];

const ADMIN: Role[] = ['admin'];
const LAST_VERIFY = 'security.audit_verify';
const KNOWN_SECRETS = ['dev-only-secret-change-me', 'change-me-to-a-long-random-string'];

export type CheckLevel = 'ok' | 'warn' | 'fail' | 'info';
export interface Check {
  id: string;
  level: CheckLevel;
  title: string;
  detail: string;
  fix?: string;
}

interface VerifySummary {
  ok: boolean;
  checked_at: string;
  sealed: number;
  unsealed: number;
  counts: ChainReport['counts'];
  head: ChainReport['head'];
}

async function lastVerify(): Promise<VerifySummary | null> {
  const r = await one<{ value: string }>('SELECT value FROM app_settings WHERE key = $1', [LAST_VERIFY]);
  try {
    return r ? (JSON.parse(r.value) as VerifySummary) : null;
  } catch {
    return null;
  }
}

/** Найсвіжіша резервна копія в каталозі копій (знімки лаунчера й зашифровані копії). */
export async function latestBackup(dir = config.backupDir): Promise<{ name: string; at: string; bytes: number } | null> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  let best: { name: string; at: string; bytes: number; t: number } | null = null;
  for (const n of names) {
    if (!/\.(rodiva-snapshot|rodiva-backup)$/.test(n)) continue;
    try {
      const st = await fs.stat(path.join(dir, n));
      if (st.isFile() && (!best || st.mtimeMs > best.t)) best = { name: n, at: st.mtime.toISOString(), bytes: st.size, t: st.mtimeMs };
    } catch {
      /* файл зник */
    }
  }
  return best ? { name: best.name, at: best.at, bytes: best.bytes } : null;
}

const TZ = 'Europe/Kyiv';
const day = (iso: string): string => new Intl.DateTimeFormat('uk-UA', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(iso));
const dayTime = (iso: string): string => new Intl.DateTimeFormat('uk-UA', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  return `${n} ${m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many}`;
};

/** Чи справді тригер не дає змінити запис (перевірка в транзакції, що завжди відкочується). */
async function immutable(table: 'audit_logs' | 'audit_chain', col: string): Promise<boolean | null> {
  const probe = await one<{ id: number }>(`SELECT ${table === 'audit_logs' ? 'id' : 'seq'} AS id FROM ${table} LIMIT 1`);
  if (!probe) return null;
  const ROLLBACK = new Error('rollback');
  try {
    await tx(async (db) => {
      await query(`UPDATE ${table} SET ${col} = ${col} WHERE ${table === 'audit_logs' ? 'id' : 'seq'} = $1`, [probe.id], db);
      throw ROLLBACK;
    });
  } catch (e) {
    if (e === ROLLBACK) return false; // оновлення пройшло — захисту немає
    return /лише для додавання/i.test((e as Error).message) || (e as { code?: string }).code === 'P0001';
  }
  return false;
}

async function checks(): Promise<Check[]> {
  const out: Check[] = [];
  const standalone = config.env === 'standalone';

  // 1. Секрет застосунку
  if (!standalone) {
    const weak = KNOWN_SECRETS.includes(config.appSecret) || config.appSecret.length < 32;
    out.push(weak
      ? { id: 'secret', level: 'fail', title: 'Секретний ключ застосунку (APP_SECRET)', detail: 'Використовується стандартний або короткий ключ: ним шифруються ключі двофакторного входу й ШІ та запечатується журнал аудиту.', fix: 'Запускайте RODIVA лаунчером (він створює випадковий ключ) або задайте APP_SECRET ≥ 32 випадкових символів.' }
      : { id: 'secret', level: 'ok', title: 'Секретний ключ застосунку (APP_SECRET)', detail: 'Випадковий ключ достатньої довжини; у базі його немає.' });
  }

  // 1а. Акаунти з опублікованими паролями (демо-дані, стандартний пароль адміністратора)
  const known = await query<{ email: string; password_hash: string }>(
    "SELECT email, password_hash FROM users WHERE status = 'active' AND lower(email) LIKE '%@rodiva.local' LIMIT 20"
  );
  const exposed: string[] = [];
  for (const u of known) {
    for (const pw of PUBLISHED_PASSWORDS) {
      if (await verifyPassword(pw, u.password_hash)) {
        exposed.push(u.email);
        break;
      }
    }
  }
  out.push(exposed.length
    ? { id: 'published_passwords', level: standalone ? 'warn' : 'fail', title: 'Опубліковані паролі', detail: `Входять з паролем з інструкції чи демо-даних: ${exposed.join(', ')}. Такий пароль знає будь-хто.`, fix: 'Задайте цим акаунтам нові паролі («Користувачі → Задати пароль») або заблокуйте демо-акаунти.' }
    : { id: 'published_passwords', level: 'ok', title: 'Опубліковані паролі', detail: 'Жоден активний акаунт не приймає паролі з інструкції чи демо-даних.' });

  // 1б. Правила паролів: короткі паролі без заборони поширених легко підібрати (блокування лише сповільнює)
  const pp = await passwordPolicy();
  out.push(pp.min < 8 && !pp.blockCommon
    ? { id: 'password_policy', level: 'info', title: 'Правила паролів', detail: `Пароль від ${pp.min} символів, поширені паролі (1234, qwerty…) дозволені. Від перебору захищає блокування після ${pp.lockAttempts || '—'} невдалих спроб.`, fix: 'Для надійності: «Налаштування коледжу → Безпека входу» — заборонити поширені паролі й/або збільшити мінімальну довжину до 8.' }
    : { id: 'password_policy', level: 'ok', title: 'Правила паролів', detail: `Мінімум ${pp.min} символів${pp.blockCommon ? ', поширені паролі заборонено' : ''}; блокування після ${pp.lockAttempts || '—'} невдалих спроб.` });

  // 2–3. Журнал аудиту
  const lv = await lastVerify();
  const ageDays = lv ? (Date.now() - new Date(lv.checked_at).getTime()) / 86_400_000 : Infinity;
  if (!lv) out.push({ id: 'audit_chain', level: 'warn', title: 'Цілісність журналу аудиту', detail: 'Перевірку ще не запускали.', fix: 'Натисніть «Перевірити журнал» нижче.' });
  else if (!lv.ok) out.push({ id: 'audit_chain', level: 'fail', title: 'Цілісність журналу аудиту', detail: `Остання перевірка (${day(lv.checked_at)}) знайшла порушення: змінено ${lv.counts.modified}, видалено ${lv.counts.deleted}, розривів ${lv.counts.gap + lv.counts.broken_link}, іншим ключем ${lv.counts.other_key}.`, fix: 'Відкрийте звіт перевірки нижче; збережіть копію бази для розслідування й змініть паролі адміністраторів.' });
  else if (ageDays > 7) out.push({ id: 'audit_chain', level: 'warn', title: 'Цілісність журналу аудиту', detail: `Остання перевірка — ${Math.floor(ageDays)} дн. тому, порушень не було.`, fix: 'Перевіряйте щотижня й записуйте контрольний код поза комп’ютером RODIVA.' });
  else out.push({ id: 'audit_chain', level: 'ok', title: 'Цілісність журналу аудиту', detail: `Перевірено ${day(lv.checked_at)}: ${plural(lv.sealed, 'запис', 'записи', 'записів')}, порушень немає.` });

  const imm = await immutable('audit_logs', 'action').catch(() => null);
  out.push(imm === false
    ? { id: 'audit_immutable', level: 'fail', title: 'Журнал аудиту лише для додавання', detail: 'Записи журналу можна змінити — захисний тригер бази вимкнено або видалено.', fix: 'Перезапустіть RODIVA (міграції відновлять тригер) і перевірте журнал.' }
    : { id: 'audit_immutable', level: 'ok', title: 'Журнал аудиту лише для додавання', detail: imm === null ? 'Записів ще немає; захист діє з першого запису.' : 'База відхиляє зміну й видалення записів журналу (перевірено щойно).' });

  // 4. Двофакторний вхід
  const mfa = await query<{ role: string; total: number; without: number }>(
    `SELECT role, count(*)::int AS total, count(*) FILTER (WHERE mfa_enabled_at IS NULL)::int AS without
       FROM users WHERE status = 'active' AND role IN ('admin', 'agronomist', 'manager', 'teacher') GROUP BY role`
  );
  const admins = mfa.find((r) => r.role === 'admin');
  const staffWithout = mfa.filter((r) => r.role !== 'admin').reduce((a, r) => a + r.without, 0);
  if (admins && admins.without > 0) out.push({ id: 'mfa', level: 'warn', title: 'Двофакторний вхід', detail: `Без двофакторного входу: адміністраторів — ${admins.without} з ${admins.total}${staffWithout ? `, іншого персоналу — ${staffWithout}` : ''}.`, fix: '«Налаштування → Безпека входу → Увімкнути»: застосунок-автентифікатор на телефоні (Google Authenticator, Microsoft Authenticator).' });
  else out.push({ id: 'mfa', level: staffWithout ? 'info' : 'ok', title: 'Двофакторний вхід', detail: staffWithout ? `Адміністратори — з двофакторним входом. Персоналу без нього: ${staffWithout}.` : 'Увімкнено в усіх адміністраторів і персоналу.' });

  // 5. З’єднання
  if (!standalone) {
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
    const https = config.lanUrls.length > 0 || /^https:/i.test(config.publicUrl) || config.cookieSecure;
    out.push(https
      ? { id: 'transport', level: 'ok', title: 'Шифрування з’єднання', detail: config.lanUrls.length ? 'Телефони в мережі коледжу працюють через https:// із сертифікатом RODIVA.' : 'Доступ через https://.' }
      : loopback
        ? { id: 'transport', level: 'ok', title: 'Шифрування з’єднання', detail: 'RODIVA відкривається лише на цьому комп’ютері — дані не йдуть мережею.' }
        : { id: 'transport', level: 'warn', title: 'Шифрування з’єднання', detail: 'Сервер доступний у мережі через http:// — паролі й дані йдуть мережею відкрито.', fix: 'Запускайте файлом «-LAN» (https:// з сертифікатом RODIVA) або поставте сервер за HTTPS-проксі.' });
  }

  // 6. Резервні копії
  if (!standalone) {
    const b = await latestBackup();
    const days = b ? (Date.now() - new Date(b.at).getTime()) / 86_400_000 : Infinity;
    out.push(!b
      ? { id: 'backups', level: 'warn', title: 'Резервні копії', detail: process.env.RODIVA_LAUNCHER === '1' ? 'Копій ще немає: лаунчер робить знімок бази щодня під час запуску.' : `У каталозі ${config.backupDir} копій немає.`, fix: 'Зробіть зашифровану копію: node scripts/backup.mjs (див. «Посібник», розділ «Резервні копії») і зберігайте її поза цим комп’ютером.' }
      : days > 8
        ? { id: 'backups', level: 'warn', title: 'Резервні копії', detail: `Остання копія — ${Math.floor(days)} дн. тому (${b.name}).`, fix: 'Запустіть RODIVA лаунчером або зробіть копію вручну: node scripts/backup.mjs.' }
        : { id: 'backups', level: 'ok', title: 'Резервні копії', detail: `Остання копія: ${dayTime(b.at)} (${b.name}). Зашифровану копію для зберігання поза комп’ютером робить node scripts/backup.mjs.` });
    // копії лише на цьому комп’ютері пропадуть разом з ним (поломка диска, крадіжка)
    const offsite = process.env.RODIVA_BACKUP_COPY_DIR;
    out.push(offsite
      ? process.env.RODIVA_BACKUP_ENCRYPTED === '1'
        ? { id: 'backups_offsite', level: 'ok', title: 'Копії поза комп’ютером', detail: `Щоденна копія записується в ${offsite} (зашифрована, перевіряється після запису).` }
        : { id: 'backups_offsite', level: 'fail', title: 'Копії поза комп’ютером', detail: `Папку ${offsite} задано, але копії туди не пишуться: без пароля копія віддала б секрети застосунку кожному, хто має доступ до папки.`, fix: 'Задайте RODIVA_BACKUP_PASSWORD (від 12 символів) у файлі .env і запишіть пароль окремо — без нього копію не відновити.' }
      : { id: 'backups_offsite', level: 'warn', title: 'Копії поза комп’ютером', detail: 'Резервні копії лежать лише на цьому комп’ютері — разом з ним їх можна втратити.', fix: 'У файлі .env задайте RODIVA_BACKUP_COPY_DIR (флешка, мережевий диск або папка OneDrive/Google Диска) і RODIVA_BACKUP_PASSWORD — лаунчер щодня копіюватиме туди зашифровану копію й перевірятиме її.' });
  }

  // 7. Невдалі входи
  const failed = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'auth.login_failed' AND at > now() - interval '1 day'`))?.n ?? 0;
  out.push(failed >= 20
    ? { id: 'logins', level: 'warn', title: 'Спроби входу', detail: `${plural(failed, 'невдала спроба', 'невдалі спроби', 'невдалих спроб')} входу за добу — можливий підбір паролів.`, fix: '«Журнал аудиту» → дія auth.* — подивіться адреси й облікові записи; за потреби заблокуйте користувача чи завершіть сесії.' }
    : { id: 'logins', level: 'ok', title: 'Спроби входу', detail: `${plural(failed, 'невдала спроба', 'невдалі спроби', 'невдалих спроб')} входу за добу. Після 5 спроб за хвилину вхід для облікового запису призупиняється.` });

  // 8. Запити щодо персональних даних
  const overdue = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM privacy_requests WHERE status = 'open' AND created_at < now() - interval '30 days'`))?.n ?? 0;
  out.push(overdue
    ? { id: 'privacy', level: 'warn', title: 'Запити щодо персональних даних', detail: `${plural(overdue, 'запит чекає', 'запити чекають', 'запитів чекають')} відповіді понад 30 днів.`, fix: 'Вкладка «Запити щодо даних».' }
    : { id: 'privacy', level: 'ok', title: 'Запити щодо персональних даних', detail: 'Протермінованих запитів немає.' });

  // 9. Незавершене перше налаштування
  if (!standalone && (await setupNeeded().catch(() => false))) {
    out.push({ id: 'setup', level: 'warn', title: 'Перше налаштування', detail: 'Майстер першого налаштування ще відкритий (захищений кодом із вікна RODIVA).', fix: 'Завершіть налаштування.' });
  }

  // 10. Куди RODIVA передає дані
  const ext: string[] = [];
  if (googleMapsHere() && (await googleMapsKey()).key) ext.push('Google Maps — фрагменти мапи для ділянки, яку переглядають (координати видимої області), без даних користувачів');
  const cs = await loadConsultant().catch(() => null);
  if (cs && cs.provider === 'gemini') ext.push(`Google Gemini (ШІ-консультант) — текст питань і узагальнений опис поля без назв, координат і людей${cs.photos ? '; фото для ШІ-сканера без EXIF і GPS' : ''}`);
  if (cs && cs.provider === 'openai' && cs.baseUrl) ext.push(`Власна модель коледжу (${new URL(cs.baseUrl).host}) — текст питань і узагальнений опис поля`);
  if (config.aiProvider === 'kindwise') ext.push('Kindwise (ШІ-сканер) — фото без EXIF і GPS');
  if (config.aiProvider === 'http' && config.aiApiUrl) ext.push('Модель розпізнавання коледжу (AI_API_URL) — фото без EXIF і GPS');
  if (config.weatherEnabled) ext.push('Open-Meteo — координати господарств і полів для погоди (без даних користувачів)');
  if (config.satelliteEnabled) ext.push('Earth Search (супутникові знімки) — межі ділянок для пошуку знімків');
  if (config.smtpUrl) ext.push('Поштовий сервер — email і текст сповіщень');
  if (config.telegramBotToken && config.telegramMode !== 'off') ext.push('Telegram — текст сповіщень тим, хто підключив бота');
  if (config.vapidPublicKey) ext.push('Служби push браузерів — зашифровані сповіщення (RFC 8291)');
  if (config.inclusiveWebId) ext.push(`Панель доступності InclusiveWeb — сторонній скрипт на кожній сторінці (${new URL(config.inclusiveWebSrc).host}): він бачить усе, що на сторінці; вмикайте, лише якщо довіряєте постачальнику`);
  out.push({ id: 'external', level: 'info', title: 'Куди RODIVA передає дані', detail: ext.length ? ext.join('. ') + '.' : 'Нікуди: усе зберігається на цьому комп’ютері.' });

  // 11. Версії
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  out.push(nodeMajor < 20
    ? { id: 'runtime', level: 'warn', title: 'Node.js', detail: `Node.js ${process.versions.node} — версія без оновлень безпеки.`, fix: 'Встановіть Node.js 22 LTS.' }
    : { id: 'runtime', level: 'ok', title: 'Node.js', detail: `Node.js ${process.versions.node}.` });
  return out;
}

async function status() {
  return { checks: await checks(), last_verify: await lastVerify() };
}

async function verifyAudit(ctx: Ctx) {
  const r = await verifyChain();
  const summary: VerifySummary = { ok: r.ok, checked_at: r.checked_at, sealed: r.sealed, unsealed: r.unsealed, counts: r.counts, head: r.head };
  await tx(async (db) => {
    await query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [LAST_VERIFY, JSON.stringify(summary)], db);
    await audit(db, ctx, { action: 'security.audit_verify', objectType: 'audit', after: { ok: r.ok, sealed: r.sealed, counts: r.counts, head: r.head?.code ?? null } });
  });
  return r;
}

async function checkCode(ctx: Ctx) {
  const b = await ctx.body(v.object({ code: v.string({ min: 3, max: 40 }) }));
  const r = await checkControlCode(b.code);
  if (!r.valid_format) throw unprocessable('Код має вигляд 1532-3fa9c01b77de (номер, дефіс, 12 символів)', [{ path: 'code', message: 'Перевірте код' }]);
  await audit(getPool(), ctx, { action: 'security.code_check', objectType: 'audit', after: { seq: r.seq, found: r.found, match: r.match } });
  return r;
}

export function registerSecurityRoutes(r: Router): void {
  r.get('/api/v1/admin/security', status, { auth: ADMIN });
  r.post('/api/v1/admin/security/verify-audit', verifyAudit, { auth: ADMIN });
  r.post('/api/v1/admin/security/check-code', checkCode, { auth: ADMIN });
}
