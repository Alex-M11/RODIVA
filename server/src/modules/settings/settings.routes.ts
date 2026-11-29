// Налаштування коледжу (адміністратор): назва, навчальні господарства (назва, область, часовий пояс, місце на мапі)
// і ключ Google Maps Platform для підкладки мапи.
// Ключ мапи — «браузерний»: його бачить кожен браузер, що показує мапу, тож захищає його не таємність, а обмеження
// в Google Cloud Console (лише Map Tiles API і лише адреса RODIVA). Тому він зберігається в базі звичайним рядком
// і видається лише користувачам після входу. В автономній версії (файл з диска) Google Maps не вмикається:
// сторінка file:// не надсилає адресу сайту, і обмежений за адресою ключ там не працює.
import { one, query, tx } from '../../db/pool.js';
import { Router, idParam, notFound, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import type { Role } from '../../../../shared/src/domain.js';
import { config } from '../../config.js';
import { audit } from '../audit/audit.js';
import { accessEmails, passwordPolicy, privacyInfo, saveAccessEmails, savePasswordPolicy, savePrivacyInfo } from './policy.js';

const ADMIN: Role[] = ['admin'];
const KEY_SETTING = 'maps.google_key';
/** Ключі Google API: «AIza» + 35 символів; допускаємо й інші довжини з того самого алфавіту. */
const KEY_RE = /^[A-Za-z0-9_-]{30,60}$/;

export const googleMapsHere = (): boolean => config.env !== 'standalone';

async function setting(key: string): Promise<string | null> {
  return (await one<{ value: string }>('SELECT value FROM app_settings WHERE key = $1', [key]))?.value ?? null;
}

async function putSetting(db: Parameters<typeof query>[2], key: string, value: string | null): Promise<void> {
  if (value === null) await query('DELETE FROM app_settings WHERE key = $1', [key], db);
  else await query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value], db);
}

/** Чинний ключ: з налаштувань адміністратора, інакше зі змінної GOOGLE_MAPS_API_KEY. */
export async function googleMapsKey(): Promise<{ key: string | null; source: 'settings' | 'env' | null }> {
  const own = await setting(KEY_SETTING);
  if (own) return { key: own, source: 'settings' };
  if (config.googleMapsKey) return { key: config.googleMapsKey, source: 'env' };
  return { key: null, source: null };
}

export const maskKey = (k: string): string => (k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : '••••');

async function mapsConfig() {
  if (!googleMapsHere()) return { provider: 'free', google_key: null, reason: 'standalone' };
  const { key } = await googleMapsKey();
  return { provider: key ? 'google' : 'free', google_key: key, reason: key ? null : 'no_key' };
}

async function getSettings() {
  const { key, source } = await googleMapsKey();
  const farms = await query(
    `SELECT id, name, type, region, timezone, center_lat, center_lon,
            (SELECT count(*)::int FROM fields f WHERE f.farm_id = farms.id AND f.archived_at IS NULL) AS fields,
            (SELECT avg(f.centroid_lat) FROM fields f WHERE f.farm_id = farms.id AND f.archived_at IS NULL) AS fields_lat,
            (SELECT avg(f.centroid_lon) FROM fields f WHERE f.farm_id = farms.id AND f.archived_at IS NULL) AS fields_lon
       FROM farms WHERE type <> 'virtual' ORDER BY name`
  );
  return {
    org_name: await setting('org.name'),
    farms,
    // адреси для телефонів у мережі (режим LAN) — їх теж треба дозволити в обмеженнях ключа Google
    lan_urls: config.lanUrls,
    // сторінка «RODIVA на телефоні» (http://…:порт) — з неї телефон бере сертифікат і переходить на https://
    phone_urls: config.lanUrls.map((u) => {
      try {
        return `http://${new URL(u).hostname}:${config.port}`;
      } catch {
        return null;
      }
    }).filter(Boolean),
    maps: {
      available_here: googleMapsHere(),
      google_key_set: Boolean(key),
      google_key_masked: key ? maskKey(key) : null,
      source
    },
    password_policy: await passwordPolicy(),
    privacy: await privacyInfo(),
    // листи про запити на доступ: налаштування й чи взагалі налаштовано пошту
    access_emails: await accessEmails(),
    email_configured: Boolean(config.smtpUrl)
  };
}

const settingsSchema = v.object({
  org_name: v.optional(v.string({ min: 2, max: 120 })),
  // null — прибрати власний ключ (лишиться ключ зі змінної середовища, якщо він є)
  google_maps_key: v.optional(v.nullable(v.string({ max: 100 }))),
  password_policy: v.optional(
    v.object({
      min: v.optional(v.number({ int: true, min: 4, max: 64 })),
      lockAttempts: v.optional(v.number({ int: true, min: 0, max: 50 })),
      blockCommon: v.optional(v.boolean()),
      lockMinutes: v.optional(v.number({ int: true, min: 1, max: 1440 }))
    })
  ),
  access_emails: v.optional(v.boolean()),
  privacy: v.optional(
    v.object({
      controller: v.optional(v.nullable(v.string({ max: 200 }))),
      officer: v.optional(v.nullable(v.string({ max: 200 }))),
      contact: v.optional(v.nullable(v.string({ max: 300 }))),
      address: v.optional(v.nullable(v.string({ max: 300 }))),
      retention: v.optional(v.nullable(v.string({ max: 2000 })))
    })
  )
});

async function updateSettings(ctx: Ctx) {
  const b = await ctx.body(settingsSchema);
  if (b.google_maps_key != null && !KEY_RE.test(b.google_maps_key.trim())) {
    throw unprocessable('Це не схоже на ключ Google API (зазвичай починається з «AIza» і має 39 символів)', [{ path: 'google_maps_key', message: 'Перевірте ключ' }]);
  }
  await tx(async (db) => {
    const before = { org_name: await setting('org.name'), google_maps_key: (await setting(KEY_SETTING)) ? 'задано' : null, login_policy: await passwordPolicy(), privacy: await privacyInfo() };
    if (b.org_name !== undefined) await putSetting(db, 'org.name', b.org_name);
    if (b.google_maps_key !== undefined) await putSetting(db, KEY_SETTING, b.google_maps_key === null ? null : b.google_maps_key.trim());
    if (b.password_policy) await savePasswordPolicy(db, b.password_policy);
    if (b.privacy) await savePrivacyInfo(db, b.privacy as Record<string, string | null>);
    if (b.access_emails !== undefined) await saveAccessEmails(db, b.access_emails);
    await audit(db, ctx, {
      action: 'settings.update',
      objectType: 'settings',
      before,
      after: {
        ...(b.org_name !== undefined ? { org_name: b.org_name } : {}),
        ...(b.google_maps_key !== undefined ? { google_maps_key: b.google_maps_key ? maskKey(b.google_maps_key.trim()) : null } : {}),
        ...(b.password_policy ? { login_policy: b.password_policy } : {}),
        ...(b.privacy ? { privacy: b.privacy } : {}),
        ...(b.access_emails !== undefined ? { access_emails: b.access_emails } : {})
      }
    });
  });
  return getSettings();
}

const farmSchema = v.object({
  name: v.optional(v.string({ min: 2, max: 120 })),
  region: v.optional(v.nullable(v.string({ max: 120 }))),
  timezone: v.optional(v.string({ min: 3, max: 64 })),
  center_lat: v.optional(v.nullable(v.number({ min: -90, max: 90 }))),
  center_lon: v.optional(v.nullable(v.number({ min: -180, max: 180 })))
});

async function updateFarm(ctx: Ctx) {
  const id = idParam(ctx);
  const b = await ctx.body(farmSchema);
  if ((b.center_lat === undefined) !== (b.center_lon === undefined) || (b.center_lat === null) !== (b.center_lon === null)) {
    throw unprocessable('Вкажіть обидві координати або жодної', [{ path: 'center_lat', message: 'Потрібні широта й довгота' }]);
  }
  if (b.timezone) {
    try {
      new Intl.DateTimeFormat('uk-UA', { timeZone: b.timezone });
    } catch {
      throw unprocessable('Невідомий часовий пояс', [{ path: 'timezone', message: 'Невідомий часовий пояс' }]);
    }
  }
  return tx(async (db) => {
    const f = await one<Record<string, unknown>>('SELECT id, name, region, timezone, center_lat, center_lon FROM farms WHERE id = $1 FOR UPDATE', [id], db);
    if (!f) throw notFound('Господарство не знайдено');
    const next = { ...f, ...Object.fromEntries(Object.entries(b).filter(([, x]) => x !== undefined)) };
    await query('UPDATE farms SET name = $2, region = $3, timezone = $4, center_lat = $5, center_lon = $6, updated_at = now() WHERE id = $1', [id, next.name, next.region, next.timezone, next.center_lat, next.center_lon], db);
    await audit(db, ctx, { action: 'farm.update', objectType: 'farm', objectId: id, before: f, after: next });
    return { farm: next };
  });
}

export function registerSettingsRoutes(r: Router): void {
  r.get('/api/v1/maps/config', () => mapsConfig(), { auth: true });
  r.get('/api/v1/admin/settings', () => getSettings(), { auth: ADMIN });
  r.patch('/api/v1/admin/settings', updateSettings, { auth: ADMIN });
  r.patch('/api/v1/admin/farms/:id', updateFarm, { auth: ADMIN });
}

