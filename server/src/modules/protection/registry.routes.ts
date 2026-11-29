// Захист рослин (ТЗ §5.8, §9): довідник реєстру з редакціями (редактор — викладач/агроном,
// публікатор — адміністратор, ТЗ §27.2), журнал обробок господарства з експортом.
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, conflict, created, forbidden, idParam, me, noContent, notFound, rawReply, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { COMPLIANCE_TEXT, EDITION_STATUS_TEXT, productClassTitle } from '../../../../shared/src/protection.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { formatQuantity } from '../../../../shared/src/units.js';
import { audit } from '../audit/audit.js';
import { fieldAccessSql, getFarmFor, REVIEWERS } from '../access.js';
import { csvCell } from '../reports/reports.routes.js';
import { currentEdition, editionDiff, knownCropIds, parseRegistryCsv, validityToday, writeEditionProducts } from './registry.service.js';

const EDITORS = REVIEWERS; // викладач, агроном, адміністратор
const STALE_DAYS = 45;
const today = () => dateInTz(new Date(), 'Europe/Kyiv');

function editionMeta(e: any) {
  if (!e) return null;
  const age = e.checked_at ? Math.floor((Date.parse(today()) - Date.parse(e.checked_at)) / 86400000) : null;
  return { ...e, status_text: EDITION_STATUS_TEXT[e.status as keyof typeof EDITION_STATUS_TEXT], days_since_check: age, stale: age !== null && age > STALE_DAYS };
}

async function registryInfo() {
  const e = await currentEdition(getPool());
  const count = e ? await one<{ n: number }>('SELECT count(*)::int AS n FROM registry_products WHERE edition_id = $1', [e.id]) : null;
  return { edition: editionMeta(e), products: count?.n ?? 0, stale_after_days: STALE_DAYS };
}

async function withUses(rows: any[]) {
  if (!rows.length) return [];
  const uses = await query(
    `SELECT u.*, u.rate_min::float8 AS rate_min, u.rate_max::float8 AS rate_max, c.name AS crop_name FROM registry_uses u LEFT JOIN crops c ON c.id = u.crop_id WHERE u.product_id = ANY($1) ORDER BY u.crop_text, u.target`,
    [rows.map((r) => r.id)]
  );
  const d = today();
  return rows.map((r) => ({ ...r, class_text: productClassTitle(r.product_class), validity: validityToday(r, d), uses: uses.filter((u) => u.product_id === r.id) }));
}

async function searchProducts(ctx: Ctx) {
  me(ctx);
  const e = await currentEdition(getPool());
  if (!e) return { edition: null, items: [] };
  const q = (ctx.query.get('q') ?? '').trim().slice(0, 100);
  const crop = ctx.query.get('crop_id');
  const pclass = ctx.query.get('class');
  const rows = await query(
    `SELECT p.* FROM registry_products p
      WHERE p.edition_id = $1
        AND ($2 = '' OR lower(p.name) LIKE '%' || lower($2) || '%' OR lower(p.registration_number) LIKE '%' || lower($2) || '%' OR lower(p.active_substances::text) LIKE '%' || lower($2) || '%')
        AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM registry_uses u WHERE u.product_id = p.id AND u.crop_id = $3))
        AND ($4::text IS NULL OR p.product_class = $4)
      ORDER BY lower(p.name) LIMIT 200`,
    [e.id, q, crop || null, pclass || null]
  );
  return { edition: editionMeta(e), items: await withUses(rows) };
}

async function getRegistryProduct(ctx: Ctx) {
  me(ctx);
  const id = idParam(ctx);
  const p = await one('SELECT * FROM registry_products WHERE id = $1', [id]);
  if (!p) throw notFound('Запис реєстру не знайдено');
  const e = await one('SELECT * FROM registry_editions WHERE id = $1', [p.edition_id]);
  if (e.status === 'draft' || e.status === 'reviewed') {
    if (!EDITORS.includes(me(ctx).role)) throw notFound('Запис реєстру не знайдено');
  }
  const cur = await currentEdition(getPool());
  const [item] = await withUses([p]);
  // у чинній редакції за тим самим номером — для старих записів журналу
  const inCurrent = cur && cur.id !== e.id ? await one('SELECT id, name, status, valid_until FROM registry_products WHERE edition_id = $1 AND registration_number = $2', [cur.id, p.registration_number]) : null;
  return { product: item, edition: editionMeta(e), is_current: cur?.id === e.id, in_current: inCurrent };
}

async function byNumber(ctx: Ctx) {
  me(ctx);
  const e = await currentEdition(getPool());
  if (!e) throw notFound('Чинну редакцію реєстру не опубліковано');
  const p = await one('SELECT * FROM registry_products WHERE edition_id = $1 AND registration_number = $2', [e.id, ctx.params.number]);
  if (!p) throw notFound('У чинній редакції такого номера немає');
  const [item] = await withUses([p]);
  return { product: item, edition: editionMeta(e) };
}

// ── Редакції (редактор/публікатор) ───────────────────────────────────────────
async function listEditions(ctx: Ctx) {
  const u = me(ctx);
  if (!EDITORS.includes(u.role)) throw forbidden();
  const rows = await query(
    `SELECT e.*, (SELECT count(*)::int FROM registry_products p WHERE p.edition_id = e.id) AS products,
            cu.display_name AS created_by_name, ru.display_name AS reviewed_by_name, pu.display_name AS published_by_name
       FROM registry_editions e LEFT JOIN users cu ON cu.id = e.created_by LEFT JOIN users ru ON ru.id = e.reviewed_by LEFT JOIN users pu ON pu.id = e.published_by
      ORDER BY (e.status = 'published') DESC, e.created_at DESC`
  );
  return { items: rows.map(editionMeta), can_publish: u.role === 'admin' };
}

const editionSchema = v.object({
  title: v.string({ min: 5, max: 300 }),
  source_url: v.optional(v.nullable(v.string({ max: 1000, pattern: /^https?:\/\//, patternMessage: 'Посилання має починатися з http(s)://' }))),
  published_at: v.optional(v.nullable(v.date())),
  notes: v.optional(v.nullable(v.string({ max: 4000 }))),
  copy_current: v.optional(v.boolean())
});

async function createEdition(ctx: Ctx) {
  const u = me(ctx);
  if (!EDITORS.includes(u.role)) throw forbidden();
  const b = await ctx.body(editionSchema);
  return tx(async (db) => {
    const e = await one(
      `INSERT INTO registry_editions (title, source_url, published_at, notes, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [b.title, b.source_url ?? null, b.published_at ?? null, b.notes ?? null, u.id],
      db
    );
    let copied = 0;
    if (b.copy_current) {
      const cur = await currentEdition(db);
      if (cur) {
        const prods = await query('SELECT * FROM registry_products WHERE edition_id = $1', [cur.id], db);
        for (const p of prods) {
          const np = await one<{ id: string }>(
            `INSERT INTO registry_products (edition_id, registration_number, name, kind, product_class, active_substances, formulation, registrant, valid_until, status, hazard_class, label_url, restrictions)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
            [e.id, p.registration_number, p.name, p.kind, p.product_class, JSON.stringify(p.active_substances), p.formulation, p.registrant, p.valid_until, p.status, p.hazard_class, p.label_url, p.restrictions],
            db
          );
          await query(
            `INSERT INTO registry_uses (product_id, crop_id, crop_text, target, rate_min, rate_max, rate_unit, max_applications, phi_days, timing)
             SELECT $2, crop_id, crop_text, target, rate_min, rate_max, rate_unit, max_applications, phi_days, timing FROM registry_uses WHERE product_id = $1`,
            [p.id, np!.id],
            db
          );
          copied++;
        }
      }
    }
    await audit(db, ctx, { action: 'registry.edition_create', objectType: 'registry_edition', objectId: e.id, after: { title: e.title, copied } });
    return created({ ...editionMeta(e), copied });
  });
}

async function getEditionFor(db: Parameters<typeof one>[2], id: string, lock = false) {
  const e = await one(`SELECT * FROM registry_editions WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id], db);
  if (!e) throw notFound('Редакцію не знайдено');
  return e;
}

async function importCsv(ctx: Ctx) {
  const u = me(ctx);
  if (!EDITORS.includes(u.role)) throw forbidden();
  const id = idParam(ctx);
  const mode = ctx.query.get('mode') === 'append' ? 'append' : 'replace';
  const dry = ctx.query.get('dry_run') === '1';
  const raw = await ctx.rawBody(5 * 1024 * 1024);
  const text = raw.toString('utf8');
  if (!text.trim()) throw unprocessable('Порожній файл');
  return tx(async (db) => {
    const e = await getEditionFor(db, id, true);
    if (e.status === 'published' || e.status === 'retired') throw conflict('Опубліковану редакцію не можна змінювати — створіть нову (можна скопіювати чинну)');
    const parsed = parseRegistryCsv(text, await knownCropIds(db));
    if (parsed.rows > 50000) throw unprocessable('Забагато рядків (понад 50 000)');
    const report = { rows: parsed.rows, products: parsed.products.length, uses: parsed.products.reduce((s, p) => s + p.uses.length, 0), errors: parsed.errors.slice(0, 200), errors_total: parsed.errors.length, warnings: parsed.warnings.slice(0, 200), warnings_total: parsed.warnings.length, dry_run: dry, mode };
    if (dry || parsed.errors.length) return { ...report, written: false };
    await writeEditionProducts(db, id, parsed.products, mode);
    // зміст змінено — потрібна повторна перевірка редактором
    await query(`UPDATE registry_editions SET status = 'draft', reviewed_by = NULL, reviewed_at = NULL, updated_at = now() WHERE id = $1`, [id], db);
    await audit(db, ctx, { action: 'registry.import', objectType: 'registry_edition', objectId: id, after: { products: report.products, uses: report.uses, mode } });
    return { ...report, written: true };
  });
}

async function diff(ctx: Ctx) {
  const u = me(ctx);
  if (!EDITORS.includes(u.role)) throw forbidden();
  const id = idParam(ctx);
  await getEditionFor(getPool(), id);
  return editionDiff(getPool(), id);
}

async function review(ctx: Ctx) {
  const u = me(ctx);
  if (!EDITORS.includes(u.role)) throw forbidden();
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ note: v.optional(v.nullable(v.string({ max: 2000 }))) }));
  return tx(async (db) => {
    const e = await getEditionFor(db, id, true);
    if (e.status !== 'draft') throw conflict('Перевірити можна лише чернетку');
    const n = await one<{ n: number }>('SELECT count(*)::int AS n FROM registry_products WHERE edition_id = $1', [id], db);
    if (!n?.n) throw unprocessable('Редакція порожня — спершу імпортуйте записи');
    if (!e.source_url) throw unprocessable('Вкажіть посилання на офіційне джерело редакції');
    const row = await one(`UPDATE registry_editions SET status = 'reviewed', reviewed_by = $2, reviewed_at = now(), notes = COALESCE($3, notes), updated_at = now() WHERE id = $1 RETURNING *`, [id, u.id, b.note ?? null], db);
    await audit(db, ctx, { action: 'registry.review', objectType: 'registry_edition', objectId: id, after: { note: b.note ?? null } });
    return editionMeta(row);
  });
}

async function publish(ctx: Ctx) {
  const u = me(ctx);
  if (u.role !== 'admin') throw forbidden('Публікує адміністратор після перевірки редактором (ТЗ §27.2)');
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ checked_at: v.date() }));
  if (b.checked_at > today()) throw unprocessable('Дата перевірки не може бути в майбутньому');
  return tx(async (db) => {
    const e = await getEditionFor(db, id, true);
    if (e.status !== 'reviewed') throw conflict('Опублікувати можна лише перевірену редактором редакцію');
    if (e.reviewed_by === u.id) throw unprocessable('Перевіряє й публікує різні люди (принцип чотирьох очей)');
    const prev = await currentEdition(db);
    if (prev) await query(`UPDATE registry_editions SET status = 'retired', updated_at = now() WHERE id = $1`, [prev.id], db);
    const row = await one(
      `UPDATE registry_editions SET status = 'published', checked_at = $2, published_by = $3, activated_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
      [id, b.checked_at, u.id],
      db
    );
    await audit(db, ctx, { action: 'registry.publish', objectType: 'registry_edition', objectId: id, before: prev ? { previous: prev.id } : undefined, after: { checked_at: b.checked_at } });
    return editionMeta(row);
  });
}

/** Повторна звірка чинної редакції з офіційним джерелом без змін змісту — оновлює дату перевірки. */
async function markChecked(ctx: Ctx) {
  const u = me(ctx);
  if (u.role !== 'admin') throw forbidden();
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ checked_at: v.date(), note: v.optional(v.nullable(v.string({ max: 1000 }))) }));
  if (b.checked_at > today()) throw unprocessable('Дата перевірки не може бути в майбутньому');
  return tx(async (db) => {
    const e = await getEditionFor(db, id, true);
    if (e.status !== 'published') throw conflict('Дату перевірки оновлюють для чинної редакції');
    if (e.checked_at && b.checked_at < e.checked_at) throw unprocessable('Нова дата перевірки раніша за попередню');
    const row = await one(`UPDATE registry_editions SET checked_at = $2, updated_at = now() WHERE id = $1 RETURNING *`, [id, b.checked_at], db);
    await audit(db, ctx, { action: 'registry.checked', objectType: 'registry_edition', objectId: id, before: { checked_at: e.checked_at }, after: { checked_at: b.checked_at, note: b.note ?? null } });
    return editionMeta(row);
  });
}

async function deleteEdition(ctx: Ctx) {
  const u = me(ctx);
  if (!EDITORS.includes(u.role)) throw forbidden();
  const id = idParam(ctx);
  return tx(async (db) => {
    const e = await getEditionFor(db, id, true);
    if (e.status === 'published' || e.status === 'retired') throw conflict('Опубліковані редакції не видаляються — на них посилаються записи журналу');
    await query('DELETE FROM registry_products WHERE edition_id = $1', [id], db);
    await query('DELETE FROM registry_editions WHERE id = $1', [id], db);
    await audit(db, ctx, { action: 'registry.edition_delete', objectType: 'registry_edition', objectId: id, before: { title: e.title } });
    return noContent();
  });
}

// ── Журнал обробок господарства (ТЗ §9.2) ────────────────────────────────────
async function treatments(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  await getFarmFor(getPool(), user, farmId, 'read');
  const season = ctx.query.get('season');
  const rows = await query(
    `SELECT o.id, o.performed_from, o.performed_to, o.area_ha, o.operator_name, o.params, o.weather, o.official_doc_ref, o.machinery_snapshot, o.photo_ids,
            f.id AS field_id, f.name AS field_name, cr.name AS crop_name, s.year AS season_year, u.display_name AS author_name,
            (SELECT json_agg(json_build_object('lot_code', l.lot_code, 'quantity', iu.quantity_value::float8, 'unit', iu.quantity_unit))
               FROM input_usages iu JOIN input_lots l ON l.id = iu.input_lot_id WHERE iu.operation_id = o.id AND iu.reversed_at IS NULL AND l.category = 'pesticide') AS lots
       FROM operations o JOIN fields f ON f.id = o.field_id JOIN crop_cycles cc ON cc.id = o.crop_cycle_id JOIN crops cr ON cr.id = cc.crop_id
       JOIN seasons s ON s.id = cc.season_id JOIN users u ON u.id = o.created_by
      WHERE f.farm_id = $1 AND o.kind = 'fact' AND o.type = 'protection' AND o.status <> 'rejected'
        AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id)
        AND ($2::int IS NULL OR s.year = $2) AND ${fieldAccessSql('f', '$3', '$4')}
      ORDER BY o.performed_from DESC LIMIT 1000`,
    [farmId, season && /^\d{4}$/.test(season) ? Number(season) : null, user.id, user.role]
  );
  const items = rows.map((r) => {
    const p = r.params ?? {};
    const snap = p.registry_snapshot ?? null;
    return {
      id: r.id, performed_from: r.performed_from, performed_to: r.performed_to, field_id: r.field_id, field_name: r.field_name, crop_name: r.crop_name, season_year: r.season_year,
      product_name: snap?.name ?? p.product_name, registration_number: snap?.registration_number ?? null, edition_title: snap?.edition_title ?? null,
      target: p.target, bbch: p.bbch ?? null, zone: p.zone ?? null, rate: p.product_rate ?? null, area_ha: r.area_ha, operator_name: r.operator_name,
      machinery: r.machinery_snapshot ? `${r.machinery_snapshot.model} (${r.machinery_snapshot.asset_code})` : null, weather: r.weather?.summary ?? null,
      official_doc_ref: r.official_doc_ref, buffer_notes: p.buffer_notes ?? null, lots: r.lots ?? [], compliance: p.compliance ?? { status: 'unverified', checks: [] },
      author_name: r.author_name
    };
  });
  if (ctx.query.get('format') === 'csv') {
    const head = ['Дата й час', 'Поле', 'Зона', 'Культура', 'Фаза BBCH', 'Препарат', '№ реєстрації', 'Редакція реєстру', 'Партія (склад)', 'Об’єкт', 'Норма', 'Площа, га', 'Оператор', 'Техніка', 'Погода', 'Буферні зони / примітки', 'Документ', 'Перевірка за реєстром'];
    const lines = [head.map(csvCell).join(';')];
    for (const t of items) {
      lines.push([
        new Date(t.performed_from).toISOString().slice(0, 16).replace('T', ' '), t.field_name, t.zone ?? '', t.crop_name, t.bbch ?? '', t.product_name, t.registration_number ?? '', t.edition_title ?? '',
        t.lots.map((l: any) => `${l.lot_code}: ${l.quantity} ${l.unit}`).join(', '), t.target, t.rate ? formatQuantity(t.rate) : '', t.area_ha ?? '', t.operator_name ?? '', t.machinery ?? '', t.weather ?? '',
        t.buffer_notes ?? '', t.official_doc_ref ?? '', COMPLIANCE_TEXT[t.compliance.status as keyof typeof COMPLIANCE_TEXT] ?? t.compliance.status
      ].map(csvCell).join(';'));
    }
    await audit(getPool(), ctx, { action: 'report.export_csv', objectType: 'report', objectId: 'treatments', after: { rows: items.length, season } });
    return rawReply(200, '﻿' + lines.join('\r\n') + '\r\n', { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="rodiva-treatments${season ? '-' + season : ''}.csv"` });
  }
  return { items };
}

export function registerRegistryRoutes(r: Router): void {
  r.get('/api/v1/registry', registryInfo, { auth: true });
  r.get('/api/v1/registry/products', searchProducts, { auth: true });
  r.get('/api/v1/registry/products/:id', getRegistryProduct, { auth: true });
  r.get('/api/v1/registry/by-number/:number', byNumber, { auth: true });
  r.get('/api/v1/registry/editions', listEditions, { auth: true });
  r.post('/api/v1/registry/editions', createEdition, { auth: true });
  r.post('/api/v1/registry/editions/:id/import', importCsv, { auth: true });
  r.get('/api/v1/registry/editions/:id/diff', diff, { auth: true });
  r.post('/api/v1/registry/editions/:id/review', review, { auth: true });
  r.post('/api/v1/registry/editions/:id/publish', publish, { auth: true });
  r.post('/api/v1/registry/editions/:id/checked', markChecked, { auth: true });
  r.delete('/api/v1/registry/editions/:id', deleteEdition, { auth: true });
  r.get('/api/v1/farms/:id/treatments', treatments, { auth: true });
}
