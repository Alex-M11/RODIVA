// ШІ-консультант (чат з агрономічних питань) — безпечна версія ідеї «АгроПоле»:
//  • ключ лише на сервері (зашифрований), браузер його не бачить; запити йдуть від сервера;
//  • до моделі йде мінімум: питання й узагальнений опис поля (культура, фаза, ґрунт, попередники, область) —
//    без назви поля, координат, кадастрового номера, людей і вільних нотаток; користувач бачить, що саме піде;
//  • історія розмови сервером не зберігається; в аудиті — лише факт запиту, модель і довжини (для лімітів);
//  • ліміти на хвилину й на добу; доступ — усім або лише персоналу (вирішує адміністратор);
//  • відповідь — навчальна підказка: засоби захисту — лише з Державного реєстру (розділ «Захист рослин»).
import { config } from '../../config.js';
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { HttpError, Router, me, tooMany, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { RateLimiter } from '../../http/rate-limit.js';
import { v } from '../../../../shared/src/validation.js';
import { CONSULTANT_LIMITS, CONSULTANT_PROVIDERS, cleanForPrompt, systemPromptWith, validateTurns, type ChatTurn } from '../../../../shared/src/consultant.js';
import type { Role } from '../../../../shared/src/domain.js';
import { audit } from '../audit/audit.js';
import { getFieldFor, isStaff } from '../access.js';
import { askModel, ConsultantError, testModel } from './providers.js';
import { consultantAllowed, consultantHere, loadConsultant, maskSecret, normalizeBaseUrl, putSetting, sealKey, SETTING_KEYS, type ConsultantSettings } from './settings.js';

const ADMIN: Role[] = ['admin'];
export const consultantLimiter = new RateLimiter(8, 60_000);

const fmtDate = (d: string | Date | null | undefined): string | null => {
  if (!d) return null;
  const s = typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
  const [y, m, dd] = s.split('-');
  return `${dd}.${m}.${y}`;
};

const SOIL_UNITS: Record<string, string> = { ph: '', pct: '%', kg_ha: 'кг/га', mg_kg: 'мг/кг', cmol_kg: 'смоль/кг', g_cm3: 'г/см³' };

const fmtNum = (n: number, digits = 1): string => (Math.round(n * 10 ** digits) / 10 ** digits).toLocaleString('uk-UA').replace(/ /g, ' ');

/** Узагальнений опис поля для моделі. Лише агрономічні факти; рядки з бази очищено й обрізано. */
export async function fieldContext(db: Queryable, user: AuthUser, fieldId: string): Promise<{ text: string; field_name: string }> {
  const f = await getFieldFor(db, user, fieldId, 'read');
  const farm = await one<{ region: string | null }>('SELECT region FROM farms WHERE id = $1', [f.farm_id], db);
  const cycle = await one<any>(
    `SELECT c.status, c.sowing_date, cr.name AS crop, v.name AS variety, pc.name AS predecessor, s.year
       FROM crop_cycles c JOIN crops cr ON cr.id = c.crop_id JOIN seasons s ON s.id = c.season_id
       LEFT JOIN varieties v ON v.id = c.variety_id LEFT JOIN crops pc ON pc.id = c.predecessor_crop_id
      WHERE c.field_id = $1 AND c.status IN ('planned', 'sown')
      ORDER BY s.year DESC, c.created_at DESC LIMIT 1`,
    [fieldId],
    db
  );
  const past = await query<any>(
    `SELECT s.year, cr.name AS crop, (SELECT h.yield_t_ha FROM harvests h WHERE h.crop_cycle_id = c.id ORDER BY h.harvested_on DESC LIMIT 1) AS yield_t_ha
       FROM crop_cycles c JOIN crops cr ON cr.id = c.crop_id JOIN seasons s ON s.id = c.season_id
      WHERE c.field_id = $1 AND c.status = 'harvested'
      ORDER BY s.year DESC LIMIT 3`,
    [fieldId],
    db
  );
  const obs = await one<{ bbch: number; observed_at: Date }>(
    `SELECT bbch, observed_at FROM observations WHERE field_id = $1 AND bbch IS NOT NULL AND status <> 'rejected' ORDER BY observed_at DESC LIMIT 1`,
    [fieldId],
    db
  );
  const soil = await one<{ metrics: any; sampled_at: string; is_simulated: boolean }>('SELECT metrics, sampled_at, is_simulated FROM soil_tests WHERE field_id = $1 ORDER BY sampled_at DESC LIMIT 1', [fieldId], db);

  const lines: string[] = [];
  if (cycle) {
    let l = `Культура: ${cleanForPrompt(cycle.crop, 60)}${cycle.variety ? ` (сорт/гібрид «${cleanForPrompt(cycle.variety, 60)}»)` : ''}`;
    if (cycle.sowing_date) {
      const days = Math.floor((Date.now() - new Date(String(cycle.sowing_date).slice(0, 10)).getTime()) / 86_400_000);
      l += `, посів ${fmtDate(cycle.sowing_date)}${days >= 0 ? ` (${days} дн. тому)` : ''}`;
    } else {
      l += `, посів запланований (сезон ${cycle.year})`;
    }
    lines.push(`${l}.`);
  } else {
    lines.push('Культура на поточний сезон не запланована.');
  }
  if (obs) lines.push(`Фаза за останнім спостереженням: BBCH ${obs.bbch} (${fmtDate(new Date(obs.observed_at))}).`);
  const rot: string[] = [];
  if (cycle?.predecessor) rot.push(`попередник — ${cleanForPrompt(cycle.predecessor, 60)}`);
  for (const p of past) rot.push(`${p.year}: ${cleanForPrompt(p.crop, 60)}${p.yield_t_ha ? `, ${fmtNum(Number(p.yield_t_ha), 2)} т/га` : ''}`);
  if (rot.length) lines.push(`Сівозміна: ${rot.join('; ')}.`);
  const area = Number(f.area_ha);
  lines.push(`Площа: ≈${fmtNum(area, area < 10 ? 1 : 0)} га.${f.soil_type ? ` Ґрунт: ${cleanForPrompt(f.soil_type, 80)}.` : ''}`);
  if (soil && Array.isArray(soil.metrics)) {
    const ms = soil.metrics
      .filter((m: any) => m && typeof m.name === 'string' && Number.isFinite(Number(m.value)))
      .slice(0, 8)
      .map((m: any) => {
        const unit = typeof m.unit === 'string' ? SOIL_UNITS[m.unit] ?? cleanForPrompt(m.unit, 12) : '';
        return `${cleanForPrompt(m.name, 30)} ${fmtNum(Number(m.value), 2)}${unit ? ` ${unit}` : ''}`;
      });
    if (ms.length) lines.push(`Аналіз ґрунту (${fmtDate(soil.sampled_at)}${soil.is_simulated ? ', навчальні дані' : ''}): ${ms.join('; ')}.`);
  }
  if (farm?.region) lines.push(`Регіон: ${cleanForPrompt(farm.region, 60)}.`);
  return { text: lines.join('\n'), field_name: f.name };
}

const dailyLimit = (s: ConsultantSettings, u: AuthUser): number => (u.role === 'student' ? s.studentDaily : s.staffDaily);

async function used24h(userId: string): Promise<number> {
  const r = await one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs WHERE actor_id = $1 AND action = 'consultant.ask' AND at > now() - interval '1 day'`, [userId]);
  return r?.n ?? 0;
}

const allowedFor = (s: ConsultantSettings, u: AuthUser): boolean => isStaff(u) || consultantAllowed(s, u.role);

function providerInfo(s: ConsultantSettings) {
  const p = CONSULTANT_PROVIDERS.find((x) => x.id === s.provider)!;
  return { provider: s.provider, provider_label: p.label, external: s.provider === 'openai' ? null : p.external, model: s.provider === 'off' ? null : s.model };
}

async function status(ctx: Ctx) {
  const u = me(ctx);
  const s = await loadConsultant();
  const enabled = s.provider !== 'off' && Boolean(s.provider === 'openai' ? s.baseUrl && s.model : s.key);
  return {
    available_here: consultantHere(),
    enabled,
    allowed: enabled && allowedFor(s, u),
    audience: s.audience,
    ...providerInfo(s),
    daily_limit: dailyLimit(s, u),
    used_24h: enabled ? await used24h(u.id) : 0,
    limits: CONSULTANT_LIMITS
  };
}

async function context(ctx: Ctx) {
  const u = me(ctx);
  const id = ctx.query.get('field_id');
  if (!id) throw unprocessable('Оберіть поле');
  return fieldContext(getPool(), u, id);
}

const chatSchema = v.object({
  messages: v.array(v.object({ role: v.enum(['user', 'assistant'] as const), text: v.string({ min: 1, max: CONSULTANT_LIMITS.maxMessageChars }) }), { min: 1, max: CONSULTANT_LIMITS.maxMessages }),
  field_id: v.optional(v.nullable(v.uuid()))
});

async function chat(ctx: Ctx) {
  const u = me(ctx);
  const s = await loadConsultant();
  if (s.provider === 'off') throw unprocessable('ШІ-консультанта не ввімкнено — адміністратор може зробити це в «Налаштуваннях коледжу»');
  if (!allowedFor(s, u)) throw new HttpError(403, 'У цьому коледжі ШІ-консультант доступний лише викладачам і агроному', 'forbidden');
  if (!consultantLimiter.hit(`u:${u.id}`)) throw tooMany('Забагато питань за хвилину — зачекайте трохи', consultantLimiter.retryAfterSec(`u:${u.id}`));
  const b = await ctx.body(chatSchema);
  const turns: ChatTurn[] = b.messages.map((m) => ({ role: m.role, text: m.text.trim() }));
  const bad = validateTurns(turns);
  if (bad) throw unprocessable(bad);
  const limit = dailyLimit(s, u);
  const used = await used24h(u.id);
  if (used >= limit) throw tooMany(`Ліміт ${limit} відповідей за добу вичерпано — продовжте завтра або зверніться до агронома`, 3600);
  const ctxText = b.field_id ? (await fieldContext(getPool(), u, b.field_id)).text : null;
  const started = Date.now();
  try {
    const ans = await askModel(s, systemPromptWith(ctxText), turns, AbortSignal.timeout(config.consultantTimeoutMs));
    const ms = Date.now() - started;
    await tx(async (db) =>
      audit(db, ctx, {
        action: 'consultant.ask',
        objectType: b.field_id ? 'field' : 'consultant',
        objectId: b.field_id ?? null,
        after: { provider: s.provider, model: ans.model, chars_in: turns[turns.length - 1].text.length, chars_out: ans.text.length, turns: turns.length, with_field: Boolean(b.field_id), ms, truncated: ans.truncated }
      })
    );
    return { reply: ans.text, truncated: ans.truncated, model: ans.model, provider: s.provider, used_24h: used + 1, daily_limit: limit, context: ctxText };
  } catch (e) {
    if (!(e instanceof ConsultantError)) {
      console.error('[consultant]', e);
      throw new HttpError(502, 'Не вдалося отримати відповідь ШІ — спробуйте пізніше', 'consultant_failed');
    }
    await audit(getPool(), ctx, { action: 'consultant.error', objectType: 'consultant', after: { provider: s.provider, model: s.model, code: e.code } }).catch(() => undefined);
    throw new HttpError(e.code === 'quota' ? 429 : e.code === 'config' ? 422 : 502, e.message, `consultant_${e.code}`);
  }
}

function adminView(s: ConsultantSettings) {
  return {
    available_here: consultantHere(),
    provider: s.provider,
    model: s.model,
    base_url: s.baseUrl,
    key_set: Boolean(s.key),
    key_masked: s.key ? maskSecret(s.key) : null,
    key_source: s.keySource,
    key_unreadable: s.keyUnreadable,
    audience: s.audience,
    student_daily: s.studentDaily,
    staff_daily: s.staffDaily,
    photos: s.photos,
    adults_confirmed: s.adultsConfirmed,
    providers: CONSULTANT_PROVIDERS
  };
}

const settingsSchema = v.object({
  provider: v.optional(v.enum(['off', 'gemini', 'openai'] as const)),
  model: v.optional(v.string({ max: 80 })),
  base_url: v.optional(v.nullable(v.string({ max: 300 }))),
  // null — прибрати власний ключ
  key: v.optional(v.nullable(v.string({ max: 300 }))),
  audience: v.optional(v.enum(['all', 'staff'] as const)),
  student_daily: v.optional(v.number({ int: true, min: 0, max: 1000 })),
  staff_daily: v.optional(v.number({ int: true, min: 0, max: 5000 })),
  photos: v.optional(v.boolean()),
  /** адміністратор підтверджує, що всім користувачам-студентам виповнилося 18 (потрібно для Gemini зі студентами) */
  adults_confirmed: v.optional(v.boolean()),
  /** false — зберегти без пробного запиту (наприклад, модель зараз недоступна) */
  test: v.optional(v.boolean())
});

async function getAdmin() {
  return adminView(await loadConsultant());
}

async function updateAdmin(ctx: Ctx) {
  if (!consultantHere()) throw unprocessable('В автономній версії ШІ-консультант недоступний');
  const b = await ctx.body(settingsSchema);
  const before = await loadConsultant();
  const next: ConsultantSettings = { ...before };
  if (b.provider !== undefined) next.provider = b.provider;
  if (b.model !== undefined) {
    const m = b.model.trim();
    if (m && !/^[A-Za-z0-9._:/-]{2,80}$/.test(m)) throw unprocessable('Назва моделі: латиниця, цифри, крапка, дефіс (наприклад gemini-3.8-flash)', [{ path: 'model', message: 'Перевірте назву' }]);
    next.model = m;
  }
  if (b.base_url !== undefined) {
    if (b.base_url === null || !b.base_url.trim()) next.baseUrl = null;
    else {
      const u = normalizeBaseUrl(b.base_url);
      if (!u) throw unprocessable('Адреса сервера моделі: http(s)://адреса:порт/v1, без логіна й параметрів', [{ path: 'base_url', message: 'Перевірте адресу' }]);
      next.baseUrl = u;
    }
  }
  if (b.key !== undefined) {
    const k = b.key?.trim() ?? '';
    if (k && !/^[\x21-\x7e]{8,300}$/.test(k)) throw unprocessable('Ключ має складатися з латинських символів без пробілів', [{ path: 'key', message: 'Перевірте ключ' }]);
    next.key = k || null;
    next.keySource = k ? 'settings' : null;
  }
  if (b.audience !== undefined) next.audience = b.audience;
  if (b.student_daily !== undefined) next.studentDaily = b.student_daily;
  if (b.staff_daily !== undefined) next.staffDaily = b.staff_daily;
  if (b.photos !== undefined) next.photos = b.photos;
  if (b.adults_confirmed !== undefined) next.adultsConfirmed = b.adults_confirmed;
  if (next.provider === 'gemini' && next.audience === 'all' && !next.adultsConfirmed) {
    throw unprocessable('Умови Gemini API забороняють користувачів до 18 років. Для студентів підтвердьте, що всім виповнилося 18, або підключіть власну модель коледжу', [{ path: 'audience', message: 'Потрібне підтвердження віку' }]);
  }
  if (next.provider === 'gemini' && !next.key) throw unprocessable('Для Gemini потрібен ключ API (Google AI Studio → Get API key)', [{ path: 'key', message: 'Вставте ключ' }]);
  if (next.provider === 'gemini' && !next.model) throw unprocessable('Вкажіть модель', [{ path: 'model', message: 'Вкажіть модель' }]);
  if (next.provider === 'openai' && (!next.baseUrl || !next.model)) throw unprocessable('Для власної моделі потрібні адреса сервера й назва моделі', [{ path: next.baseUrl ? 'model' : 'base_url', message: 'Заповніть' }]);
  if (next.photos && next.provider !== 'gemini') next.photos = false;

  let test: Awaited<ReturnType<typeof testModel>> | null = null;
  const connectionChanged = b.provider !== undefined || b.model !== undefined || b.base_url !== undefined || b.key !== undefined;
  if (next.provider !== 'off' && b.test !== false && connectionChanged) {
    try {
      test = await testModel(next);
    } catch (e) {
      if (e instanceof ConsultantError) throw unprocessable(`Пробний запит не вдався: ${e.message}`, [{ path: e.code === 'model' ? 'model' : e.code === 'unavailable' ? 'base_url' : 'key', message: e.message }]);
      throw e;
    }
  }
  await tx(async (db) => {
    if (b.provider !== undefined) await putSetting(db, SETTING_KEYS.provider, next.provider);
    if (b.model !== undefined) await putSetting(db, SETTING_KEYS.model, next.model || null);
    if (b.base_url !== undefined) await putSetting(db, SETTING_KEYS.baseUrl, next.baseUrl);
    if (b.key !== undefined) await putSetting(db, SETTING_KEYS.key, next.key ? sealKey(next.key) : null);
    if (b.audience !== undefined) await putSetting(db, SETTING_KEYS.audience, next.audience);
    if (b.student_daily !== undefined) await putSetting(db, SETTING_KEYS.studentDaily, String(next.studentDaily));
    if (b.staff_daily !== undefined) await putSetting(db, SETTING_KEYS.staffDaily, String(next.staffDaily));
    if (b.photos !== undefined || (before.photos && !next.photos)) await putSetting(db, SETTING_KEYS.photos, next.photos ? 'on' : 'off');
    if (b.adults_confirmed !== undefined) await putSetting(db, SETTING_KEYS.adults, next.adultsConfirmed ? 'yes' : null);
    const view = (s: ConsultantSettings) => ({ provider: s.provider, model: s.model, base_url: s.baseUrl, key: s.key ? maskSecret(s.key) : null, audience: s.audience, adults_confirmed: s.adultsConfirmed, student_daily: s.studentDaily, staff_daily: s.staffDaily, photos: s.photos });
    await audit(db, ctx, { action: 'settings.consultant', objectType: 'settings', before: view(before), after: { ...view(next), tested: Boolean(test) } });
  });
  return { ...adminView(await loadConsultant()), test };
}

export function registerConsultantRoutes(r: Router): void {
  r.get('/api/v1/consultant/status', status, { auth: true });
  r.get('/api/v1/consultant/context', context, { auth: true });
  r.post('/api/v1/consultant/chat', chat, { auth: true });
  r.get('/api/v1/admin/consultant', getAdmin, { auth: ADMIN });
  r.patch('/api/v1/admin/consultant', updateAdmin, { auth: ADMIN });
}
