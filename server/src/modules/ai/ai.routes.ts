// ШІ-сканер у режимі «підказка» (ТЗ §5.17, §30, §27.3): фото → до 3 гіпотез з упевненістю й версією моделі;
// нижче порогу — «не вдалося розпізнати» і визначник; запис стає фактом лише після підтвердження агрономом.
import { config } from '../../config.js';
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { Router, conflict, created, forbidden, idParam, intQuery, me, notFound, rawReply, tooMany, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { limiters } from '../../http/rate-limit.js';
import { v } from '../../../../shared/src/validation.js';
import { AI_TASKS, aiQuality, isRecognized, toHypotheses, type AiTask, type GuideKind, type Hypothesis } from '../../../../shared/src/guide.js';
import { audit } from '../audit/audit.js';
import { getFieldFor, isStaff, REVIEWERS } from '../access.js';
import { readPhotoData } from '../photos/store.js';
import { createObservation } from '../observations/observations.service.js';
import { loadGuide } from './guide.routes.js';
import { AiServiceError, activeProvider } from './providers.js';

const taskIds = AI_TASKS.map((t) => t.id);

async function ensureModel(db: Queryable, provider: string, m: { name: string; version: string; task: string }, demo: boolean): Promise<string> {
  const row = await one<{ id: string }>(
    `INSERT INTO ai_models (provider, task, name, version, classes_ref, metrics_json, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (provider, task, name, version) DO UPDATE SET provider = EXCLUDED.provider RETURNING id`,
    [provider, m.task, m.name.slice(0, 100), m.version.slice(0, 200), 'guide_entries (довідник-визначник RODIVA)',
      JSON.stringify(demo ? { note: 'Демонстраційна модель за кольором кадру; на тестовому наборі коледжу не оцінювалась і видів не розрізняє.' } : {}),
      demo ? 'testing' : 'active'],
    db
  );
  return row!.id;
}

const DET_SELECT = `d.*, d.confidence::float8 AS confidence, d.threshold::float8 AS threshold, m.provider, m.name AS model_name, m.version AS model_version, m.status AS model_status,
  vu.display_name AS verified_by_name, g.name AS verified_name, f.name AS field_name`;
const DET_FROM = `ai_detections d JOIN ai_models m ON m.id = d.model_id LEFT JOIN users vu ON vu.id = d.verified_by
  LEFT JOIN guide_entries g ON g.id = d.verified_class LEFT JOIN fields f ON f.id = d.field_id`;

function publicDetection(d: any) {
  return {
    id: d.id, task: d.task, created_at: d.created_at, photo_id: d.photo_id, field_id: d.field_id, field_name: d.field_name ?? null,
    model: { provider: d.provider, name: d.model_name, version: d.model_version, status: d.model_status, demo: d.provider === 'demo' },
    hypotheses: d.top_k_json as Hypothesis[], recognized: d.recognized, confidence: d.confidence, threshold: d.threshold,
    quality: d.quality, status: d.status, user_choice: d.user_choice, observation_id: d.observation_id, error: d.error,
    verified_class: d.verified_class, verified_name: d.verified_name ?? null, verified_by_name: d.verified_by_name ?? null, verified_at: d.verified_at
  };
}

async function canSeeDetection(db: Queryable, user: AuthUser, d: any): Promise<boolean> {
  if (d.user_id === user.id) return true;
  if (!d.observation_id || !isStaff(user)) return false;
  const o = await one<{ field_id: string }>('SELECT field_id FROM observations WHERE id = $1', [d.observation_id], db);
  if (!o) return false;
  try {
    await getFieldFor(db, user, o.field_id, 'read');
    return true;
  } catch {
    return false;
  }
}

async function status(ctx: Ctx) {
  const user = me(ctx);
  const p = await activeProvider(user.role);
  return {
    enabled: Boolean(p),
    provider: p?.id ?? 'off',
    demo: p?.demo ?? false,
    external_service: p?.external ?? null,
    threshold: config.aiThreshold,
    max_hypotheses: 3,
    per_hour: config.aiDetectionsPerHour
  };
}

const featuresSchema = v.optional(v.nullable(v.object({
  hue: v.array(v.number({ min: 0, max: 1 }), { min: 12, max: 12 }),
  brightness: v.number({ min: 0, max: 255 }),
  sharpness: v.number({ min: 0, max: 1e7 }),
  plant_share: v.number({ min: 0, max: 1 }),
  width: v.optional(v.number({ int: true, min: 1, max: 20000 })),
  height: v.optional(v.number({ int: true, min: 1, max: 20000 }))
})));

const detectSchema = v.object({
  photo_id: v.uuid(),
  task: v.enum(taskIds),
  field_id: v.optional(v.nullable(v.uuid())),
  features: featuresSchema,
  quality_hints: v.optional(v.array(v.string({ max: 200 }), { max: 5 }))
});

async function detect(ctx: Ctx) {
  const user = me(ctx);
  const provider = await activeProvider(user.role);
  if (!provider) throw unprocessable('ШІ-сканер вимкнено адміністратором — скористайтеся довідником-визначником');
  if (!limiters.ai.hit(`u:${user.id}`)) throw tooMany('Забагато розпізнавань за хвилину — зачекайте трохи');
  const b = await ctx.body(detectSchema);
  const db = getPool();
  const hour = await one<{ n: number }>(`SELECT count(*)::int AS n FROM ai_detections WHERE user_id = $1 AND created_at > now() - interval '1 hour'`, [user.id]);
  if ((hour?.n ?? 0) >= config.aiDetectionsPerHour) throw tooMany(`Ліміт ${config.aiDetectionsPerHour} розпізнавань на годину — продовжте з довідником-визначником`, 600);
  const photo = await one('SELECT * FROM photos WHERE id = $1 AND deleted_at IS NULL', [b.photo_id]);
  if (!photo || photo.owner_id !== user.id) throw notFound('Фото не знайдено — завантажте його ще раз');
  if (b.field_id) await getFieldFor(db, user, b.field_id, 'read');
  const image = await readPhotoData(photo.storage_key);
  if (!image) throw notFound('Файл фото відсутній у сховищі');
  const entries = await loadGuide(db);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.aiTimeoutMs);
  const started = Date.now();
  let out: Awaited<ReturnType<typeof provider.classify>> | null = null;
  let error: string | null = null;
  try {
    out = await provider.classify({ task: b.task as AiTask, image, mime: photo.mime, features: (b.features as any) ?? null }, entries, ctrl.signal);
  } catch (e) {
    if (!(e instanceof AiServiceError)) console.error('[ai]', e);
    error = e instanceof AiServiceError ? e.message : 'Не вдалося виконати розпізнавання';
  } finally {
    clearTimeout(timer);
  }
  const allowedKinds: GuideKind[] = b.task === 'unknown' ? ['pest', 'disease', 'weed'] : [b.task as GuideKind];
  const hyps = out ? toHypotheses(out.predictions, entries.filter((e) => allowedKinds.includes(e.kind))) : [];
  const recognized = !error && isRecognized(hyps, config.aiThreshold);
  const model = out?.model ?? { name: provider.id === 'demo' ? 'rodiva-demo-colour' : provider.id, version: 'n/a', task: b.task === 'unknown' ? 'any' : b.task };
  const consent = await one<{ photo_training_consent: boolean }>('SELECT photo_training_consent FROM users WHERE id = $1', [user.id]);
  return tx(async (txdb) => {
    const modelId = await ensureModel(txdb, provider.id, model, provider.demo);
    const quality = { features: b.features ?? null, hints: b.quality_hints ?? [], subject_probability: out?.subject_probability ?? null };
    const row = await one(
      `INSERT INTO ai_detections (user_id, field_id, model_id, task, photo_id, quality, top_k_json, confidence, recognized, threshold, status, training_consent, error, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [user.id, b.field_id ?? null, modelId, b.task, b.photo_id, JSON.stringify(quality), JSON.stringify(hyps), hyps[0]?.confidence ?? null, recognized,
        config.aiThreshold, error ? 'failed' : 'hint', consent?.photo_training_consent ?? false, error, Date.now() - started],
      txdb
    );
    await audit(txdb, ctx, { action: 'ai.detect', objectType: 'ai_detection', objectId: row.id, after: { task: b.task, model: `${model.name}@${model.version}`, top: hyps[0]?.guide_id ?? hyps[0]?.name ?? null, confidence: hyps[0]?.confidence ?? null, recognized, error } });
    const d = await one(`SELECT ${DET_SELECT} FROM ${DET_FROM} WHERE d.id = $1`, [row.id], txdb);
    return created({ detection: publicDetection(d) });
  });
}

async function listMine(ctx: Ctx) {
  const user = me(ctx);
  const limit = intQuery(ctx, 'limit', 50, 1, 200);
  const rows = await query(`SELECT ${DET_SELECT} FROM ${DET_FROM} WHERE d.user_id = $1 ORDER BY d.created_at DESC LIMIT $2`, [user.id, limit]);
  return { items: rows.map(publicDetection) };
}

async function getOne(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const d = await one(`SELECT ${DET_SELECT} FROM ${DET_FROM} WHERE d.id = $1`, [id]);
  if (!d || !(await canSeeDetection(db, user, d))) throw notFound('Розпізнавання не знайдено');
  return { detection: publicDetection(d) };
}

async function forObservation(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const o = await one<{ field_id: string; created_by: string; status: string }>('SELECT field_id, created_by, status FROM observations WHERE id = $1', [id]);
  if (!o) throw notFound('Спостереження не знайдено');
  await getFieldFor(db, user, o.field_id, 'read');
  if (o.status === 'draft' && o.created_by !== user.id) throw notFound('Спостереження не знайдено');
  const rows = await query(`SELECT ${DET_SELECT} FROM ${DET_FROM} WHERE d.observation_id = $1 ORDER BY d.created_at`, [id]);
  return { items: rows.map(publicDetection) };
}

const toObservationSchema = v.object({
  id: v.optional(v.uuid()),
  choice: v.string({ min: 2, max: 80 }),
  field_id: v.uuid(),
  note: v.optional(v.nullable(v.string({ max: 2000 }))),
  bbch: v.optional(v.nullable(v.number({ int: true, min: 0, max: 99 }))),
  severity: v.optional(v.nullable(v.number({ int: true, min: 1, max: 5 }))),
  distribution: v.optional(v.nullable(v.enum(['single', 'patches', 'edges', 'widespread'] as const))),
  location: v.optional(v.nullable(v.any())),
  location_accuracy_m: v.optional(v.nullable(v.number({ min: 0, max: 100000 }))),
  observed_at: v.datetime()
});

const pct = (x: number) => `${Math.round(x * 100)} %`;

async function toObservation(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(toObservationSchema);
  return tx(async (db) => {
    const d = await one(`SELECT ${DET_SELECT} FROM ${DET_FROM} WHERE d.id = $1 FOR UPDATE OF d`, [id], db);
    if (!d || d.user_id !== user.id) throw notFound('Розпізнавання не знайдено');
    if (d.observation_id) throw conflict('Це розпізнавання вже збережено як спостереження', { observation_id: d.observation_id });
    const hyps = d.top_k_json as Hypothesis[];
    let entry: { id: string; name: string; kind: GuideKind } | null = null;
    if (b.choice !== 'unsure') {
      entry = await one<{ id: string; name: string; kind: GuideKind }>("SELECT id, name, kind FROM guide_entries WHERE id = $1 AND status <> 'retired'", [b.choice], db);
      if (!entry) throw unprocessable('Оберіть варіант зі списку або «Не впевнений»');
    }
    const chosen = entry ? hyps.find((h) => h.guide_id === entry!.id) : null;
    const category = entry?.kind ?? (d.task === 'unknown' ? 'other' : d.task);
    const top = hyps.map((h) => `${h.name} — ${pct(h.confidence)}`).join('; ');
    const lines = [
      entry ? `Обрано: ${entry.name}${chosen ? ` (ШІ-підказка, ${pct(chosen.confidence)})` : ' (з визначника)'}.` : 'Користувач не впевнений — потрібне визначення фахівцем.',
      hyps.length ? `Гіпотези ШІ (${d.model_name} ${d.model_version}${d.provider === 'demo' ? ', демо-модель' : ''}): ${top}.` : `ШІ не дав гіпотез (${d.model_name} ${d.model_version}).`,
      b.note?.trim() ? `Примітка: ${b.note.trim()}` : ''
    ].filter(Boolean);
    const r = await createObservation(db, user, {
      id: b.id, field_id: b.field_id, category: category as any, symptom: null, description: lines.join('\n'),
      bbch: b.bbch ?? null, severity: b.severity ?? null, distribution: b.distribution ?? null,
      location: b.location ?? null, location_accuracy_m: b.location_accuracy_m ?? null, photo_ids: [d.photo_id], observed_at: b.observed_at,
      status: 'needs_review', guide_id: entry?.id ?? null
    } as any, ctx);
    await query(`UPDATE ai_detections SET observation_id = $2, user_choice = $3, field_id = $4, status = 'needs_review' WHERE id = $1`, [id, r.observation.id, b.choice, b.field_id], db);
    await audit(db, ctx, { action: 'ai.choice', objectType: 'ai_detection', objectId: id, after: { choice: b.choice, observation_id: r.observation.id } });
    return created({ observation: r.observation });
  });
}

async function quality(ctx: Ctx) {
  const user = me(ctx);
  if (!REVIEWERS.includes(user.role) && user.role !== 'manager') throw forbidden();
  const models = await query(
    `SELECT m.*, count(d.*)::int AS detections, count(d.*) FILTER (WHERE d.recognized)::int AS recognized,
            count(d.*) FILTER (WHERE d.status = 'failed')::int AS failed,
            avg(d.duration_ms)::int AS avg_ms
       FROM ai_models m LEFT JOIN ai_detections d ON d.model_id = m.id GROUP BY m.id ORDER BY m.released_at DESC`
  );
  const rows = await query<{ model_id: string; status: string; verified_class: string | null; top_k_json: any[] }>(
    `SELECT model_id, status, verified_class, top_k_json FROM ai_detections WHERE status IN ('confirmed', 'corrected', 'rejected')`
  );
  const byClass = await query(
    `SELECT d.verified_class AS id, g.name, count(*)::int AS verified,
            count(*) FILTER (WHERE d.top_k_json->0->>'guide_id' = d.verified_class)::int AS top1
       FROM ai_detections d JOIN guide_entries g ON g.id = d.verified_class
      WHERE d.status IN ('confirmed', 'corrected') GROUP BY d.verified_class, g.name ORDER BY verified DESC`
  );
  const p = await activeProvider();
  return {
    provider: p?.id ?? 'off',
    threshold: config.aiThreshold,
    overall: aiQuality(rows.map((r) => ({ status: r.status, verified_class: r.verified_class, top: r.top_k_json }))),
    models: models.map((m) => ({ ...m, quality: aiQuality(rows.filter((r) => r.model_id === m.id).map((r) => ({ status: r.status, verified_class: r.verified_class, top: r.top_k_json }))) })),
    by_class: byClass
  };
}

/** Набір для дотренування моделі: лише перевірені агрономом фото з окремою згодою автора (ТЗ §30.6). */
async function dataset(ctx: Ctx) {
  const user = me(ctx);
  if (user.role !== 'admin') throw forbidden();
  const rows = await query(
    `SELECT d.photo_id, d.verified_class, g.kind, g.latin, m.name AS model, m.version AS model_version, d.top_k_json, d.verified_at
       FROM ai_detections d JOIN guide_entries g ON g.id = d.verified_class JOIN ai_models m ON m.id = d.model_id
      WHERE d.training_consent AND d.status IN ('confirmed', 'corrected') ORDER BY d.verified_at`
  );
  await audit(getPool(), ctx, { action: 'ai.dataset_export', objectType: 'ai_detection', objectId: null, after: { items: rows.length } });
  const lines = rows.map((r) => JSON.stringify({ photo_id: r.photo_id, label: r.verified_class, kind: r.kind, latin: r.latin, model: `${r.model}@${r.model_version}`, top: (r.top_k_json as Hypothesis[]).map((h) => h.guide_id ?? h.name), verified_at: r.verified_at }));
  return rawReply(200, lines.join('\n') + (lines.length ? '\n' : ''), {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Content-Disposition': 'attachment; filename="rodiva-ai-dataset.jsonl"'
  });
}

export function registerAiRoutes(r: Router): void {
  r.get('/api/v1/ai/status', status, { auth: true });
  r.post('/api/v1/ai/detections', detect, { auth: true });
  r.get('/api/v1/ai/detections', listMine, { auth: true });
  r.get('/api/v1/ai/detections/:id', getOne, { auth: true });
  r.post('/api/v1/ai/detections/:id/observation', toObservation, { auth: true });
  r.get('/api/v1/observations/:id/detections', forObservation, { auth: true });
  r.get('/api/v1/ai/quality', quality, { auth: true });
  r.get('/api/v1/ai/dataset', dataset, { auth: true });
}

