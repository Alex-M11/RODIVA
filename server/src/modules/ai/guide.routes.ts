// Довідник-визначник (ТЗ §30.2, §32.1): працює без ШІ й інтернету (клієнт кешує весь довідник),
// записи з джерелом і статусом перевірки; редагують викладач/агроном, перевіреним позначає агроном.
// Без назв препаратів і норм — лише IPM-заходи й посилання на довідник реєстру (ТЗ §27.3, §30.6).
import { getPool, one, query, tx, type Queryable } from '../../db/pool.js';
import { Router, conflict, created, forbidden, me, notFound, unprocessable, type AuthUser, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { GUIDE_TRAITS, type GuideEntryPublic, type IllustrationType } from '../../../../shared/src/guide.js';
import { audit } from '../audit/audit.js';
import { REVIEWERS } from '../access.js';

const EDITORS = REVIEWERS; // викладач, агроном, адміністратор
const CHECKERS = ['agronomist', 'admin'];
const SLUG = /^[a-z0-9][a-z0-9-]{1,63}$/;
const ILLUSTRATIONS: IllustrationType[] = [
  'beetle_striped', 'beetle_small', 'beetle_hairy', 'shield_bug', 'stem_borer', 'leaf_spots', 'leaf_pustules', 'leaf_coating', 'ear_blight',
  'compound_leaf_blight', 'weed_dissected', 'weed_spiny', 'weed_rhombic', 'weed_oval', 'grass_rhizome', 'grass_panicle'
];
const COLOR = /^#[0-9a-fA-F]{6}$/;
const traitIds = GUIDE_TRAITS.map((t) => t.id);

const GUIDE_SELECT = `g.*, ru.display_name AS reviewer_name,
  s.title AS source_title, s.url AS source_url, s.checked_at AS source_checked_at,
  ts.title AS threshold_source_title, ts.url AS threshold_source_url`;
const GUIDE_FROM = `guide_entries g LEFT JOIN users ru ON ru.id = g.reviewed_by
  LEFT JOIN sources s ON s.id = g.source_id LEFT JOIN sources ts ON ts.id = g.threshold_source_id`;

export function toPublic(r: any): GuideEntryPublic {
  return {
    id: r.id, kind: r.kind, name: r.name, latin: r.latin, aliases: r.aliases ?? [], crops: r.crops ?? [], traits: r.traits ?? [],
    summary: r.summary, features: r.features, confusions: r.confusions, harm: r.harm, timing: r.timing, threshold: r.threshold,
    threshold_source: r.threshold_source_id ? { id: r.threshold_source_id, title: r.threshold_source_title, url: r.threshold_source_url } : null,
    ipm: r.ipm, regulated: r.regulated, illustration: r.illustration, photo_ids: r.photo_ids ?? [], status: r.status,
    reviewed_at: r.reviewed_at, reviewer_name: r.reviewer_name ?? null,
    source: r.source_id ? { id: r.source_id, title: r.source_title, url: r.source_url, checked_at: r.source_checked_at } : null,
    version: r.version, updated_at: r.updated_at
  };
}

export async function loadGuide(db: Queryable = getPool(), opts: { includeRetired?: boolean } = {}): Promise<GuideEntryPublic[]> {
  const rows = await query(`SELECT ${GUIDE_SELECT} FROM ${GUIDE_FROM} ${opts.includeRetired ? '' : "WHERE g.status <> 'retired'"} ORDER BY g.kind, g.name`, [], db);
  return rows.map(toPublic);
}

export async function guideEntry(db: Queryable, id: string): Promise<GuideEntryPublic | null> {
  if (!SLUG.test(id)) return null;
  const r = await one(`SELECT ${GUIDE_SELECT} FROM ${GUIDE_FROM} WHERE g.id = $1`, [id], db);
  return r ? toPublic(r) : null;
}

const canEdit = (u: AuthUser) => EDITORS.includes(u.role);
const canCheck = (u: AuthUser) => CHECKERS.includes(u.role);

async function list(ctx: Ctx) {
  const user = me(ctx);
  const items = await loadGuide(getPool(), { includeRetired: canEdit(user) && ctx.query.get('all') === '1' });
  return { items, can_edit: canEdit(user), can_review: canCheck(user), traits: GUIDE_TRAITS };
}

async function getOne(ctx: Ctx) {
  const user = me(ctx);
  const e = await guideEntry(getPool(), ctx.params.id ?? '');
  if (!e || (e.status === 'retired' && !canEdit(user))) throw notFound('Запис довідника не знайдено');
  const stats = await one<{ confirmed: number; fields: number }>(
    `SELECT count(*)::int AS confirmed, count(DISTINCT field_id)::int AS fields FROM observations WHERE guide_id = $1 AND status = 'confirmed'`,
    [e.id]
  );
  return { entry: e, can_edit: canEdit(user), can_review: canCheck(user) && e.status !== 'reviewed', stats };
}

const entryShape = {
  kind: v.enum(['pest', 'disease', 'weed'] as const),
  name: v.string({ min: 2, max: 120 }),
  latin: v.string({ min: 2, max: 160 }),
  aliases: v.optional(v.array(v.string({ min: 2, max: 160 }), { max: 20 })),
  crops: v.optional(v.array(v.string({ min: 2, max: 40, pattern: /^[a-z_]+$/ }), { max: 30 })),
  traits: v.optional(v.array(v.enum(traitIds as [string, ...string[]]), { max: 20 })),
  summary: v.string({ min: 5, max: 400 }),
  features: v.string({ min: 10, max: 4000 }),
  confusions: v.optional(v.nullable(v.string({ max: 2000 }))),
  harm: v.optional(v.nullable(v.string({ max: 2000 }))),
  timing: v.optional(v.nullable(v.string({ max: 1000 }))),
  threshold: v.optional(v.nullable(v.string({ max: 1000 }))),
  threshold_source_id: v.optional(v.nullable(v.string({ max: 80 }))),
  ipm: v.string({ min: 10, max: 4000 }),
  regulated: v.optional(v.boolean()),
  illustration: v.optional(v.nullable(v.object({ type: v.enum(ILLUSTRATIONS as [IllustrationType, ...IllustrationType[]]), main: v.string({ pattern: COLOR }), accent: v.string({ pattern: COLOR }) }))),
  photo_ids: v.optional(v.array(v.uuid(), { max: 8 })),
  source_id: v.optional(v.nullable(v.string({ max: 80 })))
};

/** Заборонені в довіднику рекомендації: назва препарату з реєстру чи норма витрати (ТЗ §30.6). */
async function checkNoProducts(db: Queryable, text: string): Promise<void> {
  if (/\d+(?:[,.]\d+)?\s*(?:л|кг|г|мл)\s*\/\s*(?:га|т)(?![а-яіїєґa-z])/i.test(text)) throw unprocessable('Довідник не містить норм витрати препаратів — вони є лише в регламенті довідника реєстру');
  const names = await query<{ name: string }>(
    `SELECT DISTINCT p.name FROM registry_products p JOIN registry_editions e ON e.id = p.edition_id WHERE e.status = 'published' AND length(p.name) >= 4`,
    [],
    db
  );
  const low = text.toLowerCase();
  const hit = names.find((n) => low.includes(n.name.toLowerCase()));
  if (hit) throw unprocessable(`Довідник-визначник не називає препаратів («${hit.name}») — для захисту є довідник реєстру з регламентами`);
}

async function checkPhotos(db: Queryable, user: AuthUser, ids: string[], existing: string[]): Promise<void> {
  const fresh = ids.filter((id) => !existing.includes(id));
  if (!fresh.length) return;
  const own = await query<{ id: string }>('SELECT id FROM photos WHERE id = ANY($1) AND owner_id = $2 AND deleted_at IS NULL', [fresh, user.id], db);
  if (own.length !== fresh.length) throw unprocessable('Деякі фото не знайдено — завантажте їх ще раз');
}

async function checkSources(db: Queryable, ids: Array<string | null | undefined>): Promise<void> {
  for (const id of ids) if (id && !(await one('SELECT 1 FROM sources WHERE id = $1', [id], db))) throw unprocessable(`Джерело «${id}» не знайдено`);
}

async function createEntry(ctx: Ctx) {
  const user = me(ctx);
  if (!canEdit(user)) throw forbidden('Додавати записи довідника може викладач або агроном');
  const b = await ctx.body(v.object({ id: v.string({ pattern: SLUG, patternMessage: 'Латиниця, цифри й дефіс (напр. cirsium-arvense)' }), ...entryShape }));
  return tx(async (db) => {
    if (await one('SELECT 1 FROM guide_entries WHERE id = $1', [b.id], db)) throw conflict('Запис з таким ідентифікатором уже є');
    await checkNoProducts(db, [b.features, b.ipm, b.harm ?? '', b.threshold ?? ''].join('\n'));
    await checkPhotos(db, user, b.photo_ids ?? [], []);
    await checkSources(db, [b.source_id, b.threshold_source_id]);
    await query(
      `INSERT INTO guide_entries (id, kind, name, latin, aliases, crops, traits, summary, features, confusions, harm, timing, threshold, threshold_source_id,
                                  ipm, regulated, illustration, photo_ids, status, source_id, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'demo', $19, $20)`,
      [b.id, b.kind, b.name, b.latin, b.aliases ?? [], b.crops ?? [], b.traits ?? [], b.summary, b.features, b.confusions ?? null, b.harm ?? null,
        b.timing ?? null, b.threshold ?? null, b.threshold_source_id ?? null, b.ipm, b.regulated ?? false,
        b.illustration ? JSON.stringify(b.illustration) : null, b.photo_ids ?? [], b.source_id ?? null, user.id],
      db
    );
    await audit(db, ctx, { action: 'guide.create', objectType: 'guide_entry', objectId: b.id, after: { name: b.name, kind: b.kind } });
    return created({ entry: await guideEntry(db, b.id) });
  });
}

async function updateEntry(ctx: Ctx) {
  const user = me(ctx);
  if (!canEdit(user)) throw forbidden('Редагувати довідник може викладач або агроном');
  const id = ctx.params.id ?? '';
  const b = await ctx.body(v.object({ version: v.number({ int: true, min: 1 }), ...entryShape }));
  return tx(async (db) => {
    const cur = await one('SELECT * FROM guide_entries WHERE id = $1 FOR UPDATE', [id], db);
    if (!cur) throw notFound('Запис довідника не знайдено');
    if (cur.version !== b.version) throw conflict('Запис уже змінив інший редактор — оновіть сторінку', { server_version: cur.version });
    await checkNoProducts(db, [b.features, b.ipm, b.harm ?? '', b.threshold ?? ''].join('\n'));
    await checkPhotos(db, user, b.photo_ids ?? [], cur.photo_ids ?? []);
    await checkSources(db, [b.source_id, b.threshold_source_id]);
    // Зміна змісту перевіреного запису знову потребує перевірки (агроном може одразу підтвердити окремою дією)
    const row = await one(
      `UPDATE guide_entries SET kind = $2, name = $3, latin = $4, aliases = $5, crops = $6, traits = $7, summary = $8, features = $9, confusions = $10,
              harm = $11, timing = $12, threshold = $13, threshold_source_id = $14, ipm = $15, regulated = $16, illustration = $17, photo_ids = $18,
              source_id = $19, updated_by = $20, status = CASE WHEN status = 'retired' THEN 'retired' ELSE 'demo' END, reviewed_by = NULL, reviewed_at = NULL,
              version = version + 1, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id, b.kind, b.name, b.latin, b.aliases ?? [], b.crops ?? [], b.traits ?? [], b.summary, b.features, b.confusions ?? null, b.harm ?? null,
        b.timing ?? null, b.threshold ?? null, b.threshold_source_id ?? null, b.ipm, b.regulated ?? false,
        b.illustration ? JSON.stringify(b.illustration) : null, b.photo_ids ?? [], b.source_id ?? cur.source_id, user.id],
      db
    );
    const changed = Object.keys(b).filter((k) => k !== 'version' && JSON.stringify((b as any)[k] ?? null) !== JSON.stringify(cur[k] ?? null));
    await audit(db, ctx, { action: 'guide.update', objectType: 'guide_entry', objectId: id, before: { version: cur.version, status: cur.status }, after: { version: row.version, changed } });
    return { entry: await guideEntry(db, id) };
  });
}

async function reviewEntry(ctx: Ctx) {
  const user = me(ctx);
  if (!canCheck(user)) throw forbidden('Позначити запис перевіреним може агроном');
  const id = ctx.params.id ?? '';
  const b = await ctx.body(v.object({ version: v.number({ int: true, min: 1 }), status: v.enum(['reviewed', 'retired', 'demo'] as const) }));
  return tx(async (db) => {
    const cur = await one('SELECT * FROM guide_entries WHERE id = $1 FOR UPDATE', [id], db);
    if (!cur) throw notFound('Запис довідника не знайдено');
    if (cur.version !== b.version) throw conflict('Запис змінено — оновіть сторінку', { server_version: cur.version });
    await query(
      `UPDATE guide_entries SET status = $2, reviewed_by = CASE WHEN $2 = 'reviewed' THEN $3::uuid ELSE NULL END,
              reviewed_at = CASE WHEN $2 = 'reviewed' THEN now() ELSE NULL END, version = version + 1, updated_at = now() WHERE id = $1`,
      [id, b.status, user.id],
      db
    );
    await audit(db, ctx, { action: `guide.${b.status === 'reviewed' ? 'review' : b.status === 'retired' ? 'retire' : 'reopen'}`, objectType: 'guide_entry', objectId: id, before: { status: cur.status }, after: { status: b.status } });
    return { entry: await guideEntry(db, id) };
  });
}

export function registerGuideRoutes(r: Router): void {
  r.get('/api/v1/guide', list, { auth: true });
  r.post('/api/v1/guide', createEntry, { auth: true });
  r.get('/api/v1/guide/:id', getOne, { auth: true });
  r.put('/api/v1/guide/:id', updateEntry, { auth: true });
  r.post('/api/v1/guide/:id/status', reviewEntry, { auth: true });
}
