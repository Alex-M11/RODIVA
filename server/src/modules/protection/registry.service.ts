// Довідник державного реєстру пестицидів і агрохімікатів (ТЗ §9.1): редакції з датою перевірки,
// імпорт CSV з перевіркою кожного рядка, порівняння з чинною редакцією.
import { one, query, type Queryable } from '../../db/pool.js';
import { PRODUCT_CLASSES, REGISTRY_CSV_COLUMNS, registrationValidOn } from '../../../../shared/src/protection.js';
import { isValidDateString } from '../../../../shared/src/validation.js';

export interface EditionRow {
  id: string;
  title: string;
  source_url: string | null;
  published_at: string | null;
  checked_at: string | null;
  status: 'draft' | 'reviewed' | 'published' | 'retired';
  is_demo: boolean;
}

export async function currentEdition(db: Queryable): Promise<EditionRow | null> {
  return one<EditionRow>(`SELECT * FROM registry_editions WHERE status = 'published'`, [], db);
}

/** Розбір CSV (RFC 4180): лапки, подвоєні лапки, переноси в лапках; роздільник ; або , — за заголовком. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const delim = (firstLine.match(/;/g)?.length ?? 0) >= (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQ = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQ) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') inQ = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

export interface ParsedUse {
  crop_id: string | null;
  crop_text: string;
  target: string;
  rate_min: number | null;
  rate_max: number | null;
  rate_unit: 'l_ha' | 'kg_ha';
  max_applications: number | null;
  phi_days: number | null;
  timing: string | null;
}
export interface ParsedProduct {
  registration_number: string;
  name: string;
  kind: 'pesticide' | 'agrochemical';
  product_class: string;
  active_substances: string[];
  formulation: string | null;
  registrant: string | null;
  valid_until: string | null;
  status: 'active' | 'expired' | 'revoked';
  hazard_class: string | null;
  label_url: string | null;
  restrictions: string | null;
  uses: ParsedUse[];
}
export interface ImportIssue {
  line: number;
  message: string;
}

const num = (s: string): number | null => {
  const t = s.trim().replace(/\s/g, '').replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
};

/** Перевірка рядків CSV. Помилки рядка не зупиняють розбір — повертається звіт по рядках. */
export function parseRegistryCsv(text: string, knownCrops: Set<string>): { products: ParsedProduct[]; errors: ImportIssue[]; warnings: ImportIssue[]; rows: number } {
  const rows = parseCsv(text);
  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  if (!rows.length) return { products: [], errors: [{ line: 1, message: 'Файл порожній' }], warnings, rows: 0 };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const missing = REGISTRY_CSV_COLUMNS.filter((c) => !['active_substances', 'formulation', 'registrant', 'hazard_class', 'restrictions', 'label_url', 'timing', 'kind', 'status', 'crop_id', 'max_applications', 'phi_days', 'valid_until', 'rate_min'].includes(c) && !header.includes(c));
  if (missing.length) return { products: [], errors: [{ line: 1, message: `Немає обов’язкових колонок: ${missing.join(', ')}` }], warnings, rows: rows.length - 1 };
  const idx = (c: string) => header.indexOf(c);
  const get = (r: string[], c: string) => (idx(c) >= 0 ? (r[idx(c)] ?? '').trim() : '');
  const classes = new Set(PRODUCT_CLASSES.map((c) => c.id as string));
  const byNumber = new Map<string, ParsedProduct>();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const line = i + 1;
    const errs: string[] = [];
    const reg = get(r, 'registration_number');
    const name = get(r, 'name');
    if (!reg) errs.push('немає номера реєстрації');
    if (!name) errs.push('немає назви');
    const pclass = get(r, 'product_class') || 'other';
    if (!classes.has(pclass)) errs.push(`невідомий клас «${pclass}»`);
    const kind = (get(r, 'kind') || 'pesticide') as ParsedProduct['kind'];
    if (!['pesticide', 'agrochemical'].includes(kind)) errs.push(`невідомий вид «${kind}»`);
    const status = (get(r, 'status') || 'active') as ParsedProduct['status'];
    if (!['active', 'expired', 'revoked'].includes(status)) errs.push(`невідомий статус «${status}»`);
    const validUntil = get(r, 'valid_until') || null;
    if (validUntil && !isValidDateString(validUntil)) errs.push(`дата чинності «${validUntil}» — потрібен формат РРРР-ММ-ДД`);
    const label = get(r, 'label_url') || null;
    if (label && !/^https?:\/\//.test(label)) errs.push('label_url має бути посиланням http(s)');
    const cropId = get(r, 'crop_id') || null;
    if (cropId && !knownCrops.has(cropId)) errs.push(`культура «${cropId}» відсутня в довіднику культур`);
    const cropText = get(r, 'crop_text');
    if (!cropText) errs.push('немає назви культури (crop_text)');
    if (!cropId) warnings.push({ line, message: `культуру «${cropText}» не зіставлено з довідником — для журналу обробок цей рядок недоступний` });
    const target = get(r, 'target');
    if (!target) errs.push('немає об’єкта (шкідник/хвороба/бур’ян)');
    const unit = get(r, 'rate_unit') as ParsedUse['rate_unit'];
    if (!['l_ha', 'kg_ha'].includes(unit)) errs.push(`одиниця норми «${unit}» — допустимо l_ha або kg_ha`);
    const rmin = num(get(r, 'rate_min'));
    const rmax = num(get(r, 'rate_max'));
    if (Number.isNaN(rmin) || Number.isNaN(rmax)) errs.push('норма — не число');
    if (rmax === null) errs.push('немає максимальної норми (rate_max)');
    if (rmin !== null && rmax !== null && !Number.isNaN(rmin) && !Number.isNaN(rmax) && rmin > rmax) errs.push('мінімальна норма більша за максимальну');
    const maxApp = num(get(r, 'max_applications'));
    const phi = num(get(r, 'phi_days'));
    if (Number.isNaN(maxApp) || (maxApp !== null && (!Number.isInteger(maxApp) || maxApp < 1))) errs.push('кратність — ціле число ≥ 1');
    if (Number.isNaN(phi) || (phi !== null && (!Number.isInteger(phi) || phi < 0))) errs.push('строк очікування — ціле число днів ≥ 0');
    if (errs.length) {
      errors.push({ line, message: errs.join('; ') });
      continue;
    }
    let p = byNumber.get(reg);
    if (!p) {
      p = {
        registration_number: reg, name, kind, product_class: pclass,
        active_substances: get(r, 'active_substances').split(/\s*\|\s*/).filter(Boolean),
        formulation: get(r, 'formulation') || null, registrant: get(r, 'registrant') || null, valid_until: validUntil, status,
        hazard_class: get(r, 'hazard_class') || null, label_url: label, restrictions: get(r, 'restrictions') || null, uses: []
      };
      byNumber.set(reg, p);
    } else if (p.name !== name || p.valid_until !== validUntil || p.status !== status) {
      warnings.push({ line, message: `дані препарату № ${reg} відрізняються від попереднього рядка — використано перший` });
    }
    p.uses.push({ crop_id: cropId, crop_text: cropText, target, rate_min: rmin, rate_max: rmax, rate_unit: unit, max_applications: maxApp, phi_days: phi, timing: get(r, 'timing') || null });
  }
  return { products: [...byNumber.values()], errors, warnings, rows: rows.length - 1 };
}

export async function knownCropIds(db: Queryable): Promise<Set<string>> {
  return new Set((await query<{ id: string }>('SELECT id FROM crops', [], db)).map((r) => r.id));
}

export async function writeEditionProducts(db: Queryable, editionId: string, products: ParsedProduct[], mode: 'replace' | 'append'): Promise<{ products: number; uses: number }> {
  if (mode === 'replace') await query('DELETE FROM registry_products WHERE edition_id = $1', [editionId], db);
  let uses = 0;
  for (const p of products) {
    const row = await one<{ id: string }>(
      `INSERT INTO registry_products (edition_id, registration_number, name, kind, product_class, active_substances, formulation, registrant, valid_until, status, hazard_class, label_url, restrictions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (edition_id, registration_number) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind, product_class = EXCLUDED.product_class,
         active_substances = EXCLUDED.active_substances, formulation = EXCLUDED.formulation, registrant = EXCLUDED.registrant, valid_until = EXCLUDED.valid_until,
         status = EXCLUDED.status, hazard_class = EXCLUDED.hazard_class, label_url = EXCLUDED.label_url, restrictions = EXCLUDED.restrictions
       RETURNING id`,
      [editionId, p.registration_number, p.name, p.kind, p.product_class, JSON.stringify(p.active_substances), p.formulation, p.registrant, p.valid_until, p.status, p.hazard_class, p.label_url, p.restrictions],
      db
    );
    await query('DELETE FROM registry_uses WHERE product_id = $1', [row!.id], db);
    for (const u of p.uses) {
      await query(
        `INSERT INTO registry_uses (product_id, crop_id, crop_text, target, rate_min, rate_max, rate_unit, max_applications, phi_days, timing) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [row!.id, u.crop_id, u.crop_text, u.target, u.rate_min, u.rate_max, u.rate_unit, u.max_applications, u.phi_days, u.timing],
        db
      );
      uses++;
    }
  }
  return { products: products.length, uses };
}

/** Що змінилося відносно чинної редакції: нові, вилучені, змінені (чинність, статус, норми). */
export async function editionDiff(db: Queryable, editionId: string) {
  const cur = await currentEdition(db);
  const load = async (id: string) =>
    query<{ registration_number: string; name: string; status: string; valid_until: string | null; uses: string }>(
      `SELECT p.registration_number, p.name, p.status, p.valid_until,
              COALESCE(string_agg(u.crop_text || ':' || u.target || ':' || COALESCE(u.rate_min::text, '') || '-' || COALESCE(u.rate_max::text, '') || u.rate_unit || ':' || COALESCE(u.max_applications::text, '') || ':' || COALESCE(u.phi_days::text, ''), '|' ORDER BY u.crop_text, u.target), '') AS uses
         FROM registry_products p LEFT JOIN registry_uses u ON u.product_id = p.id WHERE p.edition_id = $1 GROUP BY p.id`,
      [id],
      db
    );
  const next = await load(editionId);
  const prev = cur && cur.id !== editionId ? await load(cur.id) : [];
  const prevMap = new Map(prev.map((p) => [p.registration_number, p]));
  const nextMap = new Map(next.map((p) => [p.registration_number, p]));
  const added = next.filter((p) => !prevMap.has(p.registration_number)).map((p) => ({ registration_number: p.registration_number, name: p.name }));
  const removed = prev.filter((p) => !nextMap.has(p.registration_number)).map((p) => ({ registration_number: p.registration_number, name: p.name }));
  const changed = next
    .filter((p) => prevMap.has(p.registration_number))
    .map((p) => {
      const o = prevMap.get(p.registration_number)!;
      const what: string[] = [];
      if (o.status !== p.status) what.push(`статус: ${o.status} → ${p.status}`);
      if (o.valid_until !== p.valid_until) what.push(`чинність до: ${o.valid_until ?? '—'} → ${p.valid_until ?? '—'}`);
      if (o.uses !== p.uses) what.push('регламенти застосування');
      if (o.name !== p.name) what.push('назва');
      return { registration_number: p.registration_number, name: p.name, changes: what };
    })
    .filter((c) => c.changes.length);
  return { against: cur ? { id: cur.id, title: cur.title } : null, added, removed, changed, total: next.length };
}

export function validityToday(p: { status: 'active' | 'expired' | 'revoked'; valid_until: string | null }, today: string) {
  return registrationValidOn(p, today);
}
