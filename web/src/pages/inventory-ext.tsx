// Розширення інших сторінок модулями складу й техніки: вкладка «Простежуваність» поля (ТЗ §10.3),
// матеріали зі складу й мотогодини у формі факту операції (працює офлайн за кешем залишків).
import { useEffect, useMemo, useState } from 'preact/hooks';
import { useApi } from '../lib/api.js';
import { fmtDate, fmtDateTime, fmtNum } from '../lib/format.js';
import { Alert, Badge, Button, Card, Empty, ErrorBox, QuantityInput, Select, Spinner, StaleNote, TextInput, type QtyValue } from '../components/ui.js';
import { allocateFifo, categoryTitleInv, type FifoLot } from '../../../shared/src/inventory.js';
import { OPERATION_TYPE_TEXT, type OperationType } from '../../../shared/src/domain.js';
import { unitLabel, type Unit } from '../../../shared/src/units.js';
import { dateInTz } from '../../../shared/src/dates.js';
import type { FieldTabProps } from './field-detail.js';
import type { FactSectionProps } from './fact-form.js';

const qty = (v: number, unit: string) => `${fmtNum(v, 3)} ${unitLabel(unit as Unit)}`;
const opText = (t: string) => OPERATION_TYPE_TEXT[t as keyof typeof OPERATION_TYPE_TEXT] ?? t;

// ── Вкладка поля «Простежуваність» ───────────────────────────────────────────
export function FieldTraceTab({ field }: FieldTabProps) {
  const { data, loading, error, reload, stale, at } = useApi<{ cycles: any[] }>(`/api/v1/fields/${field.id}/trace`);
  if (loading) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  if (!data.cycles.length) return <Empty icon="box">На полі ще не було культур.</Empty>;
  return (
    <div>
      <StaleNote stale={stale} at={at} />
      <p class="muted">Кожна витрата насіння й матеріалів прив’язана до операції, операція — до поля, сезону й техніки. Показано останні версії записів (виправлення враховано).</p>
      {data.cycles.map((c) => {
        const materials = c.operations.flatMap((o: any) => o.materials.filter((m: any) => m.category !== 'seed').map((m: any) => ({ ...m, op: o })));
        const unallocated = c.operations.flatMap((o: any) => o.unallocated.map((u: any) => ({ ...u, op: o })));
        return (
          <Card title={`${c.crop_name}${c.variety_name ? ` «${c.variety_name}»` : ''} · ${c.season_title ?? `сезон ${c.season_year}`}`} id={`trace-${c.id}`}>
            <h3>Яке насіння використано?</h3>
            {!c.seed_lots.length ? <p class="muted">Партію насіння у факті посіву не вказано.</p> : (
              <ul>
                {c.seed_lots.map((s: any) => (
                  <li>
                    <a class="mono" href={`/inventory/lots/${s.lot_id}`}>{s.lot_code}</a> — {s.product_name}, {qty(s.quantity_value, s.quantity_unit)}
                    <div class="small muted">
                      {s.certificate_number ? `Сертифікат ${s.certificate_number}` : 'Без сертифіката'}
                      {s.certificate_source !== 'none' && s.certificate_checked_at ? ` · ${s.certificate_source === 'registry' ? 'реєстр' : 'документ'}, перевірено ${fmtDate(s.certificate_checked_at)}` : ''}
                      {s.declared_germination_pct !== null ? ` · схожість ${fmtNum(s.declared_germination_pct)} %` : ''}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <h3>Що внесено й витрачено?</h3>
            {!materials.length && !unallocated.length ? <p class="muted">Матеріалів зі складу не списано.</p> : (
              <ul>
                {materials.map((m: any) => (
                  <li>
                    {fmtDate(m.op.performed_from)} · {opText(m.op.type)}: {m.product_name} ({categoryTitleInv(m.category)}), партія <a class="mono" href={`/inventory/lots/${m.lot_id}`}>{m.lot_code}</a> — {qty(m.quantity_value, m.quantity_unit)}
                    {m.allocation === 'fifo' && <> <Badge tone="info">FIFO</Badge></>}
                  </li>
                ))}
                {unallocated.map((u: any) => <li class="warn-text">{fmtDate(u.op.performed_from)} · {u.product_name}: {qty(u.quantity_value, u.unit)} не розподілено по партіях (розбіжність складу)</li>)}
              </ul>
            )}
            <h3>Якою технікою?</h3>
            {!c.machinery.length ? <p class="muted">Техніку в операціях не вказано.</p> : (
              <ul>{c.machinery.map((m: any) => <li><a href={`/machinery/${m.id}`}>{m.model}</a> <span class="mono">({m.asset_code})</span> — операцій: {m.operations}</li>)}</ul>
            )}
            <h3>Який результат?</h3>
            {!c.harvests.length ? <p class="muted">{c.status === 'harvested' ? 'Урожай зібрано, але дані не внесено.' : 'Урожай ще не зібрано.'}</p> : (
              <ul>{c.harvests.map((h: any) => <li>{fmtDate(h.harvested_on)}: {qty(h.quantity_value, h.quantity_unit)} — <strong>{fmtNum(h.yield_t_ha)} т/га</strong>{h.moisture_pct !== null ? `, вологість ${fmtNum(h.moisture_pct)} %` : ''}{h.storage ? ` · ${h.storage}` : ''}</li>)}</ul>
            )}
            <details>
              <summary>Усі операції сезону ({c.operations.length})</summary>
              <ul class="small">{c.operations.map((o: any) => <li>{fmtDateTime(o.performed_from)} · {opText(o.type)}{o.operator_name ? ` · ${o.operator_name}` : ''}{o.machinery_snapshot?.model ? ` · ${o.machinery_snapshot.model}` : ''}{o.machine_hours?.worked ? ` · ${fmtNum(o.machine_hours.worked, 1)} мотогод` : ''}{o.problems_count ? ` · проблем: ${o.problems_count}` : ''}</li>)}</ul>
            </details>
          </Card>
        );
      })}
    </div>
  );
}

// ── Матеріали зі складу у факті операції ──────────────────────────────────────
const MATERIAL_TYPES: Partial<Record<OperationType, string[]>> = {
  fertilizing: ['fertilizer', 'other'],
  protection: ['pesticide', 'other'],
  irrigation: ['other'],
  other: ['fertilizer', 'pesticide', 'seed', 'fuel', 'other']
};

interface Row {
  product_id: string;
  lot_id: string;
  q: QtyValue;
}

export function MaterialsExtra({ type, field, ext, setExt, performedFrom, params, setParams }: FactSectionProps & { type: OperationType }) {
  const cats = MATERIAL_TYPES[type];
  const products = useApi<{ items: any[]; today: string }>(cats ? `/api/v1/farms/${field.farm_id}/products` : null);
  const lots = useApi<{ items: any[] }>(cats ? `/api/v1/farms/${field.farm_id}/lots` : null);
  const [rows, setRows] = useState<Row[]>(() => (ext.materials ?? []).map((m: any) => ({ product_id: m.product_id, lot_id: m.lot_id ?? '', q: { value: String(m.quantity.value), unit: m.quantity.unit } })));
  useEffect(() => {
    const clean = rows
      .filter((r) => r.product_id && Number(String(r.q.value).replace(',', '.')) > 0)
      .map((r) => ({ product_id: r.product_id, lot_id: r.lot_id || null, quantity: { value: Number(String(r.q.value).replace(',', '.')), unit: r.q.unit } }));
    const { materials: _m, ...rest } = ext;
    setExt(clean.length ? { ...rest, materials: clean } : rest);
  }, [rows]);
  if (!cats) return null;
  const today = dateInTz(performedFrom ? new Date(performedFrom) : new Date(), field.timezone ?? 'Europe/Kyiv');
  const options = (products.data?.items ?? []).filter((p) => cats.includes(p.category) && !p.archived_at);
  const set = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <Card title="Матеріали зі складу" id="materials">
      <p class="small muted">Витрата спишеться з партій за FIFO (або з вибраної партії) і буде видно, на якому полі й в якій операції її використано.{products.stale ? ' Залишки — зі збереженої копії; остаточний розподіл зробить сервер під час синхронізації.' : ''}</p>
      {products.loading ? <Spinner /> : !options.length ? <p class="muted">На складі немає відповідних матеріалів ({cats.map(categoryTitleInv).join(', ').toLowerCase()}).</p> : null}
      {rows.map((r, i) => {
        const p = options.find((x) => x.id === r.product_id);
        const units: Unit[] = p ? (p.unit === 'kg' ? ['kg', 't'] : [p.unit]) : ['kg'];
        const qv = units.includes(r.q.unit as Unit) ? r.q : { ...r.q, unit: units[0] };
        const own: FifoLot[] = (lots.data?.items ?? []).filter((l) => l.product_id === r.product_id).map((l) => ({ id: l.id, lot_code: l.lot_code, balance: l.balance_value, unit: l.quantity_unit, received_at: l.received_at, created_at: l.created_at, expires_at: l.expires_at }));
        const need = Number(String(qv.value).replace(',', '.'));
        const preview = p && need > 0 ? (r.lot_id ? allocateFifo(own.filter((l) => l.id === r.lot_id), { value: need, unit: qv.unit as Unit }, today, { allowExpired: true }) : allocateFifo(own, { value: need, unit: qv.unit as Unit }, today)) : null;
        return (
          <div style="border-top:1px solid var(--border);padding-top:10px;margin-top:10px">
            <div class="inline-fields">
              <Select label={`Матеріал ${i + 1}`} value={r.product_id} onChange={(v) => {
                set(i, { product_id: v, lot_id: '' });
                // назва продукту у факті — з номенклатури, якщо ще не введена
                const chosen = options.find((o) => o.id === v);
                if (chosen && type === 'fertilizing' && !String(params.product_name ?? '').trim()) setParams({ ...params, product_name: chosen.name });
              }} placeholder="Оберіть" options={options.map((o) => ({ value: o.id, label: `${o.name} · ${qty(o.balance, o.unit)}` }))} />
              <QuantityInput label="Кількість" value={qv} onChange={(v) => set(i, { q: v })} units={units} />
              <Select label="Партія" value={r.lot_id} onChange={(v) => set(i, { lot_id: v })} placeholder="Автоматично за FIFO" options={own.filter((l) => l.balance > 0.0005).map((l) => ({ value: l.id, label: `${l.lot_code} · ${qty(l.balance, l.unit)}${l.expires_at && l.expires_at < today ? ' · прострочено' : ''}` }))} />
            </div>
            {preview && (
              <p class="small" role="status" aria-live="polite">
                Спишеться: {preview.allocations.length ? preview.allocations.map((a) => `${a.lot_code} — ${qty(a.quantity.value, a.quantity.unit)}`).join('; ') : 'нічого'}
                {preview.shortfall && <span class="warn-text"> · не вистачає {qty(preview.shortfall.value, preview.shortfall.unit)} — запис збережеться, розбіжність отримає комірник</span>}
                {preview.skipped.some((s) => s.reason === 'expired') && <span class="muted"> · прострочені партії пропущено</span>}
              </p>
            )}
            <Button small variant="ghost" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Прибрати матеріал</Button>
          </div>
        );
      })}
      {options.length > 0 && <Button small icon="plus" onClick={() => setRows([...rows, { product_id: '', lot_id: '', q: { value: '', unit: 'kg' } }])}>Додати матеріал</Button>}
    </Card>
  );
}

// ── Мотогодини техніки у факті ────────────────────────────────────────────────
export function MachineHoursExtra({ field, ext, setExt, machineryId, errors }: FactSectionProps & { type: OperationType }) {
  const machines = useApi<{ items: any[] }>(machineryId ? `/api/v1/farms/${field.farm_id}/machinery` : null);
  const [start, setStart] = useState<string>(ext.machine_hours?.start != null ? String(ext.machine_hours.start) : '');
  const [end, setEnd] = useState<string>(ext.machine_hours?.end != null ? String(ext.machine_hours.end) : '');
  const m = useMemo(() => machines.data?.items.find((x) => x.id === machineryId), [machines.data, machineryId]);
  useEffect(() => {
    const n = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));
    const { machine_hours: _h, ...rest } = ext;
    setExt(machineryId && n(end) !== null ? { ...rest, machine_hours: { start: n(start), end: n(end) } } : rest);
  }, [start, end, machineryId]);
  if (!machineryId) return null;
  return (
    <Card title="Мотогодини" id="machine-hours">
      {m && m.status === 'broken' && <Alert tone="warn">Машина позначена несправною. Якщо несправність усунено — зафіксуйте ремонт у картці техніки.</Alert>}
      <div class="inline-fields">
        <TextInput label="На початку роботи" value={start} onInput={setStart} inputMode="decimal" hint={m ? `Останній показник: ${fmtNum(m.hours, 1)}` : undefined} />
        <TextInput label="Наприкінці" value={end} onInput={setEnd} inputMode="decimal" error={errors['ext.machine_hours']} hint="Необов’язково; оновить лічильник машини й облік ТО" />
      </div>
    </Card>
  );
}

export function machineHoursValidator(_type: OperationType, _params: Record<string, any>, ext: Record<string, any>): Record<string, string> {
  const h = ext.machine_hours;
  if (h && h.start !== null && h.end !== null && h.end < h.start) return { 'ext.machine_hours': 'Кінцевий показник менший за початковий' };
  return {};
}
