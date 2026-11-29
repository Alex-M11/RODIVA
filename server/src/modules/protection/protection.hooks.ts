// Обробка ЗЗР у факті операції (ТЗ §9.1–9.2): препарат — лише з довідника реєстру (або з офіційним
// документом і позначкою «не перевірено за реєстром»); звірка з регламентом не блокує запис факту,
// але порушення позначається і йде на перевірку агроному.
import { one, query } from '../../db/pool.js';
import { unprocessable, isUuid } from '../../http/core.js';
import { checkTreatment, COMPLIANCE_TEXT, type Compliance, type RegistryUseLite } from '../../../../shared/src/protection.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import type { Quantity } from '../../../../shared/src/units.js';
import { factHooks, type FactHookCtx } from '../records/hooks.js';
import { notifyUsers } from '../notifications/notify.js';
import { currentEdition } from './registry.service.js';

const pending = new WeakMap<object, { compliance: Compliance | { status: 'unverified'; checks: unknown[] }; product: string }>();

async function before(h: FactHookCtx) {
  if (h.input.type !== 'protection') return;
  const ext = h.input.ext ?? {};
  const params = h.params as Record<string, any>;
  const regId = ext.registry_product_id;
  if (!regId) {
    const compliance = { status: 'unverified' as const, checks: [{ id: 'registration', status: 'warning', text: 'Препарат не вибрано з довідника реєстру — запис звіряється з офіційним документом вручну' }] };
    pending.set(h.input, { compliance, product: String(params.product_name ?? '') });
    return { params: { compliance }, warnings: ['Препарат не з довідника реєстру: запис позначено «не перевірено» й передано агроному на перевірку.'] };
  }
  if (!isUuid(regId) || !isUuid(ext.registry_use_id)) throw unprocessable('Оберіть препарат і регламент (культура, об’єкт) з довідника реєстру', [{ path: 'ext.registry_use_id', message: 'Оберіть регламент' }]);
  const product = await one(
    `SELECT p.*, e.title AS edition_title, e.published_at AS edition_published_at, e.checked_at AS edition_checked_at, e.status AS edition_status, e.source_url AS edition_source_url, e.is_demo
       FROM registry_products p JOIN registry_editions e ON e.id = p.edition_id WHERE p.id = $1`,
    [regId],
    h.db
  );
  if (!product || !['published', 'retired'].includes(product.edition_status)) throw unprocessable('Препарат не знайдено в опублікованому довіднику реєстру', [{ path: 'ext.registry_product_id', message: 'Оберіть з довідника' }]);
  const use = await one<RegistryUseLite & { product_id: string }>(
    `SELECT id, product_id, crop_id, crop_text, target, rate_min::float8 AS rate_min, rate_max::float8 AS rate_max, rate_unit, max_applications, phi_days, timing FROM registry_uses WHERE id = $1`,
    [ext.registry_use_id],
    h.db
  );
  if (!use || use.product_id !== product.id) throw unprocessable('Регламент не належить вибраному препарату', [{ path: 'ext.registry_use_id', message: 'Оберіть регламент препарату' }]);
  const cur = await currentEdition(h.db);
  const date = dateInTz(new Date(String(h.input.performed_from)), h.field.farm_timezone);
  // попередні обробки цим препаратом у сезоні (останні версії фактів; виправлений факт не рахується)
  const prev = await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM operations o
      WHERE o.crop_cycle_id = $1 AND o.kind = 'fact' AND o.type = 'protection' AND o.status <> 'rejected'
        AND o.params->'registry_snapshot'->>'registration_number' = $2
        AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id)
        AND ($3::uuid IS NULL OR o.id <> $3)`,
    [h.cycle.id, product.registration_number, h.supersedes?.id ?? null],
    h.db
  );
  const weather = (h.input as any).weather ?? {};
  const compliance = checkTreatment({
    product: { status: product.status, valid_until: product.valid_until, edition_id: product.edition_id, name: product.name },
    use, currentEditionId: cur?.id ?? null, cropId: h.cycle.crop_id, date, rate: (params.product_rate as Quantity | null) ?? null,
    previousApplications: prev?.n ?? 0, expectedHarvestFrom: h.cycle.harvest_from ?? null, windMs: weather.wind_ms ?? null, tempC: weather.temp_c ?? null
  });
  const snapshot = {
    product_id: product.id, use_id: use.id, registration_number: product.registration_number, name: product.name, product_class: product.product_class,
    active_substances: product.active_substances, valid_until: product.valid_until, label_url: product.label_url,
    edition_id: product.edition_id, edition_title: product.edition_title, edition_published_at: product.edition_published_at, edition_checked_at: product.edition_checked_at,
    is_demo: product.is_demo, check_status: cur?.id === product.edition_id ? 'verified' : 'outdated_edition', checked_on: date,
    warning: compliance.status === 'ok' ? null : COMPLIANCE_TEXT[compliance.status],
    use: { crop_text: use.crop_text, target: use.target, rate_min: use.rate_min, rate_max: use.rate_max, rate_unit: use.rate_unit, max_applications: use.max_applications, phi_days: use.phi_days, timing: use.timing }
  };
  // стоковий препарат має відповідати вибраному запису реєстру
  const warnings = compliance.checks.filter((c) => c.status !== 'ok').map((c) => c.text);
  if (Array.isArray(ext.materials)) {
    for (const m of ext.materials as Array<{ product_id?: string }>) {
      if (!m.product_id || !isUuid(m.product_id)) continue;
      const sp = await one<{ name: string; category: string; registry_number: string | null }>('SELECT name, category, registry_number FROM products WHERE id = $1', [m.product_id], h.db);
      if (sp?.category === 'pesticide' && sp.registry_number && sp.registry_number !== product.registration_number) {
        warnings.push(`Зі складу списано «${sp.name}» (реєстр № ${sp.registry_number}), а в журналі — № ${product.registration_number}. Перевірте препарат.`);
      }
    }
  }
  pending.set(h.input, { compliance, product: product.name });
  const out: Record<string, unknown> = {
    params: { product_name: product.name, registry_snapshot: snapshot, compliance },
    warnings
  };
  if (!h.input.official_doc_ref) out.official_doc_ref = `${product.label_url ?? product.edition_source_url ?? 'Державний реєстр пестицидів і агрохімікатів'} — ${product.edition_title}, № ${product.registration_number}`;
  return out;
}

async function after(h: FactHookCtx) {
  const st = pending.get(h.input);
  if (!st || !h.fact) return;
  pending.delete(h.input);
  if (st.compliance.status !== 'violation' && st.compliance.status !== 'unverified') return { compliance: st.compliance };
  // на перевірку агроному/викладачу господарства (крім автора)
  const reviewers = await query<{ id: string }>(
    `SELECT u.id FROM users u JOIN farm_members m ON m.user_id = u.id WHERE m.farm_id = $1 AND u.role IN ('agronomist', 'teacher') AND u.status = 'active' AND u.id <> $2`,
    [h.field.farm_id, h.user.id],
    h.db
  );
  await notifyUsers(h.db, reviewers.map((r) => r.id), {
    category: 'ai_agronomist',
    type: 'protection_review',
    title: st.compliance.status === 'violation' ? `Обробка з порушенням регламенту: ${h.field.name}` : `Обробка без звірки з реєстром: ${h.field.name}`,
    body: `${st.product}. ${(st.compliance.checks as Array<{ status: string; text: string }>).filter((c) => c.status !== 'ok').map((c) => c.text).join(' ')}`.slice(0, 1000),
    fieldId: h.field.id,
    link: `/fields/${h.field.id}?tab=protection`,
    dedupeKey: `protection_review:${h.fact.id}`
  });
  return { compliance: st.compliance };
}

let registered = false;
export function registerProtectionHooks(): void {
  if (registered) return;
  registered = true;
  factHooks.before.push(before);
  factHooks.after.push(after);
}
