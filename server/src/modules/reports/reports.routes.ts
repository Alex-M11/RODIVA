// Звіти (ТЗ §5.15, §7.7): «план vs факт», журнал операцій, залишки складу — на екрані, CSV і XLSX для
// Excel, друк/PDF у браузері; без персональних даних.
import { getPool, query, type Queryable } from '../../db/pool.js';
import { Router, badRequest, me, notFound, rawReply, type Ctx } from '../../http/core.js';
import { fieldAccessSql } from '../access.js';
import { audit } from '../audit/audit.js';
import { convert, round, unitLabel, type Quantity } from '../../../../shared/src/units.js';
import { OPERATION_TYPE_TEXT } from '../../../../shared/src/domain.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { buildXlsx, type CellType } from './xlsx.js';

export interface PlanFactRow {
  field_id: string;
  cycle_id: string;
  crop_id: string;
  field_name: string;
  area_ha: number;
  season_year: number;
  crop_name: string;
  variety_name: string | null;
  status: string;
  plan_date: string | null;
  fact_date: string | null;
  days_shift: number | null;
  plan_rate: string | null;
  fact_rate: string | null;
  rate_diff_pct: number | null;
  plan_depth_cm: number | null;
  fact_depth_cm: number | null;
  target_density: number | null;
  plants_m2: number | null;
  field_germination_pct: number | null;
  harvest_window: string | null;
  yield_t_ha: number | null;
  harvest_moisture_pct: number | null;
}

function q2s(qv: Quantity | undefined | null): string | null {
  return qv ? `${round(qv.value, 2)} ${unitLabel(qv.unit)}` : null;
}

export async function planVsFact(userId: string, role: string, filters: { seasonYear?: number; fieldId?: string }, db?: Queryable): Promise<PlanFactRow[]> {
  const rows = await query(
    `SELECT f.id AS field_id, f.name AS field_name, f.area_ha, s.year AS season_year, cr.name AS crop_name, vr.name AS variety_name, cc.status,
            cc.harvest_from, cc.harvest_to, cc.id AS cycle_id, cc.crop_id,
            (SELECT row_to_json(p) FROM (SELECT planned_date, params FROM operations WHERE crop_cycle_id = cc.id AND kind = 'plan' AND type = 'sowing' AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1) p) AS plan,
            (SELECT row_to_json(x) FROM (SELECT performed_from, params FROM operations o WHERE crop_cycle_id = cc.id AND kind = 'fact' AND type = 'sowing' AND status <> 'rejected'
                AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id) ORDER BY performed_from DESC LIMIT 1) x) AS fact,
            (SELECT row_to_json(e) FROM (SELECT params FROM operations o WHERE crop_cycle_id = cc.id AND kind = 'fact' AND type = 'emergence_check' AND status <> 'rejected'
                AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id) ORDER BY performed_from DESC LIMIT 1) e) AS emergence,
            (SELECT row_to_json(h) FROM (SELECT yield_t_ha, moisture_pct FROM harvests WHERE crop_cycle_id = cc.id ORDER BY harvested_on DESC LIMIT 1) h) AS harvest,
            cc.sowing_date
       FROM crop_cycles cc JOIN fields f ON f.id = cc.field_id JOIN seasons s ON s.id = cc.season_id JOIN crops cr ON cr.id = cc.crop_id
       LEFT JOIN varieties vr ON vr.id = cc.variety_id
      WHERE ${fieldAccessSql('f', '$1', '$2')} AND ($3::int IS NULL OR s.year = $3) AND ($4::uuid IS NULL OR f.id = $4)
      ORDER BY s.year DESC, f.name`,
    [userId, role, filters.seasonYear ?? null, filters.fieldId ?? null],
    db
  );
  return rows.map((r) => {
    const planRate = r.plan?.params?.seeding_rate as Quantity | undefined;
    const factRate = r.fact?.params?.seeding_rate as Quantity | undefined;
    let diff: number | null = null;
    if (planRate && factRate) {
      try {
        const f = convert(factRate, planRate.unit).value;
        diff = round(((f - planRate.value) / planRate.value) * 100, 1);
      } catch {
        diff = null;
      }
    }
    const planDepth = r.plan?.params?.depth as Quantity | undefined;
    const factDate = r.sowing_date ?? null;
    const planDate = r.plan?.planned_date ?? null;
    return {
      field_id: r.field_id,
      cycle_id: r.cycle_id,
      crop_id: r.crop_id,
      field_name: r.field_name,
      area_ha: Number(r.area_ha),
      season_year: r.season_year,
      crop_name: r.crop_name,
      variety_name: r.variety_name,
      status: r.status,
      plan_date: planDate,
      fact_date: factDate,
      days_shift: planDate && factDate ? Math.round((Date.parse(factDate) - Date.parse(planDate)) / 86400000) : null,
      plan_rate: q2s(planRate),
      fact_rate: q2s(factRate),
      rate_diff_pct: diff,
      plan_depth_cm: planDepth ? round(convert(planDepth, 'cm').value, 1) : null,
      fact_depth_cm: r.fact?.params?.depth_avg_cm ?? null,
      target_density: r.plan?.params?.target_density?.value ?? null,
      plants_m2: r.emergence?.params?.plants_m2 ?? null,
      field_germination_pct: r.emergence?.params?.field_germination_pct ?? null,
      harvest_window: r.harvest_from ? `${r.harvest_from} — ${r.harvest_to}` : null,
      yield_t_ha: r.harvest?.yield_t_ha ?? null,
      harvest_moisture_pct: r.harvest?.moisture_pct ?? null
    };
  });
}

const CSV_COLUMNS: Array<[keyof PlanFactRow, string]> = [
  ['field_name', 'Поле'],
  ['area_ha', 'Площа, га'],
  ['season_year', 'Сезон'],
  ['crop_name', 'Культура'],
  ['variety_name', 'Сорт/гібрид'],
  ['status', 'Статус'],
  ['plan_date', 'Дата посіву (план)'],
  ['fact_date', 'Дата посіву (факт)'],
  ['days_shift', 'Зсув, днів'],
  ['plan_rate', 'Норма (план)'],
  ['fact_rate', 'Норма (факт)'],
  ['rate_diff_pct', 'Відхилення норми, %'],
  ['plan_depth_cm', 'Глибина план, см'],
  ['fact_depth_cm', 'Глибина факт (середня), см'],
  ['target_density', 'Цільова густота, рослин/м²'],
  ['plants_m2', 'Сходи, рослин/м²'],
  ['field_germination_pct', 'Польова схожість, %'],
  ['harvest_window', 'Вікно збору (прогноз)'],
  ['yield_t_ha', 'Урожайність, т/га'],
  ['harvest_moisture_pct', 'Вологість при зборі, %']
];

/** Захист від CSV/формульних ін'єкцій: текст, що починається з =,+,-,@, екранується (крім чисел). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'number' ? String(value).replace('.', ',') : String(value);
  const isNumeric = /^[+-]?\d+([.,]\d+)?( ?%)?$/.test(s.trim());
  if (!isNumeric && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[;"\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCsv(rows: PlanFactRow[]): string {
  const lines = [CSV_COLUMNS.map(([, h]) => csvCell(h)).join(';')];
  for (const r of rows) lines.push(CSV_COLUMNS.map(([k]) => csvCell(r[k])).join(';'));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// ── Реєстр звітів: екран (JSON), CSV і XLSX для Excel, друк/PDF у браузері ───────────────────
interface ReportColumn {
  key: string;
  title: string;
  type?: CellType;
}

interface ReportDef {
  id: string;
  title: string;
  description: string;
  columns: ReportColumn[];
  rows(user: { id: string; role: string }, f: { seasonYear?: number; fieldId?: string }): Promise<Record<string, unknown>[]>;
}

const NUM = new Set(['area_ha', 'season_year', 'days_shift', 'rate_diff_pct', 'plan_depth_cm', 'fact_depth_cm', 'target_density', 'plants_m2', 'field_germination_pct', 'yield_t_ha', 'harvest_moisture_pct']);
const DATE = new Set(['plan_date', 'fact_date']);

const farmAccess = (alias: string) => `($2::text = 'admin' OR ${alias} IN (SELECT farm_id FROM farm_members WHERE user_id = $1::uuid)
  OR ${alias} IN (SELECT g.farm_id FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.user_id = $1::uuid))`;

const REPORTS: ReportDef[] = [
  {
    id: 'plan-vs-fact',
    title: 'План vs факт',
    description: 'Порівняння запланованого й фактичного посіву: дата, норма, глибина, сходи, урожай.',
    columns: CSV_COLUMNS.map(([key, title]) => ({ key, title, type: NUM.has(key) ? 'number' : DATE.has(key) ? 'date' : 'text' })),
    rows: (u, f) => planVsFact(u.id, u.role, f) as unknown as Promise<Record<string, unknown>[]>
  },
  {
    id: 'operations',
    title: 'Журнал операцій',
    description: 'Фактично виконані операції: дата, поле, культура, вид робіт, площа, матеріали зі складу, техніка, перевірка агрономом.',
    columns: [
      { key: 'date', title: 'Дата', type: 'date' },
      { key: 'field_name', title: 'Поле' },
      { key: 'season_year', title: 'Сезон', type: 'number' },
      { key: 'crop_name', title: 'Культура' },
      { key: 'type_title', title: 'Операція' },
      { key: 'area_ha', title: 'Площа, га', type: 'number' },
      { key: 'materials', title: 'Матеріали' },
      { key: 'machinery', title: 'Техніка' },
      { key: 'verified', title: 'Перевірено агрономом' },
      { key: 'correction', title: 'Виправлення' }
    ],
    rows: async (u, f) => {
      const rows = await query(
        `SELECT o.performed_from, fm.timezone, fl.name AS field_name, s.year AS season_year, cr.name AS crop_name, o.type,
                o.area_ha, o.status, (o.supersedes_id IS NOT NULL) AS is_correction, mc.model AS machine_model, mc.asset_code AS machine_code,
                (SELECT string_agg(pr.name || ' — ' || round(iu.quantity_value, 2) || ' ' || iu.quantity_unit, '; ' ORDER BY pr.name)
                   FROM input_usages iu JOIN products pr ON pr.id = iu.product_id WHERE iu.operation_id = o.id AND iu.reversed_at IS NULL) AS materials
           FROM operations o JOIN crop_cycles cc ON cc.id = o.crop_cycle_id JOIN fields fl ON fl.id = cc.field_id JOIN farms fm ON fm.id = fl.farm_id
           JOIN seasons s ON s.id = cc.season_id JOIN crops cr ON cr.id = cc.crop_id LEFT JOIN machinery mc ON mc.id = o.machinery_id
          WHERE o.kind = 'fact' AND o.status <> 'rejected' AND NOT EXISTS (SELECT 1 FROM operations c WHERE c.supersedes_id = o.id)
            AND ${fieldAccessSql('fl', '$1', '$2')} AND ($3::int IS NULL OR s.year = $3) AND ($4::uuid IS NULL OR fl.id = $4)
          ORDER BY o.performed_from DESC, fl.name LIMIT 5000`,
        [u.id, u.role, f.seasonYear ?? null, f.fieldId ?? null]
      );
      return rows.map((r) => ({
        date: dateInTz(new Date(r.performed_from), r.timezone),
        field_name: r.field_name,
        season_year: r.season_year,
        crop_name: r.crop_name,
        type_title: OPERATION_TYPE_TEXT[r.type as keyof typeof OPERATION_TYPE_TEXT] ?? r.type,
        area_ha: r.area_ha === null ? null : Number(r.area_ha),
        materials: r.materials,
        machinery: r.machine_model ? `${r.machine_model}${r.machine_code ? ` (${r.machine_code})` : ''}` : null,
        verified: r.status === 'confirmed' ? 'так' : 'ні',
        correction: r.is_correction ? 'так' : ''
      }));
    }
  },
  {
    id: 'stock',
    title: 'Залишки складу',
    description: 'Партії з ненульовим залишком: категорія, продукт, партія, залишок, строк придатності, місце зберігання.',
    columns: [
      { key: 'farm', title: 'Господарство' },
      { key: 'category', title: 'Категорія' },
      { key: 'product', title: 'Продукт' },
      { key: 'lot_code', title: 'Партія' },
      { key: 'balance', title: 'Залишок', type: 'number' },
      { key: 'unit', title: 'Одиниця' },
      { key: 'received_at', title: 'Надійшла', type: 'date' },
      { key: 'expires_at', title: 'Придатна до', type: 'date' },
      { key: 'storage', title: 'Місце зберігання' }
    ],
    rows: async (u) => {
      const rows = await query(
        `SELECT fm.name AS farm, l.category, p.name AS product, l.lot_code, l.quantity_unit AS unit, l.received_at, l.expires_at, l.storage_location AS storage,
                (SELECT COALESCE(sum(m.delta_value), 0) FROM stock_movements m WHERE m.lot_id = l.id) AS balance
           FROM input_lots l JOIN products p ON p.id = l.product_id JOIN farms fm ON fm.id = l.farm_id
          WHERE ${farmAccess('l.farm_id')}
          ORDER BY fm.name, l.category, p.name, l.received_at`,
        [u.id, u.role]
      );
      const CAT: Record<string, string> = { seed: 'Насіння', fertilizer: 'Добрива', pesticide: 'ЗЗР', fuel: 'Паливо', other: 'Інше' };
      return rows
        .map((r) => ({ ...r, balance: Math.round(Number(r.balance) * 1000) / 1000, category: CAT[r.category] ?? r.category, unit: unitLabel(r.unit) }))
        .filter((r) => r.balance > 0.0005);
    }
  }
];

function parseFilters(ctx: Ctx) {
  const season = ctx.query.get('season');
  const fieldId = ctx.query.get('field_id');
  return {
    season,
    filters: {
      seasonYear: season && /^\d{4}$/.test(season) ? Number(season) : undefined,
      fieldId: fieldId && /^[0-9a-f-]{36}$/i.test(fieldId) ? fieldId : undefined
    }
  };
}

async function runReport(ctx: Ctx, def: ReportDef) {
  const user = me(ctx);
  const { season, filters } = parseFilters(ctx);
  const rows = await def.rows(user, filters);
  const format = ctx.query.get('format') ?? 'json';
  const stamp = new Date().toISOString().slice(0, 10);
  const fileBase = `rodiva-${def.id}${season ? '-' + season : ''}-${stamp}`;
  if (format === 'csv') {
    await audit(getPool(), ctx, { action: 'report.export_csv', objectType: 'report', objectId: def.id, after: { rows: rows.length, season } });
    const lines = [def.columns.map((c) => csvCell(c.title)).join(';'), ...rows.map((r) => def.columns.map((c) => csvCell(r[c.key])).join(';'))];
    return rawReply(200, '\uFEFF' + lines.join('\r\n') + '\r\n', { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fileBase}.csv"` });
  }
  if (format === 'xlsx') {
    await audit(getPool(), ctx, { action: 'report.export_xlsx', objectType: 'report', objectId: def.id, after: { rows: rows.length, season } });
    const preamble = [`RODIVA — ${def.title}`, `Сформовано ${new Date().toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' })}${season ? ` · сезон ${Number(season) - 1}/${season}` : ''}`, 'Без персональних даних (ТЗ §5.15).'];
    const xlsx = buildXlsx([{ name: def.title, preamble, columns: def.columns.map((c) => ({ title: c.title, type: c.type })), rows: rows.map((r) => def.columns.map((c) => r[c.key] ?? null)) }], { title: `RODIVA — ${def.title}` });
    return rawReply(200, xlsx, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${fileBase}.xlsx"` });
  }
  if (format !== 'json') throw badRequest('Формат: json, csv або xlsx');
  return { id: def.id, title: def.title, description: def.description, items: rows, columns: def.columns.map(({ key, title, type }) => ({ key, title, type: type ?? 'text' })) };
}

export function registerReportRoutes(r: Router): void {
  r.get('/api/v1/reports', (ctx) => {
    me(ctx);
    return { items: REPORTS.map(({ id, title, description }) => ({ id, title, description })) };
  }, { auth: true });
  r.get('/api/v1/reports/:id', (ctx) => {
    const def = REPORTS.find((x) => x.id === ctx.params.id);
    if (!def) throw notFound('Невідомий звіт');
    return runReport(ctx, def);
  }, { auth: true });
}
