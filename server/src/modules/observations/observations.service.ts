// Журнал спостережень (ТЗ §5.6, §8): фото + час + фаза + статус; можливі причини — довідка
// з позначкою «потребує перевірки»; підтвердження агрономом.
import { one, query, type Queryable } from '../../db/pool.js';
import { conflict, forbidden, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v, type Infer } from '../../../../shared/src/validation.js';
import { OBS_CATEGORY_IDS, SYMPTOMS, possibleCauses, type SymptomId } from '../../../../shared/src/observations.js';
import { isPoint, pointInPolygon, type Polygon } from '../../../../shared/src/geo.js';
import { audit } from '../audit/audit.js';
import { getFieldFor, REVIEWERS } from '../access.js';
import { notifyUsers } from '../notifications/notify.js';
import { afterObservationReview, guideExists } from '../ai/review-hook.js';

const symptomIds = SYMPTOMS.map((s) => s.id) as SymptomId[];

export const observationSchema = v.object({
  id: v.optional(v.uuid()),
  client_event_id: v.optional(v.uuid()),
  field_id: v.uuid(),
  crop_cycle_id: v.optional(v.nullable(v.uuid())),
  category: v.enum(OBS_CATEGORY_IDS),
  symptom: v.optional(v.nullable(v.enum(symptomIds))),
  description: v.string({ min: 3, max: 4000 }),
  bbch: v.optional(v.nullable(v.number({ int: true, min: 0, max: 99 }))),
  severity: v.optional(v.nullable(v.number({ int: true, min: 1, max: 5 }))),
  distribution: v.optional(v.nullable(v.enum(['single', 'patches', 'edges', 'widespread'] as const))),
  context: v.optional(v.object({
    heavyRainLast7d: v.optional(v.nullable(v.boolean())),
    droughtLast14d: v.optional(v.nullable(v.boolean())),
    recentOperation: v.optional(v.nullable(v.enum(['none', 'sowing', 'fertilizing', 'protection', 'tillage'] as const))),
    lowSpot: v.optional(v.nullable(v.boolean()))
  })),
  location: v.optional(v.nullable(v.any())),
  location_accuracy_m: v.optional(v.nullable(v.number({ min: 0, max: 100000 }))),
  photo_ids: v.optional(v.array(v.uuid(), { max: 10 })),
  voice_note_ids: v.optional(v.array(v.uuid(), { max: 3 })),
  observed_at: v.datetime(),
  status: v.optional(v.enum(['draft', 'needs_review'] as const)),
  // об’єкт із довідника-визначника як підказка автора (агроном підтверджує або виправляє)
  guide_id: v.optional(v.nullable(v.string({ min: 2, max: 80, pattern: /^[a-z0-9-]+$/ })))
});

export type ObservationInput = Infer<typeof observationSchema>;

export async function createObservation(db: Queryable, user: AuthUser, b: ObservationInput, ctx: Ctx | null) {
  if (b.client_event_id) {
    const ex = await one('SELECT * FROM observations WHERE client_event_id = $1', [b.client_event_id], db);
    if (ex) {
      // повторна подія — лише свого запису; чужий ідентифікатор нічого не віддає (і не підтверджує, що запис існує)
      if (ex.created_by !== user.id) throw conflict('Ідентифікатор події вже використано');
      // і доступ до поля має бути досі (автора могли зняти з поля) — інакше 404, як для чужого
      await getFieldFor(db, user, ex.field_id, 'read');
      return { observation: ex, duplicate: true };
    }
  }
  if (b.id) {
    const ex = await one('SELECT * FROM observations WHERE id = $1', [b.id], db);
    if (ex) {
      if (ex.created_by === user.id) {
        await getFieldFor(db, user, ex.field_id, 'read');
        return { observation: ex, duplicate: true };
      }
      throw conflict('Запис з таким ідентифікатором уже існує');
    }
  }
  const field = await getFieldFor(db, user, b.field_id, 'record');
  if (new Date(b.observed_at).getTime() > Date.now() + 10 * 60_000) throw unprocessable('Час спостереження не може бути в майбутньому');
  let cycleId = b.crop_cycle_id ?? null;
  if (cycleId) {
    const c = await one('SELECT field_id FROM crop_cycles WHERE id = $1', [cycleId], db);
    if (!c || c.field_id !== field.id) throw unprocessable('Культура не належить цьому полю');
  } else {
    const c = await one<{ id: string }>(
      `SELECT c.id FROM crop_cycles c JOIN seasons s ON s.id = c.season_id WHERE c.field_id = $1 AND c.status IN ('planned', 'sown') ORDER BY s.year DESC LIMIT 1`,
      [field.id],
      db
    );
    cycleId = c?.id ?? null;
  }
  let location: unknown = null;
  let locationNote: string | null = null;
  if (b.location !== undefined && b.location !== null) {
    if (!isPoint(b.location)) throw unprocessable('Неправильна геоточка');
    location = { type: 'Point', coordinates: [Number((b.location as any).coordinates[0]), Number((b.location as any).coordinates[1])] };
    if (field.boundary && !pointInPolygon((location as any).coordinates, field.boundary as Polygon)) locationNote = 'Геоточка поза межами поля — перевірте розташування.';
  }
  if (b.guide_id && !(await guideExists(db, b.guide_id))) throw unprocessable('Об’єкт довідника не знайдено');
  const context = { ...(b.context ?? {}), bbch: b.bbch ?? null, distribution: b.distribution ?? null, hasPhoto: Boolean(b.photo_ids?.length) };
  const causes = b.symptom ? possibleCauses(b.symptom, context) : { causes: [], missingContext: [] };
  const row = await one(
    `INSERT INTO observations (id, field_id, crop_cycle_id, category, symptom, description, bbch, severity, distribution, context,
                               possible_causes, location, location_accuracy_m, photo_ids, status, observed_at, created_by, client_event_id, guide_id, voice_note_ids)
     VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING *`,
    [
      b.id ?? null, field.id, cycleId, b.category, b.symptom ?? null, b.description, b.bbch ?? null, b.severity ?? null, b.distribution ?? null,
      JSON.stringify({ ...context, location_note: locationNote, missing_context: causes.missingContext }), JSON.stringify(causes.causes),
      location ? JSON.stringify(location) : null, location ? b.location_accuracy_m ?? null : null, b.photo_ids ?? [], b.status ?? 'needs_review',
      b.observed_at, user.id, b.client_event_id ?? null, b.guide_id ?? null, b.voice_note_ids ?? []
    ],
    db
  );
  if (b.photo_ids?.length) {
    const own = await query<{ id: string }>('SELECT id FROM photos WHERE id = ANY($1) AND owner_id = $2 AND deleted_at IS NULL', [b.photo_ids, user.id], db);
    if (own.length !== b.photo_ids.length) throw unprocessable('Деякі фото не знайдено — завантажте їх ще раз');
    await query('UPDATE photos SET field_id = $2 WHERE id = ANY($1)', [b.photo_ids, field.id], db);
  }
  if (b.voice_note_ids?.length) {
    const own = await query<{ id: string }>('SELECT id FROM voice_notes WHERE id = ANY($1) AND owner_id = $2 AND deleted_at IS NULL', [b.voice_note_ids, user.id], db);
    if (own.length !== b.voice_note_ids.length) throw unprocessable('Деякі голосові нотатки не знайдено — запишіть їх ще раз');
    await query('UPDATE voice_notes SET field_id = $2 WHERE id = ANY($1)', [b.voice_note_ids, field.id], db);
  }
  await audit(db, ctx, { action: 'observation.create', objectType: 'observation', objectId: row.id, after: { field_id: field.id, category: b.category, symptom: b.symptom ?? null, bbch: b.bbch ?? null, status: row.status } }, { id: user.id, role: user.role });
  return { observation: row, duplicate: false };
}

export const reviewSchema = v.object({
  status: v.enum(['confirmed', 'rejected'] as const),
  note: v.optional(v.nullable(v.string({ max: 2000 }))),
  category: v.optional(v.enum(OBS_CATEGORY_IDS)),
  symptom: v.optional(v.nullable(v.enum(symptomIds))),
  // підтверджений чи виправлений об’єкт з визначника (null — об’єкт не визначено)
  guide_id: v.optional(v.nullable(v.string({ min: 2, max: 80, pattern: /^[a-z0-9-]+$/ })))
});

export async function reviewObservation(db: Queryable, user: AuthUser, id: string, b: Infer<typeof reviewSchema>, ctx: Ctx | null) {
  const o = await one('SELECT * FROM observations WHERE id = $1 FOR UPDATE', [id], db);
  if (!o) throw notFound('Спостереження не знайдено');
  const field = await getFieldFor(db, user, o.field_id, 'read');
  // чернетку бачить і подає лише автор: до подання її не можна ні побачити, ні перевірити (статус — під тим самим
  // блокуванням FOR UPDATE, що й подання, тож перевірка й подання не «перехрестяться»)
  if (o.status === 'draft') {
    if (o.created_by !== user.id) throw notFound('Спостереження не знайдено');
    throw conflict('Це чернетка — спершу подайте її на перевірку');
  }
  if (!REVIEWERS.includes(user.role) || (user.role !== 'admin' && !field.is_member)) throw forbidden('Перевіряти спостереження може агроном або викладач господарства');
  if (o.created_by === user.id && user.role !== 'admin') throw forbidden('Власний запис підтверджує інший фахівець');
  if (b.status === 'rejected' && !b.note) throw unprocessable('Поясніть, чому запис відхилено', [{ path: 'note', message: 'Обов’язково' }]);
  if (b.guide_id && !(await guideExists(db, b.guide_id))) throw unprocessable('Об’єкт довідника не знайдено');
  const guideId: string | null = 'guide_id' in b ? b.guide_id ?? null : o.guide_id ?? null;
  const row = await one(
    `UPDATE observations SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4,
            category = COALESCE($5, category), symptom = CASE WHEN $7 THEN $6 ELSE symptom END,
            guide_id = CASE WHEN $2 = 'confirmed' THEN $8 ELSE guide_id END, info_requested_at = NULL,
            updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
    [id, b.status, user.id, b.note ?? null, b.category ?? null, b.symptom ?? null, 'symptom' in b, guideId],
    db
  );
  await afterObservationReview(db, user, o, b.status, b.status === 'confirmed' ? guideId : null);
  const corrected = b.status === 'confirmed' && guideId !== (o.guide_id ?? null);
  const guideName = guideId ? (await one<{ name: string }>('SELECT name FROM guide_entries WHERE id = $1', [guideId], db))?.name ?? null : null;
  await audit(db, ctx, { action: 'observation.review', objectType: 'observation', objectId: id, before: { status: o.status, category: o.category, guide_id: o.guide_id ?? null }, after: { status: b.status, note: b.note ?? null, category: row.category, guide_id: row.guide_id, field_id: field.id } }, { id: user.id, role: user.role });
  if (o.created_by !== user.id) {
    await notifyUsers(db, [o.created_by], {
      category: 'ai_agronomist',
      type: 'observation_reviewed',
      title: b.status === 'rejected' ? `Агроном відхилив спостереження на полі ${field.name}`
        : corrected && guideName ? `Агроном виправив визначення: «${guideName}» (поле ${field.name})`
        : `Агроном підтвердив спостереження на полі ${field.name}${guideName ? `: «${guideName}»` : ''}`,
      body: b.note ?? null,
      fieldId: field.id,
      link: `/observations/${id}`,
      dedupeKey: `review:${id}:${row.version}`
    });
  }
  return row;
}
