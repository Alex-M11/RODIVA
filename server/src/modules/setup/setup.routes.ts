// Перший запуск робочої установки (без демо-даних): назва коледжу, господарство й місце на мапі.
// Головний адміністратор — admin@rodiva.local з паролем Pole-2026-ADMIN (shared/domain.ts); RODIVA нагадує
// змінити пароль і email після входу. Доступний лише, поки в базі немає жодного користувача.
// Захист від «перехоплення» нового сервера: потрібен код налаштування — SETUP_TOKEN або згенерований під час
// старту й показаний у вікні сервера (лаунчер відкриває браузер одразу з кодом). В автономній версії код не потрібен:
// там сервер і браузер — одна вкладка.
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { config } from '../../config.js';
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { HttpError, Router, conflict, created, tooMany, unprocessable, type Ctx } from '../../http/core.js';
import { limiters } from '../../http/rate-limit.js';
import { v } from '../../../../shared/src/validation.js';
import { passwordProblem } from '../../../../shared/src/validation.js';
import { hashPassword } from '../identity/passwords.js';
import { createSession, SESSION_COOKIE } from '../identity/sessions.js';
import { CONSENT_VERSION, cookieOpts, profile } from '../identity/auth.routes.js';
import { audit } from '../audit/audit.js';
import { ensureSeason } from '../agronomy/agronomy.routes.js';
import { ensureReferenceData } from '../../db/reference.js';
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD } from '../../../../shared/src/domain.js';
import { newPasswordProblem, passwordPolicy, privacyInfo } from '../settings/policy.js';

let generatedToken: string | null = null;

export const tokenRequired = (): boolean => config.env !== 'standalone';

/** Код налаштування: зі змінної SETUP_TOKEN або згенерований один раз за життя процесу (8 символів, без схожих літер). */
export function setupToken(): string {
  if (config.setupToken) return config.setupToken;
  if (!generatedToken) {
    const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 8; i++) s += abc[randomInt(abc.length)];
    generatedToken = `${s.slice(0, 4)}-${s.slice(4)}`;
  }
  return generatedToken;
}

const norm = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, '');

function tokenOk(given: string | undefined): boolean {
  if (!tokenRequired()) return true;
  if (!given) return false;
  const a = createHash('sha256').update(norm(given)).digest();
  const b = createHash('sha256').update(norm(setupToken())).digest();
  return timingSafeEqual(a, b);
}

export async function setupNeeded(db?: Queryable): Promise<boolean> {
  const r = await one<{ n: number }>('SELECT count(*)::int AS n FROM users', [], db);
  return (r?.n ?? 0) === 0;
}

async function setting(key: string): Promise<string | null> {
  return (await one<{ value: string }>('SELECT value FROM app_settings WHERE key = $1', [key]))?.value ?? null;
}

/** Сезон, що триває: з 1 серпня починається наступний (осінній посів озимих). */
export function currentSeasonYear(now = new Date()): number {
  return now.getUTCMonth() >= 7 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('uk-UA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const setupSchema = v.object({
  token: v.optional(v.string({ max: 64 })),
  org_name: v.string({ min: 2, max: 120 }),
  farm_name: v.string({ min: 2, max: 120 }),
  region: v.optional(v.nullable(v.string({ max: 120 }))),
  timezone: v.optional(v.string({ min: 3, max: 64 })),
  center_lat: v.optional(v.nullable(v.number({ min: -90, max: 90 }))),
  center_lon: v.optional(v.nullable(v.number({ min: -180, max: 180 }))),
  // необов'язково: без нього створюється головний адміністратор за замовчуванням
  admin: v.optional(
    v.object({
      display_name: v.string({ min: 2, max: 80 }),
      email: v.email(),
      password: v.string({ min: 1, max: 200, trim: false })
    })
  ),
  consent: v.literal(true)
});

async function status() {
  const needed = await setupNeeded();
  const demoSeeded = (await setting('demo.seeded')) === 'true';
  return {
    needed,
    token_required: needed && tokenRequired(),
    org_name: await setting('org.name'),
    demo_hint: config.showDemoHint && demoSeeded,
    // демо-дані для ознайомлення — лише в порожній базі (у робочій установці вони не потрібні)
    demo_available: needed,
    // режим LAN: адреса для телефонів — QR-коди й посилання з комп’ютера ведуть на неї, а не на localhost
    lan_url: config.lanUrls[0] ?? null,
    // підказки у формах пароля й реквізити в політиці конфіденційності (для всіх, ще до входу)
    password_min: (await passwordPolicy()).min,
    privacy: await privacyInfo()
  };
}

async function complete(ctx: Ctx) {
  if (!limiters.sensitiveIp.hit(`setup:${ctx.ip}`)) throw tooMany();
  const b = await ctx.body(setupSchema);
  if (!tokenOk(b.token)) throw new HttpError(403, 'Неправильний код налаштування. Його показано у вікні, де запущено RODIVA.', 'setup_token');
  if (b.admin) {
    // та сама політика, що й для зміни пароля: мінімальна довжина з налаштувань, опубліковані й (якщо ввімкнено) поширені паролі
    const pw = passwordProblem(b.admin.password, b.admin.email) ?? (await newPasswordProblem(b.admin.password));
    if (pw) throw unprocessable(pw, [{ path: 'admin.password', message: pw }]);
  }
  const admin = b.admin ?? { display_name: 'Адміністратор RODIVA', email: DEFAULT_ADMIN_EMAIL, password: DEFAULT_ADMIN_PASSWORD };
  const tz = b.timezone ?? 'Europe/Kyiv';
  if (!validTimezone(tz)) throw unprocessable('Невідомий часовий пояс', [{ path: 'timezone', message: 'Невідомий часовий пояс' }]);
  if ((b.center_lat == null) !== (b.center_lon == null)) throw unprocessable('Вкажіть обидві координати або жодної');
  const hash = await hashPassword(admin.password);
  const result = await tx(async (db) => {
    // перший рядок — «замок»: друга одночасна спроба впреться в унікальний ключ і не створить другого адміністратора
    await query(`INSERT INTO app_settings (key, value) VALUES ('setup.done', $1)`, [new Date().toISOString()], db).catch(() => {
      throw conflict('RODIVA вже налаштовано. Увійдіть під своїм акаунтом.');
    });
    if (!(await setupNeeded(db))) throw conflict('RODIVA вже налаштовано. Увійдіть під своїм акаунтом.');
    await ensureReferenceData(db);
    const u = await one<{ id: string }>(
      `INSERT INTO users (email, display_name, role, password_hash, consent_version, consent_at, password_is_default, password_must_change) VALUES ($1, $2, 'admin', $3, $4, now(), $5, $5) RETURNING id`,
      [admin.email, admin.display_name, hash, CONSENT_VERSION, !b.admin],
      db
    );
    const farm = await one<{ id: string }>(
      `INSERT INTO farms (name, type, region, timezone, responsible_user_id, created_by, center_lat, center_lon)
       VALUES ($1, 'educational', $2, $3, $4, $4, $5, $6) RETURNING id`,
      [b.farm_name, b.region ?? null, tz, u!.id, b.center_lat ?? null, b.center_lon ?? null],
      db
    );
    await query('INSERT INTO farm_members (farm_id, user_id) VALUES ($1, $2)', [farm!.id, u!.id], db);
    const year = currentSeasonYear();
    await ensureSeason(db, farm!.id, year);
    await ensureSeason(db, farm!.id, year + 1);
    await query(`INSERT INTO app_settings (key, value) VALUES ('org.name', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [b.org_name], db);
    const s = await createSession(db, { id: u!.id, role: 'admin' }, { ip: ctx.ip, userAgent: String(ctx.req.headers['user-agent'] ?? '') });
    await audit(db, ctx, { action: 'setup.complete', objectType: 'farm', objectId: farm!.id, after: { org_name: b.org_name, farm_name: b.farm_name, admin: admin.email, default_admin: !b.admin, timezone: tz } }, { id: u!.id, role: 'admin' });
    return { userId: u!.id, session: s };
  });
  ctx.setCookie(SESSION_COOKIE, result.session.token, cookieOpts(result.session.maxAgeSec));
  return created(await profile(result.userId, result.session.id));
}

/** Демо-дані для ознайомлення — лише в порожній базі й з тим самим кодом налаштування. */
async function demo(ctx: Ctx) {
  if (!limiters.sensitiveIp.hit(`setup:${ctx.ip}`)) throw tooMany();
  const b = await ctx.body(v.object({ token: v.optional(v.string({ max: 64 })) }));
  if (!tokenOk(b.token)) throw new HttpError(403, 'Неправильний код налаштування. Його показано у вікні, де запущено RODIVA.', 'setup_token');
  const { seed, uniqueAdminPassword } = await import('../../db/seed.js');
  // на сервері (доступному іншим) у демо-адміністратора унікальний пароль, якого ніхто не знає: майстер одразу
  // відкриває сесію адміністратора тому, хто тримає код налаштування, і той задає власний пароль. Ніхто інший
  // з мережі не може ввійти ним першим. В автономній версії на одному пристрої демо лишається «як є».
  const server = config.env !== 'standalone';
  const temp = server ? uniqueAdminPassword() : undefined;
  // одна транзакція з тим самим «замком», що й у звичайного майстра: другий одночасний запит (демо чи звичайне
  // налаштування) впреться в унікальний ключ setup.done і нічого не змінить — ні даних, ні пароля
  const result = await tx(async (db) => {
    await query(`INSERT INTO app_settings (key, value) VALUES ('setup.done', $1)`, [new Date().toISOString()], db).catch(() => {
      throw conflict('RODIVA вже налаштовано — демо-дані додаються лише в порожню базу.');
    });
    if (!(await setupNeeded(db))) throw conflict('RODIVA вже налаштовано — демо-дані додаються лише в порожню базу.');
    const r = await seed({ quiet: true, db, ...(temp ? { adminPassword: temp } : {}) });
    if (!server) return { admin: r.users.admin, session: null };
    await query('UPDATE users SET password_must_change = true WHERE id = $1', [r.users.admin], db);
    const s = await createSession(db, { id: r.users.admin, role: 'admin' }, { ip: ctx.ip, userAgent: String(ctx.req.headers['user-agent'] ?? '') });
    await audit(db, ctx, { action: 'setup.demo', objectType: 'user', objectId: r.users.admin, after: { unique_admin_password: true } }, { id: r.users.admin, role: 'admin' });
    return { admin: r.users.admin, session: s };
  });
  if (!result.session) return { ok: true, demo: true };
  // сесія й тимчасовий пароль — лише після підтвердженого налаштування і лише тому, хто ввів код
  ctx.setCookie(SESSION_COOKIE, result.session.token, cookieOpts(result.session.maxAgeSec));
  return { ok: true, demo: true, profile: await profile(result.admin, result.session.id), admin_password: temp };
}

export function registerSetupRoutes(r: Router): void {
  r.get('/api/v1/setup/status', () => status());
  r.post('/api/v1/setup', complete);
  r.post('/api/v1/setup/demo', demo);
}
