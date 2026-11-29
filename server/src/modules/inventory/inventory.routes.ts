// Склад (ТЗ §5.10, §10.2–10.3): номенклатура, партії, журнал руху, списання/коригування/сторно,
// FIFO-перегляд, розбіжності, трасування «партія → операції → поля → урожай» і «поле → що використано».
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, conflict, created, idParam, me, notFound, rawReply, unprocessable, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { allocateFifo, categoryTitleInv, EPS, expiryStatus, fifoOrder, MOVEMENT_TEXT, r3, stockStatus, WRITEOFF_REASONS, type MovementKind } from '../../../../shared/src/inventory.js';
import { convert, convertible, type Unit } from '../../../../shared/src/units.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { audit } from '../audit/audit.js';
import { fieldAccessSql, getFarmFor, getFieldFor } from '../access.js';
import { csvCell } from '../reports/reports.routes.js';
import { getProduct, lotBalance, productBalance, productLots, recordMaterials, planMaterials } from './inventory.service.js';

const CATEGORIES = ['seed', 'fertilizer', 'pesticide', 'fuel', 'other'] as const;

async function canManageFarm(user: Parameters<typeof getFarmFor>[1], farmId: string): Promise<boolean> {
  return getFarmFor(getPool(), user, farmId, 'manage').then(() => true, () => false);
}

// ── Номенклатура ─────────────────────────────────────────────────────────────
async function listProducts(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  const farm = await getFarmFor(getPool(), user, farmId, 'read');
  const today = dateInTz(new Date(), farm.timezone);
  const category = ctx.query.get('category');
  const withArchived = ctx.query.get('archived') === '1';
  const rows = await query(
    `SELECT p.*, p.min_stock_value::float8 AS min_stock_value, c.name AS crop_name, vr.name AS variety_name,
            (SELECT count(*)::int FROM material_shortfalls s WHERE s.product_id = p.id AND s.status = 'open') AS open_shortfalls
       FROM products p LEFT JOIN crops c ON c.id = p.crop_id LEFT JOIN varieties vr ON vr.id = p.variety_id
      WHERE p.farm_id = $1 AND ($2::text IS NULL OR p.category = $2) AND ($3 OR p.archived_at IS NULL)
      ORDER BY p.category, lower(p.name)`,
    [farmId, CATEGORIES.includes(category as any) ? category : null, withArchived]
  );
  const lots = await query(
    `SELECT l.id, l.product_id, l.lot_code, b.balance::float8 AS balance, l.quantity_unit AS unit, l.received_at, l.created_at::text AS created_at, l.expires_at
       FROM input_lots l JOIN lot_balances b ON b.lot_id = l.id WHERE l.farm_id = $1`,
    [farmId]
  );
  return {
    today,
    items: rows.map((p) => {
      const own = lots.filter((l) => l.product_id === p.id);
      const balance = r3(own.reduce((s, l) => s + (convertible(l.unit, p.unit) ? convert({ value: l.balance, unit: l.unit }, p.unit).value : 0), 0));
      const active = own.filter((l) => l.balance > EPS);
      return {
        ...p,
        balance,
        status: stockStatus(balance, p.min_stock_value),
        lots_total: own.length,
        lots_active: active.length,
        expired_lots: active.filter((l) => expiryStatus(l.expires_at, today) === 'expired').length,
        expiring_lots: active.filter((l) => expiryStatus(l.expires_at, today) === 'soon').length,
        fifo_next: fifoOrder(active.filter((l) => expiryStatus(l.expires_at, today) !== 'expired'))[0]?.lot_code ?? null
      };
    }),
    can_manage: await canManageFarm(user, farmId)
  };
}

const productSchema = v.object({
  category: v.enum(CATEGORIES),
  name: v.string({ min: 2, max: 200 }),
  crop_id: v.optional(v.nullable(v.string({ min: 2, max: 40 }))),
  variety_id: v.optional(v.nullable(v.uuid())),
  unit: v.enum(['kg', 'l', 'pcs'] as const),
  min_stock: v.optional(v.nullable(v.number({ min: 0, max: 1e8 }))),
  notes: v.optional(v.nullable(v.string({ max: 2000 }))),
  registry_number: v.optional(v.nullable(v.string({ min: 2, max: 60 })))
});

async function createProduct(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  const b = await ctx.body(productSchema);
  return tx(async (db) => {
    await getFarmFor(db, user, farmId, 'manage');
    const dup = await one(
      `SELECT id FROM products WHERE farm_id = $1 AND category = $2 AND lower(name) = lower($3) AND COALESCE(variety_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($4::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
      [farmId, b.category, b.name, b.variety_id ?? null],
      db
    );
    if (dup) throw unprocessable('Такий матеріал уже є в номенклатурі — додайте до нього нову партію', [{ path: 'name', message: 'Уже існує' }]);
    const p = await one(
      `INSERT INTO products (farm_id, category, name, crop_id, variety_id, unit, min_stock_value, notes, registry_number, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [farmId, b.category, b.name, b.crop_id ?? null, b.variety_id ?? null, b.unit, b.min_stock ?? null, b.notes ?? null, b.category === 'pesticide' ? b.registry_number ?? null : null, user.id],
      db
    );
    await audit(db, ctx, { action: 'product.create', objectType: 'product', objectId: p.id, after: p });
    return created(p);
  });
}

const productPatch = v.object({
  version: v.number({ int: true, min: 1 }),
  name: v.optional(v.string({ min: 2, max: 200 })),
  min_stock: v.optional(v.nullable(v.number({ min: 0, max: 1e8 }))),
  notes: v.optional(v.nullable(v.string({ max: 2000 }))),
  archived: v.optional(v.boolean()),
  registry_number: v.optional(v.nullable(v.string({ min: 2, max: 60 })))
});

async function patchProduct(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(productPatch);
  return tx(async (db) => {
    const p = await getProduct(db, id);
    if (!p) throw notFound('Матеріал не знайдено');
    await getFarmFor(db, user, p.farm_id, 'manage');
    if (p.version !== b.version) throw conflict('Картку матеріалу змінено іншим користувачем. Оновіть сторінку.', { server: p });
    if (b.archived && (await productBalance(db, p)) > EPS) throw unprocessable('Не можна архівувати матеріал із залишком — спершу спишіть його');
    const row = await one(
      `UPDATE products SET name = $2, min_stock_value = $3, notes = $4, archived_at = CASE WHEN $5::boolean IS NULL THEN archived_at WHEN $5 THEN now() ELSE NULL END,
              registry_number = $6, updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
      [id, b.name ?? p.name, 'min_stock' in b ? b.min_stock ?? null : p.min_stock_value, 'notes' in b ? b.notes ?? null : (p as any).notes, b.archived ?? null,
        p.category === 'pesticide' ? ('registry_number' in b ? b.registry_number ?? null : (p as any).registry_number) : null],
      db
    );
    await audit(db, ctx, { action: 'product.update', objectType: 'product', objectId: id, before: p, after: row });
    return { product: row };
  });
}

async function getProductCard(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const p = await one('SELECT p.*, p.min_stock_value::float8 AS min_stock_value, c.name AS crop_name, vr.name AS variety_name FROM products p LEFT JOIN crops c ON c.id = p.crop_id LEFT JOIN varieties vr ON vr.id = p.variety_id WHERE p.id = $1', [id]);
  if (!p) throw notFound('Матеріал не знайдено');
  const farm = await getFarmFor(db, user, p.farm_id, 'read');
  const today = dateInTz(new Date(), farm.timezone);
  const lots = fifoOrder(await productLots(db, id));
  let rank = 0;
  const lotsOut = lots.map((l) => {
    const exp = expiryStatus(l.expires_at, today);
    const usable = l.balance > EPS && exp !== 'expired';
    return { ...l, expiry: exp, fifo_rank: usable ? ++rank : null };
  });
  const movements = await query(
    `SELECT m.*, m.delta_value::float8 AS delta_value, l.lot_code, u.display_name AS author_name, f.name AS field_name, o.field_id, o.type AS operation_type
       FROM stock_movements m JOIN input_lots l ON l.id = m.lot_id LEFT JOIN users u ON u.id = m.created_by
       LEFT JOIN operations o ON o.id = m.operation_id LEFT JOIN fields f ON f.id = o.field_id
      WHERE l.product_id = $1 ORDER BY m.occurred_at DESC, m.created_at DESC LIMIT 100`,
    [id]
  );
  const balance = await productBalance(db, p);
  return {
    product: p,
    balance,
    status: stockStatus(balance, p.min_stock_value),
    lots: lotsOut,
    movements: movements.map((m) => ({ ...m, kind_text: MOVEMENT_TEXT[m.kind as MovementKind] })),
    can_manage: await canManageFarm(user, p.farm_id)
  };
}

async function allocationPreview(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ quantity: v.quantity(['kg', 't', 'g', 'l', 'pcs'], { positive: true }), lot_id: v.optional(v.nullable(v.uuid())) }));
  const p = await getProduct(getPool(), id);
  if (!p) throw notFound('Матеріал не знайдено');
  const farm = await getFarmFor(getPool(), user, p.farm_id, 'read');
  if (!convertible(b.quantity.unit, p.unit as Unit)) throw unprocessable('Несумісні одиниці для цього матеріалу');
  const today = dateInTz(new Date(), farm.timezone);
  const lots = await productLots(getPool(), id);
  if (b.lot_id) {
    const lot = lots.find((l) => l.id === b.lot_id);
    if (!lot) throw unprocessable('Партія не належить цьому матеріалу');
    return { mode: 'manual', ...allocateFifo([lot], b.quantity, today, { allowExpired: true }) };
  }
  return { mode: 'fifo', ...allocateFifo(lots, b.quantity, today) };
}

// ── Партії ──────────────────────────────────────────────────────────────────
async function listLots(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  const farm = await getFarmFor(getPool(), user, farmId, 'read');
  const today = dateInTz(new Date(), farm.timezone);
  const category = ctx.query.get('category');
  const productId = ctx.query.get('product_id');
  const rows = await query(
    `SELECT l.*, c.name AS crop_name, vr.name AS variety_name, b.balance::float8 AS balance_value, p.name AS product_name, p.unit AS product_unit
       FROM input_lots l JOIN lot_balances b ON b.lot_id = l.id JOIN products p ON p.id = l.product_id
       LEFT JOIN crops c ON c.id = l.crop_id LEFT JOIN varieties vr ON vr.id = l.variety_id
      WHERE l.farm_id = $1 AND ($2::text IS NULL OR l.category = $2) AND ($3::uuid IS NULL OR l.product_id = $3)
      ORDER BY l.received_at DESC NULLS LAST, l.lot_code`,
    [farmId, CATEGORIES.includes(category as any) ? category : null, productId && /^[0-9a-f-]{36}$/i.test(productId) ? productId : null]
  );
  return { items: rows.map((l) => ({ ...l, expiry: expiryStatus(l.expires_at, today) })) };
}

const lotSchema = v.object({
  product_id: v.optional(v.nullable(v.uuid())),
  /** Без product_id — категорія й назва обов'язкові (номенклатура знайдеться або створиться). */
  category: v.optional(v.enum(CATEGORIES)),
  name: v.optional(v.string({ min: 2, max: 200 })),
  crop_id: v.optional(v.nullable(v.string({ min: 2, max: 40 }))),
  variety_id: v.optional(v.nullable(v.uuid())),
  lot_code: v.string({ min: 1, max: 60 }),
  quantity: v.quantity(['kg', 't', 'l', 'pcs'], { positive: true }),
  declared_germination_pct: v.optional(v.nullable(v.number({ min: 0, max: 100 }))),
  purity_pct: v.optional(v.nullable(v.number({ min: 0, max: 100 }))),
  tsw_g: v.optional(v.nullable(v.number({ min: 0.1, max: 2000 }))),
  checked_at: v.optional(v.nullable(v.date())),
  certificate_number: v.optional(v.nullable(v.string({ max: 100 }))),
  certificate_source: v.enum(['registry', 'paper', 'none'] as const),
  certificate_ref: v.optional(v.nullable(v.string({ max: 500 }))),
  certificate_checked_at: v.optional(v.nullable(v.date())),
  storage_location: v.optional(v.nullable(v.string({ max: 200 }))),
  received_at: v.optional(v.nullable(v.date())),
  expires_at: v.optional(v.nullable(v.date())),
  document_ref: v.optional(v.nullable(v.string({ max: 500 })))
});

async function createLot(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  const b = await ctx.body(lotSchema);
  if (b.certificate_source !== 'none' && !b.certificate_checked_at) throw unprocessable('Вкажіть дату перевірки сертифіката', [{ path: 'certificate_checked_at', message: 'Обов’язково для джерела сертифіката' }]);
  if (b.certificate_source === 'registry' && !b.certificate_ref) throw unprocessable('Для реєстру вкажіть посилання або номер запису', [{ path: 'certificate_ref', message: 'Посилання на офіційний запис' }]);
  if (b.expires_at && b.received_at && b.expires_at < b.received_at) throw unprocessable('Строк придатності раніше за дату надходження', [{ path: 'expires_at', message: 'Перевірте дату' }]);
  if (b.received_at && b.received_at > dateInTz(new Date(), 'Europe/Kyiv')) throw unprocessable('Дата надходження не може бути в майбутньому', [{ path: 'received_at', message: 'У майбутньому' }]);
  return tx(async (db) => {
    await getFarmFor(db, user, farmId, 'manage');
    let name = b.name ?? '';
    let category: string = b.category ?? '';
    if (!b.product_id && (!b.name || !b.category)) throw unprocessable('Оберіть матеріал із номенклатури або вкажіть категорію й назву', [{ path: 'product_id', message: 'Оберіть матеріал' }]);
    if (b.product_id) {
      const p = await getProduct(db, b.product_id);
      if (!p || p.farm_id !== farmId) throw unprocessable('Матеріал не знайдено в номенклатурі господарства', [{ path: 'product_id', message: 'Оберіть матеріал' }]);
      if (!convertible(b.quantity.unit, p.unit as Unit)) throw unprocessable(`«${p.name}» обліковується в ${p.unit} — партія має бути в сумісних одиницях`, [{ path: 'quantity', message: 'Несумісні одиниці' }]);
      name = p.name;
      category = p.category;
    }
    const dup = await one('SELECT id FROM input_lots WHERE farm_id = $1 AND lot_code = $2', [farmId, b.lot_code], db);
    if (dup) throw unprocessable('Партія з таким кодом уже є на складі', [{ path: 'lot_code', message: 'Код зайнятий' }]);
    const row = await one(
      `INSERT INTO input_lots (farm_id, product_id, category, name, crop_id, variety_id, lot_code, quantity_value, quantity_unit, declared_germination_pct, purity_pct,
                               tsw_g, checked_at, certificate_number, certificate_source, certificate_ref, certificate_checked_at, storage_location,
                               received_at, expires_at, document_ref, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22) RETURNING *`,
      [
        farmId, b.product_id ?? null, category, name, b.crop_id ?? null, b.variety_id ?? null, b.lot_code, b.quantity.value, b.quantity.unit,
        b.declared_germination_pct ?? null, b.purity_pct ?? null, b.tsw_g ?? null, b.checked_at ?? null, b.certificate_number ?? null,
        b.certificate_source, b.certificate_ref ?? null, b.certificate_checked_at ?? null, b.storage_location ?? null, b.received_at ?? null,
        b.expires_at ?? null, b.document_ref ?? null, user.id
      ],
      db
    );
    await audit(db, ctx, { action: 'lot.create', objectType: 'input_lot', objectId: row.id, after: row });
    return created(row);
  });
}

/** Картка партії + трасування: рух, операції, поля, техніка, отриманий урожай (ТЗ §10.3). */
async function lotInfo(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const lot = await one('SELECT l.*, p.name AS product_name, p.unit AS product_unit FROM input_lots l JOIN products p ON p.id = l.product_id WHERE l.id = $1', [id]);
  if (!lot) throw notFound('Партію не знайдено');
  const farm = await getFarmFor(db, user, lot.farm_id, 'read');
  const today = dateInTz(new Date(), farm.timezone);
  const movements = await query(
    `SELECT m.*, m.delta_value::float8 AS delta_value, u.display_name AS author_name, r.id AS reversed_by, mc.model AS machine_model, mc.asset_code AS machine_code, me.machinery_id
       FROM stock_movements m LEFT JOIN users u ON u.id = m.created_by LEFT JOIN stock_movements r ON r.reverses_id = m.id
       LEFT JOIN machine_events me ON me.id = m.machine_event_id LEFT JOIN machinery mc ON mc.id = me.machinery_id
      WHERE m.lot_id = $1 ORDER BY m.occurred_at, m.created_at`,
    [id]
  );
  // операції, що витратили партію (поля, які користувач бачить; інші — агреговано)
  const usages = await query(
    `SELECT u.id AS usage_id, u.quantity_value::float8 AS quantity_value, u.quantity_unit, u.allocation, u.reversed_at,
            o.id AS operation_id, o.type, o.performed_from, o.operator_name, o.area_ha, o.machinery_snapshot,
            f.id AS field_id, f.name AS field_name, cc.id AS cycle_id, cr.name AS crop_name, s.year AS season_year, s.title AS season_title,
            ${fieldAccessSql('f', '$2', '$3')} AS visible
       FROM input_usages u JOIN operations o ON o.id = u.operation_id JOIN fields f ON f.id = o.field_id
       JOIN crop_cycles cc ON cc.id = o.crop_cycle_id JOIN crops cr ON cr.id = cc.crop_id JOIN seasons s ON s.id = cc.season_id
      WHERE u.input_lot_id = $1 ORDER BY o.performed_from`,
    [id, user.id, user.role]
  );
  const cycleIds = [...new Set(usages.filter((u) => u.visible && !u.reversed_at).map((u) => u.cycle_id))];
  const harvests = cycleIds.length
    ? await query(
        `SELECT h.crop_cycle_id, h.harvested_on, h.quantity_value::float8 AS quantity_value, h.quantity_unit, h.yield_t_ha::float8 AS yield_t_ha, h.moisture_pct::float8 AS moisture_pct, f.name AS field_name
           FROM harvests h JOIN fields f ON f.id = h.field_id WHERE h.crop_cycle_id = ANY($1) ORDER BY h.harvested_on`,
        [cycleIds]
      )
    : [];
  const hidden = usages.filter((u) => !u.visible && !u.reversed_at);
  return {
    lot: { ...lot, expiry: expiryStatus(lot.expires_at, today) },
    balance: await lotBalance(db, id),
    movements: movements.map((m) => ({ ...m, kind_text: MOVEMENT_TEXT[m.kind as MovementKind] })),
    usages: usages.filter((u) => u.visible).map(({ visible: _v, ...u }) => u),
    hidden_usages: hidden.length ? { count: hidden.length, quantity: r3(hidden.reduce((s, u) => s + u.quantity_value, 0)), unit: lot.quantity_unit } : null,
    harvests,
    can_manage: await canManageFarm(user, lot.farm_id)
  };
}

// ── Рух: списання, коригування, сторно ────────────────────────────────────────
const movementSchema = v.object({
  kind: v.enum(['writeoff', 'adjustment'] as const),
  quantity: v.quantity(['kg', 't', 'g', 'l', 'pcs'], { positive: true }),
  direction: v.optional(v.enum(['plus', 'minus'] as const)),
  reason_code: v.optional(v.enum(WRITEOFF_REASONS.map((r) => r.id) as unknown as readonly ['expired', 'damaged', 'lost', 'returned', 'other'])),
  reason: v.string({ min: 3, max: 500 }),
  document_ref: v.optional(v.nullable(v.string({ max: 500 }))),
  occurred_at: v.optional(v.datetime())
});

async function addMovement(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(movementSchema);
  return tx(async (db) => {
    const lot = await one('SELECT * FROM input_lots WHERE id = $1 FOR UPDATE', [id], db);
    if (!lot) throw notFound('Партію не знайдено');
    await getFarmFor(db, user, lot.farm_id, 'manage');
    if (!convertible(b.quantity.unit, lot.quantity_unit)) throw unprocessable('Несумісні одиниці для цієї партії', [{ path: 'quantity', message: 'Несумісні одиниці' }]);
    if (b.kind === 'adjustment' && !b.direction) throw unprocessable('Вкажіть, збільшити чи зменшити залишок', [{ path: 'direction', message: 'Оберіть' }]);
    if (b.kind === 'writeoff' && !b.reason_code) throw unprocessable('Оберіть причину списання', [{ path: 'reason_code', message: 'Оберіть' }]);
    const at = b.occurred_at ? new Date(b.occurred_at) : new Date();
    if (at.getTime() > Date.now() + 10 * 60_000) throw unprocessable('Дата руху не може бути в майбутньому');
    const amount = r3(convert(b.quantity, lot.quantity_unit).value);
    const delta = b.kind === 'writeoff' || b.direction === 'minus' ? -amount : amount;
    const bal = await lotBalance(db, id);
    if (bal && bal.value + delta < -EPS) throw unprocessable(`На залишку лише ${bal.value} ${lot.quantity_unit} — не можна зменшити більше`, [{ path: 'quantity', message: 'Більше за залишок' }]);
    const reasonTitle = b.reason_code ? WRITEOFF_REASONS.find((r) => r.id === b.reason_code)!.title : null;
    const m = await one(
      `INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, reason, document_ref, occurred_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [lot.farm_id, id, b.kind, delta, lot.quantity_unit, reasonTitle ? `${reasonTitle}: ${b.reason}` : b.reason, b.document_ref ?? null, at.toISOString(), user.id],
      db
    );
    await audit(db, ctx, { action: `stock.${b.kind}`, objectType: 'input_lot', objectId: id, after: m });
    return created({ movement: m, balance: await lotBalance(db, id) });
  });
}

async function reverseMovement(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ reason: v.string({ min: 3, max: 500 }) }));
  return tx(async (db) => {
    const m = await one('SELECT *, delta_value::float8 AS delta_value FROM stock_movements WHERE id = $1', [id], db);
    if (!m) throw notFound('Запис руху не знайдено');
    await getFarmFor(db, user, m.farm_id, 'manage');
    await query('SELECT id FROM input_lots WHERE id = $1 FOR UPDATE', [m.lot_id], db);
    if (!['receipt', 'writeoff', 'adjustment'].includes(m.kind)) {
      throw unprocessable(m.kind === 'issue' ? 'Витрату на операцію сторнують через виправлення факту операції — так зберігається трасування' : 'Цей запис не сторнується окремо');
    }
    const done = await one('SELECT id FROM stock_movements WHERE reverses_id = $1', [id], db);
    if (done) throw conflict('Запис уже сторновано');
    const bal = await lotBalance(db, m.lot_id);
    if (bal && bal.value - m.delta_value < -EPS) throw unprocessable('Сторно зробить залишок від’ємним — частину партії вже використано');
    const r = await one(
      `INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, reverses_id, reason, created_by) VALUES ($1, $2, 'reversal', $3, $4, $5, $6, $7) RETURNING *`,
      [m.farm_id, m.lot_id, -m.delta_value, m.unit, id, b.reason, user.id],
      db
    );
    await audit(db, ctx, { action: 'stock.reversal', objectType: 'stock_movement', objectId: id, after: r });
    return created({ movement: r, balance: await lotBalance(db, m.lot_id) });
  });
}

async function listMovements(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  await getFarmFor(getPool(), user, farmId, 'read');
  const q = ctx.query;
  const uuidOrNull = (s: string | null) => (s && /^[0-9a-f-]{36}$/i.test(s) ? s : null);
  const dateOrNull = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
  const kind = q.get('kind');
  const rows = await query(
    `SELECT m.id, m.occurred_at, m.kind, m.delta_value::float8 AS delta_value, m.unit, m.reason, m.document_ref, m.operation_id, m.reverses_id,
            l.id AS lot_id, l.lot_code, p.id AS product_id, p.name AS product_name, p.category, u.display_name AS author_name,
            CASE WHEN f.id IS NOT NULL AND ${fieldAccessSql('f', '$6', '$7')} THEN f.name END AS field_name,
            CASE WHEN f.id IS NOT NULL AND ${fieldAccessSql('f', '$6', '$7')} THEN f.id END AS field_id,
            mc.model AS machine_model, mc.asset_code AS machine_code
       FROM stock_movements m JOIN input_lots l ON l.id = m.lot_id JOIN products p ON p.id = l.product_id
       LEFT JOIN users u ON u.id = m.created_by LEFT JOIN operations o ON o.id = m.operation_id LEFT JOIN fields f ON f.id = o.field_id
       LEFT JOIN machine_events me ON me.id = m.machine_event_id LEFT JOIN machinery mc ON mc.id = me.machinery_id
      WHERE m.farm_id = $1 AND ($2::uuid IS NULL OR p.id = $2) AND ($3::text IS NULL OR m.kind = $3)
        AND ($4::date IS NULL OR m.occurred_at >= $4::date) AND ($5::date IS NULL OR m.occurred_at < $5::date + 1)
      ORDER BY m.occurred_at DESC, m.created_at DESC LIMIT 1000`,
    [farmId, uuidOrNull(q.get('product_id')), kind && kind in MOVEMENT_TEXT ? kind : null, dateOrNull(q.get('from')), dateOrNull(q.get('to')), user.id, user.role]
  );
  const items = rows.map((r) => ({ ...r, kind_text: MOVEMENT_TEXT[r.kind as MovementKind], category_text: categoryTitleInv(r.category) }));
  if (q.get('format') === 'csv') {
    const head = ['Дата', 'Вид руху', 'Категорія', 'Матеріал', 'Партія', 'Кількість', 'Одиниця', 'Поле', 'Техніка', 'Підстава', 'Документ', 'Автор'];
    const lines = [head.map(csvCell).join(';')];
    for (const r of items) {
      lines.push([
        new Date(r.occurred_at).toISOString().slice(0, 16).replace('T', ' '), r.kind_text, r.category_text, r.product_name, r.lot_code,
        String(r.delta_value).replace('.', ','), r.unit, r.field_name ?? '', r.machine_model ? `${r.machine_model} (${r.machine_code})` : '', r.reason ?? '', r.document_ref ?? '', r.author_name ?? ''
      ].map(csvCell).join(';'));
    }
    await audit(getPool(), ctx, { action: 'report.export_csv', objectType: 'report', objectId: 'stock-movements', after: { rows: items.length } });
    return rawReply(200, '﻿' + lines.join('\r\n') + '\r\n', { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="rodiva-stock-movements.csv"' });
  }
  return { items };
}

// ── Розбіжності ──────────────────────────────────────────────────────────────
async function listShortfalls(ctx: Ctx) {
  const user = me(ctx);
  const farmId = idParam(ctx);
  await getFarmFor(getPool(), user, farmId, 'read');
  const status = ctx.query.get('status') ?? 'open';
  return {
    items: await query(
      `SELECT s.*, s.quantity_value::float8 AS quantity_value, p.name AS product_name, p.unit AS product_unit, o.type AS operation_type, o.performed_from,
              f.id AS field_id, f.name AS field_name, ru.display_name AS resolved_by_name
         FROM material_shortfalls s JOIN products p ON p.id = s.product_id JOIN operations o ON o.id = s.operation_id JOIN fields f ON f.id = o.field_id
         LEFT JOIN users ru ON ru.id = s.resolved_by
        WHERE s.farm_id = $1 AND ($2 = 'all' OR s.status = $2) ORDER BY s.created_at DESC LIMIT 200`,
      [farmId, ['open', 'allocated', 'dismissed', 'reversed', 'all'].includes(status) ? status : 'open']
    )
  };
}

async function resolveShortfall(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const b = await ctx.body(v.object({ action: v.enum(['allocate', 'dismiss'] as const), lot_id: v.optional(v.nullable(v.uuid())), note: v.string({ min: 3, max: 500 }) }));
  return tx(async (db) => {
    const s = await one('SELECT *, quantity_value::float8 AS quantity_value FROM material_shortfalls WHERE id = $1 FOR UPDATE', [id], db);
    if (!s) throw notFound('Розбіжність не знайдено');
    const farm = await getFarmFor(db, user, s.farm_id, 'manage');
    if (s.status !== 'open') throw conflict('Розбіжність уже розібрано');
    if (b.action === 'allocate') {
      const { planned } = await planMaterials(db, s.farm_id, [{ product_id: s.product_id, lot_id: b.lot_id ?? null, quantity: { value: s.quantity_value, unit: s.unit } }], dateInTz(new Date(), farm.timezone));
      if (planned[0].allocation.shortfall) throw unprocessable(`Залишків досі не вистачає (бракує ${planned[0].allocation.shortfall.value} ${planned[0].allocation.shortfall.unit}). Спершу оформіть надходження або коригування.`);
      await recordMaterials(db, s.operation_id, s.farm_id, planned);
    }
    const row = await one(
      `UPDATE material_shortfalls SET status = $2, resolution_note = $3, resolved_by = $4, resolved_at = now() WHERE id = $1 RETURNING *`,
      [id, b.action === 'allocate' ? 'allocated' : 'dismissed', b.note, user.id],
      db
    );
    await audit(db, ctx, { action: `stock.shortfall_${b.action}`, objectType: 'material_shortfall', objectId: id, after: row });
    return { shortfall: row };
  });
}

// ── Трасування поля ──────────────────────────────────────────────────────────
/** «Яке насіння використовували на цьому полі? Чим обробляли? Якою технікою? Який результат?» (ТЗ §10.3) */
async function fieldTrace(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const db = getPool();
  const field = await getFieldFor(db, user, id, 'read');
  const cycles = await query(
    `SELECT cc.id, cc.status, cc.sowing_date, cr.name AS crop_name, vr.name AS variety_name, s.year AS season_year, s.title AS season_title
       FROM crop_cycles cc JOIN crops cr ON cr.id = cc.crop_id JOIN seasons s ON s.id = cc.season_id LEFT JOIN varieties vr ON vr.id = cc.variety_id
      WHERE cc.field_id = $1 ORDER BY s.year DESC, cc.created_at DESC`,
    [field.id]
  );
  const ops = await query(
    `SELECT o.id, o.crop_cycle_id, o.type, o.performed_from, o.operator_name, o.area_ha, o.machinery_id, o.machinery_snapshot, o.params->'machine_hours' AS machine_hours,
            o.supersedes_id, jsonb_array_length(o.problems) AS problems_count
       FROM operations o
      WHERE o.field_id = $1 AND o.kind = 'fact' AND o.status <> 'rejected'
        AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id)
      ORDER BY o.performed_from`,
    [field.id]
  );
  const usages = await query(
    `SELECT u.operation_id, u.quantity_value::float8 AS quantity_value, u.quantity_unit, u.allocation, l.id AS lot_id, l.lot_code, l.category,
            l.certificate_number, l.certificate_source, l.certificate_ref, l.certificate_checked_at, l.declared_germination_pct::float8 AS declared_germination_pct,
            p.id AS product_id, p.name AS product_name
       FROM input_usages u JOIN input_lots l ON l.id = u.input_lot_id JOIN products p ON p.id = l.product_id
       JOIN operations o ON o.id = u.operation_id
      WHERE o.field_id = $1 AND u.reversed_at IS NULL ORDER BY u.created_at, l.received_at NULLS LAST, l.lot_code`,
    [field.id]
  );
  const harvests = await query(
    `SELECT crop_cycle_id, harvested_on, quantity_value::float8 AS quantity_value, quantity_unit, yield_t_ha::float8 AS yield_t_ha, moisture_pct::float8 AS moisture_pct, storage, measurement_source
       FROM harvests WHERE field_id = $1 ORDER BY harvested_on`,
    [field.id]
  );
  const shortfalls = await query(`SELECT s.operation_id, s.quantity_value::float8 AS quantity_value, s.unit, p.name AS product_name FROM material_shortfalls s JOIN products p ON p.id = s.product_id JOIN operations o ON o.id = s.operation_id WHERE o.field_id = $1 AND s.status = 'open'`, [field.id]);
  return {
    field: { id: field.id, name: field.name, area_ha: field.area_ha },
    cycles: cycles.map((c) => {
      const cops = ops.filter((o) => o.crop_cycle_id === c.id).map((o) => ({
        ...o,
        materials: usages.filter((u) => u.operation_id === o.id),
        unallocated: shortfalls.filter((s) => s.operation_id === o.id)
      }));
      const seeds = cops.filter((o) => o.type === 'sowing').flatMap((o) => o.materials.filter((m: any) => m.category === 'seed'));
      const machines = new Map<string, { model: string; asset_code: string; operations: number }>();
      for (const o of cops) {
        const snap = o.machinery_snapshot as { model?: string; asset_code?: string } | null;
        if (!o.machinery_id || !snap) continue;
        const m = machines.get(o.machinery_id) ?? { model: snap.model ?? '', asset_code: snap.asset_code ?? '', operations: 0 };
        m.operations++;
        machines.set(o.machinery_id, m);
      }
      return {
        ...c,
        seed_lots: seeds,
        machinery: [...machines.entries()].map(([id, m]) => ({ id, ...m })),
        operations: cops,
        harvests: harvests.filter((h) => h.crop_cycle_id === c.id)
      };
    })
  };
}

export function registerInventoryRoutes(r: Router): void {
  r.get('/api/v1/farms/:id/products', listProducts, { auth: true });
  r.post('/api/v1/farms/:id/products', createProduct, { auth: true });
  r.get('/api/v1/products/:id', getProductCard, { auth: true });
  r.patch('/api/v1/products/:id', patchProduct, { auth: true });
  r.post('/api/v1/products/:id/allocation-preview', allocationPreview, { auth: true });
  r.get('/api/v1/farms/:id/lots', listLots, { auth: true });
  r.post('/api/v1/farms/:id/lots', createLot, { auth: true });
  r.get('/api/v1/lots/:id', lotInfo, { auth: true });
  r.post('/api/v1/lots/:id/movements', addMovement, { auth: true });
  r.post('/api/v1/movements/:id/reverse', reverseMovement, { auth: true });
  r.get('/api/v1/farms/:id/movements', listMovements, { auth: true });
  r.get('/api/v1/farms/:id/shortfalls', listShortfalls, { auth: true });
  r.post('/api/v1/shortfalls/:id/resolve', resolveShortfall, { auth: true });
  r.get('/api/v1/fields/:id/trace', fieldTrace, { auth: true });
}
