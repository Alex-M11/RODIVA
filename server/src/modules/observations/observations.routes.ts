import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, created, forbidden, idParam, intQuery, me, notFound, type AuthUser, type Ctx } from '../../http/core.js';
import { fieldAccessSql, getFieldFor, isStaff, REVIEWERS } from '../access.js';
import { createObservation, observationSchema, reviewObservation, reviewSchema } from './observations.service.js';
import { v } from '../../../../shared/src/validation.js';
import { audit } from '../audit/audit.js';
import { notifyUsers } from '../notifications/notify.js';

const OBS_SELECT = `o.id, o.field_id, o.crop_cycle_id, o.category, o.symptom, o.description, o.bbch, o.severity, o.distribution, o.context,
  o.possible_causes, o.location, o.location_accuracy_m, o.photo_ids, o.voice_note_ids, o.status, o.reviewed_at, o.review_note, o.observed_at, o.created_at,
  o.created_by, o.version, o.guide_id, o.info_requested_at, (SELECT g.name FROM guide_entries g WHERE g.id = o.guide_id) AS guide_name,
  EXISTS (SELECT 1 FROM ai_detections ad WHERE ad.observation_id = o.id) AS has_ai,
  (SELECT count(*)::int FROM observation_comments oc WHERE oc.observation_id = o.id) AS comments,
  f.name AS field_name, u.display_name AS author_name, ru.display_name AS reviewer_name`;

async function post(ctx: Ctx) {
  const user = me(ctx);
  const b = await ctx.body(observationSchema);
  return tx(async (db) => {
    const r = await createObservation(db, user, b, ctx);
    return r.duplicate ? r : created(r);
  });
}

async function listForField(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  await getFieldFor(getPool(), user, id, 'read');
  const rows = await query(
    `SELECT ${OBS_SELECT} FROM observations o JOIN fields f ON f.id = o.field_id JOIN users u ON u.id = o.created_by
       LEFT JOIN users ru ON ru.id = o.reviewed_by
      WHERE o.field_id = $1 AND (o.status <> 'draft' OR o.created_by = $2)
      ORDER BY o.observed_at DESC LIMIT 200`,
    [id, user.id]
  );
  return { items: rows };
}

async function getOne(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const o = await one(
    `SELECT ${OBS_SELECT} FROM observations o JOIN fields f ON f.id = o.field_id JOIN users u ON u.id = o.created_by
       LEFT JOIN users ru ON ru.id = o.reviewed_by WHERE o.id = $1`,
    [id]
  );
  if (!o) throw notFound('Спостереження не знайдено');
  const field = await getFieldFor(getPool(), user, o.field_id, 'read');
  if (o.status === 'draft' && o.created_by !== user.id) throw notFound('Спостереження не знайдено');
  return {
    observation: o,
    can_review: REVIEWERS.includes(user.role) && (user.role === 'admin' || field.is_member) && o.created_by !== user.id
  };
}

async function reviewQueue(ctx: Ctx) {
  const user = me(ctx);
  if (!isStaff(user)) throw forbidden();
  const limit = intQuery(ctx, 'limit', 100, 1, 500);
  const rows = await query(
    `SELECT ${OBS_SELECT} FROM observations o JOIN fields f ON f.id = o.field_id JOIN users u ON u.id = o.created_by
       LEFT JOIN users ru ON ru.id = o.reviewed_by
      WHERE o.status = 'needs_review' AND ${fieldAccessSql('f', '$1', '$2')}
      ORDER BY o.observed_at ASC LIMIT $3`,
    [user.id, user.role, limit]
  );
  return { items: rows };
}

async function review(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(reviewSchema);
  return tx(async (db) => reviewObservation(db, user, id, b, ctx));
}

async function submitDraft(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  return tx(async (db) => {
    const o = await one('SELECT * FROM observations WHERE id = $1 AND created_by = $2', [id, user.id], db);
    if (!o) throw notFound('Спостереження не знайдено');
    await getFieldFor(db, user, o.field_id, 'record');
    const row = await one(`UPDATE observations SET status = 'needs_review', updated_at = now(), version = version + 1 WHERE id = $1 AND status = 'draft' RETURNING *`, [id], db);
    return row ?? o;
  });
}

// ── Коментарі агронома й автора (ТЗ §2 «агроном: коментарі й підтвердження», §30.2) ─────────────
// Текст лише як текст (без розмітки) — захист від XSS на рівні виводу й CSP (ТЗ §15).
async function commentAccess(user: AuthUser, id: string) {
  const db = getPool();
  const o = await one<{ id: string; field_id: string; created_by: string; status: string; reviewed_by: string | null; info_requested_at: string | null }>(
    'SELECT id, field_id, created_by, status, reviewed_by, info_requested_at FROM observations WHERE id = $1',
    [id]
  );
  if (!o) throw notFound('Спостереження не знайдено');
  const field = await getFieldFor(db, user, o.field_id, 'read');
  if (o.status === 'draft' && o.created_by !== user.id) throw notFound('Спостереження не знайдено');
  const reviewer = REVIEWERS.includes(user.role) && (user.role === 'admin' || field.is_member) && o.created_by !== user.id;
  return { o, field, reviewer, canComment: o.created_by === user.id || reviewer };
}

async function listComments(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const { o, reviewer, canComment } = await commentAccess(user, id);
  const rows = await query(
    `SELECT c.id, c.kind, c.body, c.created_at, c.author_id, u.display_name AS author_name, u.role AS author_role
       FROM observation_comments c JOIN users u ON u.id = c.author_id WHERE c.observation_id = $1 ORDER BY c.created_at`,
    [id]
  );
  return { items: rows.map((r) => ({ ...r, mine: r.author_id === user.id })), can_comment: canComment, can_request_info: reviewer && o.status === 'needs_review', info_requested_at: o.info_requested_at };
}

const commentSchema = v.object({ body: v.string({ min: 2, max: 2000 }), kind: v.optional(v.enum(['comment', 'request_info'] as const)) });

async function postComment(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(commentSchema);
  const { o, field, reviewer, canComment } = await commentAccess(user, id);
  if (!canComment) throw forbidden('Коментувати може автор запису або агроном/викладач господарства');
  const kind = b.kind ?? 'comment';
  if (kind === 'request_info' && (!reviewer || o.status !== 'needs_review')) throw forbidden('Попросити уточнення може фахівець, що перевіряє запис');
  return tx(async (db) => {
    const c = await one(
      'INSERT INTO observation_comments (observation_id, author_id, kind, body) VALUES ($1, $2, $3, $4) RETURNING id, kind, body, created_at',
      [id, user.id, kind, b.body],
      db
    );
    if (kind === 'request_info') await query('UPDATE observations SET info_requested_at = now() WHERE id = $1', [id], db);
    else if (o.created_by === user.id && o.info_requested_at) await query('UPDATE observations SET info_requested_at = NULL WHERE id = $1', [id], db);
    await audit(db, ctx, { action: 'observation.comment', objectType: 'observation', objectId: id, after: { kind, length: b.body.length } });
    const preview = b.body.length > 140 ? `${b.body.slice(0, 137)}…` : b.body;
    if (o.created_by !== user.id) {
      await notifyUsers(db, [o.created_by], {
        category: 'ai_agronomist',
        type: kind === 'request_info' ? 'observation_info_request' : 'observation_comment',
        title: kind === 'request_info' ? `Агроном просить уточнити спостереження на полі ${field.name}` : `Коментар до вашого спостереження на полі ${field.name}`,
        body: `${user.displayName}: ${preview}`,
        fieldId: field.id,
        link: `/observations/${id}#comments`,
        dedupeKey: `comment:${c.id}`
      });
    } else {
      // Відповідь автора — фахівцям, які вже коментували або перевіряли запис
      const staff = await query<{ id: string }>(
        `SELECT DISTINCT c.author_id AS id FROM observation_comments c WHERE c.observation_id = $1 AND c.author_id <> $2
         UNION SELECT reviewed_by FROM observations WHERE id = $1 AND reviewed_by IS NOT NULL AND reviewed_by <> $2`,
        [id, user.id],
        db
      );
      if (staff.length) {
        await notifyUsers(db, staff.map((s) => s.id), {
          category: 'ai_agronomist',
          type: 'observation_reply',
          title: `Відповідь автора спостереження на полі ${field.name}`,
          body: `${user.displayName}: ${preview}`,
          fieldId: field.id,
          link: `/observations/${id}#comments`,
          dedupeKey: `comment:${c.id}`
        });
      }
    }
    return created({ comment: { ...c, author_name: user.displayName, author_role: user.role, mine: true } });
  });
}

export function registerObservationRoutes(r: Router): void {
  r.get('/api/v1/observations/:id/comments', listComments, { auth: true });
  r.post('/api/v1/observations/:id/comments', postComment, { auth: true });
  r.post('/api/v1/observations', post, { auth: true });
  r.get('/api/v1/observations/review-queue', reviewQueue, { auth: true });
  r.get('/api/v1/observations/:id', getOne, { auth: true });
  r.post('/api/v1/observations/:id/review', review, { auth: true });
  r.post('/api/v1/observations/:id/submit', submitDraft, { auth: true });
  r.get('/api/v1/fields/:id/observations', listForField, { auth: true });
}
