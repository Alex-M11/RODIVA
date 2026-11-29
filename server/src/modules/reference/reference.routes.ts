// Редактор довідників (ТЗ §6 «джерельність і версіонування», §27.2 content governance): викладач чи агроном
// пропонує зміну з обґрунтуванням → інша людина перевіряє → адміністратор публікує нову версію.
// Жодне правило не змінюється без підвищення версії; попередні версії зберігаються незмінними, записи
// не видаляються фізично (лише «виведено з ужитку»).
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { HttpError, Router, badRequest, conflict, forbidden, idParam, me, notFound, unprocessable, type Ctx } from '../../http/core.js';
import { audit } from '../audit/audit.js';
import { v, type Schema } from '../../../../shared/src/validation.js';
import type { Role } from '../../../../shared/src/domain.js';
import { diffObjects } from '../audit/history.routes.js';

const EDITORS: Role[] = ['teacher', 'agronomist', 'admin'];
const PUBLISHERS: Role[] = ['admin'];

type Entity = 'crop' | 'source';

const int = (min: number, max: number) => v.optional(v.nullable(v.number({ int: true, min, max })));
const dec = (min: number, max: number) => v.optional(v.nullable(v.number({ min, max })));
const txt = (max: number) => v.optional(v.nullable(v.string({ max })));

const CropData = v.object({
  name: v.string({ min: 2, max: 80 }),
  name_genitive: txt(80),
  latin: txt(80),
  is_winter: v.boolean(),
  base_temp_c: dec(-5, 20),
  emergence_days_min: int(1, 60),
  emergence_days_max: int(1, 90),
  emergence_check_days: int(1, 90),
  scouting_interval_days: int(1, 60),
  veg_days_min: int(20, 400),
  veg_days_max: int(20, 400),
  gdd_required: dec(100, 5000),
  spring_resume: v.optional(v.nullable(v.string({ pattern: /^\d{2}-\d{2}$/, patternMessage: 'Формат ММ-ДД, наприклад 03-15' }))),
  source_id: v.optional(v.nullable(v.string({ max: 60 }))),
  review_note: txt(1000)
}, { strict: true });

const SourceData = v.object({
  title: v.string({ min: 3, max: 300 }),
  publisher: txt(200),
  url: v.optional(v.nullable(v.string({ max: 500, pattern: /^https?:\/\/\S+$/, patternMessage: 'Адреса має починатися з http:// або https://' }))),
  document_date: v.optional(v.nullable(v.date())),
  checked_at: v.optional(v.nullable(v.date())),
  owner: txt(200),
  region: txt(200),
  applicability: txt(1000)
}, { strict: true });

const CROP_COLS = ['name', 'name_genitive', 'latin', 'is_winter', 'base_temp_c', 'emergence_days_min', 'emergence_days_max', 'emergence_check_days', 'scouting_interval_days', 'veg_days_min', 'veg_days_max', 'gdd_required', 'spring_resume', 'source_id', 'review_note'];
const SOURCE_COLS = ['title', 'publisher', 'url', 'document_date', 'checked_at', 'owner', 'region', 'applicability'];

function cfg(entity: Entity): { table: string; cols: string[]; schema: Schema<Record<string, unknown>> } {
  return entity === 'crop'
    ? { table: 'crops', cols: CROP_COLS, schema: CropData as unknown as Schema<Record<string, unknown>> }
    : { table: 'sources', cols: SOURCE_COLS, schema: SourceData as unknown as Schema<Record<string, unknown>> };
}

function entityParam(ctx: Ctx): Entity {
  const e = ctx.params.entity;
  if (e !== 'crop' && e !== 'source') throw notFound();
  return e;
}

/** Поточний запис довідника лише з полями, що редагуються (+ версія й статус). */
async function current(db: Queryable, entity: Entity, id: string): Promise<Record<string, unknown> | null> {
  const { table, cols } = cfg(entity);
  const extra = entity === 'crop' ? ', status' : '';
  return one(`SELECT id, version${extra}, ${cols.join(', ')} FROM ${table} WHERE id = $1`, [id], db);
}

function pick(row: Record<string, unknown>, cols: string[]): Record<string, unknown> {
  return Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));
}

function validateRules(entity: Entity, d: Record<string, unknown>): void {
  if (entity !== 'crop') return;
  const n = (k: string) => (d[k] === null || d[k] === undefined ? null : Number(d[k]));
  if (n('emergence_days_min') !== null && n('emergence_days_max') !== null && n('emergence_days_max')! < n('emergence_days_min')!) throw unprocessable('Сходи: максимум не може бути меншим за мінімум');
  if (n('veg_days_min') !== null && n('veg_days_max') !== null && n('veg_days_max')! < n('veg_days_min')!) throw unprocessable('Вегетація: максимум не може бути меншим за мінімум');
  if (d.is_winter && !d.spring_resume) throw unprocessable('Для озимої культури вкажіть орієнтовну дату відновлення весняної вегетації (ММ-ДД)');
}

/** Знімок версії в історії (якщо його ще немає — наприклад, для початкових даних). */
async function snapshot(db: Queryable, entity: Entity, id: string, revisionId: string | null, by: string | null): Promise<void> {
  const row = await current(db, entity, id);
  if (!row) return;
  const { cols } = cfg(entity);
  await query(
    `INSERT INTO reference_history (entity, entity_id, version, data, status, revision_id, published_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (entity, entity_id, version) DO NOTHING`,
    [entity, id, row.version, JSON.stringify(pick(row, cols)), (row.status as string) ?? 'published', revisionId, by],
    db
  );
}

async function list(ctx: Ctx) {
  me(ctx);
  const entity = entityParam(ctx);
  const rows =
    entity === 'crop'
      ? await query(
          `SELECT c.id, c.name, c.status, c.version, c.is_winter, c.veg_days_min, c.veg_days_max, c.gdd_required, c.base_temp_c, c.updated_at,
                  c.emergence_days_min, c.emergence_days_max, c.emergence_check_days, c.scouting_interval_days, c.spring_resume, c.review_note, c.param_sources,
                  c.source_id, s.title AS source_title, s.url AS source_url,
                  (SELECT count(*)::int FROM crop_cycles cc WHERE cc.crop_id = c.id) AS cycles_count,
                  (SELECT count(*)::int FROM reference_revisions r WHERE r.entity = 'crop' AND r.entity_id = c.id AND r.status IN ('draft', 'reviewed')) AS open_revisions
             FROM crops c LEFT JOIN sources s ON s.id = c.source_id ORDER BY c.status = 'retired', c.name`
        )
      : await query(
          `SELECT s.id, s.title, s.publisher, s.url, s.checked_at, s.version,
                  (SELECT count(*)::int FROM crops c WHERE c.source_id = s.id) AS crops_count,
                  (SELECT count(*)::int FROM reference_revisions r WHERE r.entity = 'source' AND r.entity_id = s.id AND r.status IN ('draft', 'reviewed')) AS open_revisions
             FROM sources s ORDER BY s.title`
        );
  return { items: rows };
}

async function detail(ctx: Ctx) {
  me(ctx);
  const entity = entityParam(ctx);
  const id = ctx.params.id;
  const row = await current(getPool(), entity, id);
  if (!row) throw notFound();
  const history = await query(
    `SELECT h.version, h.data, h.status, h.published_at, u.display_name AS published_by_name, r.note
       FROM reference_history h LEFT JOIN users u ON u.id = h.published_by LEFT JOIN reference_revisions r ON r.id = h.revision_id
      WHERE h.entity = $1 AND h.entity_id = $2 ORDER BY h.version DESC`,
    [entity, id]
  );
  const usage = entity === 'crop'
    ? await query('SELECT crop_ref_version AS version, count(*)::int AS n FROM crop_cycles WHERE crop_id = $1 GROUP BY crop_ref_version ORDER BY crop_ref_version', [id])
    : [];
  const revisions = await revisionsQuery('WHERE r.entity = $1 AND r.entity_id = $2', [entity, id]);
  const paramSources = entity === 'crop' ? (await one<{ param_sources: unknown }>('SELECT param_sources FROM crops WHERE id = $1', [id]))?.param_sources ?? null : null;
  return { item: row, history, revisions, usage, param_sources: paramSources };
}

async function revisionsQuery(where: string, params: unknown[]) {
  const rows = await query(
    `SELECT r.id, r.entity, r.entity_id, r.base_version, r.data, r.note, r.status, r.created_at, r.reviewed_at, r.published_at, r.published_version, r.reject_note,
            r.author_id, a.display_name AS author_name, rv.display_name AS reviewer_name, p.display_name AS publisher_name
       FROM reference_revisions r JOIN users a ON a.id = r.author_id
       LEFT JOIN users rv ON rv.id = r.reviewer_id LEFT JOIN users p ON p.id = r.publisher_id
      ${where} ORDER BY r.created_at DESC LIMIT 200`,
    params
  );
  for (const r of rows) {
    const cur = await current(getPool(), r.entity, r.entity_id);
    r.current_version = cur?.version ?? null;
    r.changes = diffObjects(cur ? pick(cur, cfg(r.entity).cols) : {}, r.data);
    r.is_new = !cur;
  }
  return rows;
}

async function listRevisions(ctx: Ctx) {
  me(ctx);
  const status = ctx.query.get('status');
  if (status && !['draft', 'reviewed', 'published', 'rejected', 'open'].includes(status)) throw badRequest('Невідомий статус');
  return {
    items: await revisionsQuery(
      status === 'open' ? "WHERE r.status IN ('draft', 'reviewed')" : status ? 'WHERE r.status = $1' : '',
      status && status !== 'open' ? [status] : []
    )
  };
}

const ProposeBody = v.object({
  entity: v.enum(['crop', 'source'] as const),
  entity_id: v.string({ min: 2, max: 60, pattern: /^[a-z0-9_.-]{2,60}$/, patternMessage: 'Ідентифікатор: латиниця в нижньому регістрі, цифри, _ . -' }),
  data: v.record(20000),
  note: v.string({ min: 3, max: 1000 })
});

async function propose(ctx: Ctx) {
  const user = me(ctx);
  if (!EDITORS.includes(user.role)) throw forbidden('Пропонувати зміни довідника можуть викладачі, агрономи й адміністратор');
  const b = await ctx.body(ProposeBody);
  const { schema, cols } = cfg(b.entity);
  const r = schema.parse(b.data, 'data');
  if (!r.ok) throw new HttpError(422, `Перевірте дані: ${r.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`, 'validation', r.issues);
  const data = pick(r.value, cols);
  validateRules(b.entity, data);
  if (b.entity === 'crop' && data.source_id && !(await one('SELECT 1 FROM sources WHERE id = $1', [data.source_id]))) throw unprocessable('Джерело не знайдено в довіднику джерел');
  if (b.entity === 'crop' && !/^[a-z_]{2,40}$/.test(b.entity_id)) throw unprocessable('Ідентифікатор культури: латиниця в нижньому регістрі та _, наприклад winter_oats');
  const cur = await current(getPool(), b.entity, b.entity_id);
  // без змін можна лише затвердити чернетку культури «як є» (агроном звірив значення з джерелами)
  const approval = b.entity === 'crop' && cur?.status === 'draft';
  if (cur && diffObjects(pick(cur, cols), data).length === 0 && !approval) throw unprocessable('Немає змін відносно поточної версії');
  const row = await one(
    `INSERT INTO reference_revisions (entity, entity_id, base_version, data, note, author_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, status`,
    [b.entity, b.entity_id, cur?.version ?? null, JSON.stringify(data), b.note, user.id]
  );
  await audit(getPool(), ctx, { action: 'reference.propose', objectType: b.entity, objectId: b.entity_id, after: { revision_id: row!.id, base_version: cur?.version ?? null } });
  return { revision: row };
}

async function loadRevision(db: Queryable, id: string, lock = false) {
  const r = await one(`SELECT * FROM reference_revisions WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id], db);
  if (!r) throw notFound('Пропозицію не знайдено');
  return r;
}

async function review(ctx: Ctx) {
  const user = me(ctx);
  if (!EDITORS.includes(user.role)) throw forbidden();
  const id = idParam(ctx);
  const r = await loadRevision(getPool(), id);
  if (r.status !== 'draft') throw conflict('Перевірити можна лише чернетку');
  if (r.author_id === user.id) throw forbidden('Перевіряти має інша людина, ніж автор пропозиції (принцип чотирьох очей)');
  const row = await one(`UPDATE reference_revisions SET status = 'reviewed', reviewer_id = $2, reviewed_at = now() WHERE id = $1 AND status = 'draft' RETURNING id, status`, [id, user.id]);
  await audit(getPool(), ctx, { action: 'reference.review', objectType: r.entity, objectId: r.entity_id, after: { revision_id: id } });
  return row;
}

const RejectBody = v.object({ note: v.string({ min: 3, max: 1000 }) });

async function reject(ctx: Ctx) {
  const user = me(ctx);
  if (!EDITORS.includes(user.role)) throw forbidden();
  const id = idParam(ctx);
  const b = await ctx.body(RejectBody);
  const r = await loadRevision(getPool(), id);
  if (!['draft', 'reviewed'].includes(r.status)) throw conflict('Пропозицію вже опрацьовано');
  const row = await one(`UPDATE reference_revisions SET status = 'rejected', reject_note = $2, reviewer_id = COALESCE(reviewer_id, $3), reviewed_at = COALESCE(reviewed_at, now()) WHERE id = $1 RETURNING id, status`, [id, b.note, user.id]);
  await audit(getPool(), ctx, { action: 'reference.reject', objectType: r.entity, objectId: r.entity_id, after: { revision_id: id, note: b.note } });
  return row;
}

/** Параметри культури → ключ у param_sources (діапазони — один ключ). */
const PARAM_OF: Record<string, string> = {
  base_temp_c: 'base_temp_c', emergence_days_min: 'emergence_days', emergence_days_max: 'emergence_days', emergence_check_days: 'emergence_check_days',
  scouting_interval_days: 'scouting_interval_days', veg_days_min: 'veg_days', veg_days_max: 'veg_days', gdd_required: 'gdd_required', spring_resume: 'spring_resume'
};

/** Змінене значення більше не підтверджує стара цитата: джерелом стає обґрунтування опублікованої пропозиції. */
async function updateParamSources(db: Queryable, id: string, before: Record<string, unknown>, after: Record<string, unknown>, rev: { version: number; note: string; revisionId: string }): Promise<void> {
  const changed = new Set(Object.keys(PARAM_OF).filter((k) => (before[k] ?? null) !== (after[k] ?? null) && String(before[k] ?? '') !== String(after[k] ?? '')).map((k) => PARAM_OF[k]));
  if (!changed.size) return;
  const row = await one<{ param_sources: Record<string, unknown> | null }>('SELECT param_sources FROM crops WHERE id = $1', [id], db);
  const next: Record<string, unknown> = { ...(row?.param_sources ?? {}) };
  for (const k of changed) next[k] = { note: `Змінено у версії ${rev.version}: ${rev.note}`, revision_id: rev.revisionId };
  await query('UPDATE crops SET param_sources = $2 WHERE id = $1', [id, JSON.stringify(next)], db);
}

async function publish(ctx: Ctx) {
  const user = me(ctx);
  if (!PUBLISHERS.includes(user.role)) throw forbidden('Публікує нову версію адміністратор (технічний публікатор)');
  const id = idParam(ctx);
  const result = await tx(async (db) => {
    const r = await loadRevision(db, id, true);
    if (r.status !== 'reviewed') throw conflict('Опублікувати можна лише перевірену пропозицію');
    const entity = r.entity as Entity;
    const { table, cols } = cfg(entity);
    const cur = await current(db, entity, r.entity_id);
    if ((cur?.version ?? null) !== r.base_version) {
      throw conflict(`Запис змінено після пропозиції (поточна версія ${cur?.version ?? '—'}, пропозиція від ${r.base_version ?? 'нового запису'}). Створіть нову пропозицію.`);
    }
    const data = pick(r.data, cols);
    let version: number;
    if (cur) {
      await snapshot(db, entity, r.entity_id, null, null); // попередня версія, якщо її ще не збережено
      const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
      const statusSet = entity === 'crop' ? ", status = 'published', updated_at = now()" : '';
      const upd = await one<{ version: number }>(`UPDATE ${table} SET ${sets}, version = version + 1${statusSet} WHERE id = $1 RETURNING version`, [r.entity_id, ...cols.map((c) => data[c])], db);
      version = upd!.version;
      if (entity === 'crop') await updateParamSources(db, r.entity_id, pick(cur, cols), data, { version, note: r.note, revisionId: id });
    } else {
      const extraCols = entity === 'crop' ? ', status' : '';
      const extraVals = entity === 'crop' ? ", 'published'" : '';
      const ins = await one<{ version: number }>(
        `INSERT INTO ${table} (id, ${cols.join(', ')}, version${extraCols}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}, 1${extraVals}) RETURNING version`,
        [r.entity_id, ...cols.map((c) => data[c])],
        db
      );
      version = ins!.version;
    }
    await query(`UPDATE reference_revisions SET status = 'published', publisher_id = $2, published_at = now(), published_version = $3 WHERE id = $1`, [id, user.id, version], db);
    await snapshot(db, entity, r.entity_id, id, user.id);
    await audit(db, ctx, { action: 'reference.publish', objectType: entity, objectId: r.entity_id, before: cur ? pick(cur, cols) : null, after: { ...data, version } });
    return { entity, entity_id: r.entity_id, version };
  });
  return result;
}

async function retire(ctx: Ctx) {
  const user = me(ctx);
  if (!PUBLISHERS.includes(user.role)) throw forbidden();
  const id = ctx.params.id;
  const b = await ctx.body(RejectBody);
  return tx(async (db) => {
    const cur = await current(db, 'crop', id);
    if (!cur) throw notFound();
    if (cur.status === 'retired') throw conflict('Культуру вже виведено з ужитку');
    await snapshot(db, 'crop', id, null, null);
    const row = await one<{ version: number }>(`UPDATE crops SET status = 'retired', version = version + 1, review_note = $2, updated_at = now() WHERE id = $1 RETURNING version`, [id, b.note], db);
    await snapshot(db, 'crop', id, null, user.id);
    await audit(db, ctx, { action: 'reference.retire', objectType: 'crop', objectId: id, before: { status: cur.status, version: cur.version }, after: { status: 'retired', version: row!.version, note: b.note } });
    return { id, version: row!.version, status: 'retired' };
  });
}

export function registerReferenceRoutes(r: Router): void {
  r.get('/api/v1/reference-editor/revisions', listRevisions, { auth: EDITORS });
  r.post('/api/v1/reference-editor/revisions', propose, { auth: EDITORS });
  r.post('/api/v1/reference-editor/revisions/:id/review', review, { auth: EDITORS });
  r.post('/api/v1/reference-editor/revisions/:id/reject', reject, { auth: EDITORS });
  r.post('/api/v1/reference-editor/revisions/:id/publish', publish, { auth: PUBLISHERS });
  r.post('/api/v1/reference-editor/crop/:id/retire', retire, { auth: PUBLISHERS });
  r.get('/api/v1/reference-editor/:entity', list, { auth: EDITORS });
  r.get('/api/v1/reference-editor/:entity/:id', detail, { auth: EDITORS });
}
