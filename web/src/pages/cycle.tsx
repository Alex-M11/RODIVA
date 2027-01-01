// Культура на сезон, план посіву і перевірка готовності (ТЗ §5.4, §7.1–7.5, Додаток А).
import { useEffect, useMemo, useState, useRef } from 'preact/hooks';
import { errorMessage, fieldErrors, patch, post, useApi } from '../lib/api.js';
import { navigate } from '../lib/router.js';
import { currentProfile } from '../lib/session.js';
import { enqueue } from '../lib/sync.js';
import { fmtDate, fmtQty } from '../lib/format.js';
import { Alert, askConfirm, Badge, Button, Card, Checkbox, Empty, ErrorBox, KV, LinkButton, PageHead, qtyOrNull, QuantityInput, revealFirstError, Select, Sheet, SourceButton, Spinner, TextArea, TextInput, toast, type QtyValue } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { CYCLE_STATUS_TEXT, PLAN_STATUS_TEXT } from '../../../shared/src/domain.js';
import { STATUS_TEXT, type ReadinessReport } from '../../../shared/src/readiness.js';
import { PARAM_UNITS } from '../../../shared/src/units.js';
import { runCalculator } from '../../../shared/src/calculators.js';
import { uuid } from '../../../shared/src/ids.js';
import { setNavigationGuard } from '../lib/router.js';

const STATUS_TONE: Record<string, 'ok' | 'warn' | 'danger' | 'info' | 'default'> = {
  ok: 'ok', complete: 'ok', safe: 'ok', ready: 'ok',
  warning: 'warn', unknown: 'warn', missing: 'warn', incomplete: 'warn', review: 'warn', warnings: 'warn',
  blocked: 'danger', informational: 'info'
};

export function ReadinessView({ report }: { report: ReadinessReport }) {
  const items = Object.values(report.items);
  return (
    <div>
      <Alert tone={report.overall === 'ready' ? 'ok' : report.overall === 'blocked' ? 'danger' : 'warn'} title={`Готовність до посіву: ${STATUS_TEXT[report.overall]}`}>
        <p>{report.overall === 'blocked' ? 'Є блокувальні умови — посів не рекомендовано до їх усунення.' : report.overall === 'warnings' ? 'Посів можливий, але перевірте зауваження.' : 'Усі контрольні пункти виконано.'} Погода — лише довідка, не критерій.</p>
      </Alert>
      <div class="readiness" role="list">
        {items.map((it) => (
          <div class="readiness-item" role="listitem">
            <Badge tone={STATUS_TONE[it.status] ?? 'default'}>{STATUS_TEXT[it.status] ?? it.status}</Badge>
            <div class="grow">
              <strong>{it.title}</strong>
              {it.messages.map((m) => <div class="small">{m}</div>)}
            </div>
          </div>
        ))}
      </div>
      <details style="margin-top:12px">
        <summary><strong>Чек-лист перед посівом (Додаток А)</strong> — {report.checklist.filter((c) => c.done).length} з {report.checklist.length}</summary>
        <ul class="list">
          {report.checklist.map((c) => (
            <li class="row" style="padding:6px 0">
              <Icon name={c.done ? 'check' : 'x'} label={c.done ? 'Виконано' : 'Не виконано'} />
              <span class="grow">{c.n}. {c.title} <span class="small muted">— {c.responsible}{c.auto ? '' : ' (підтверджується вручну)'}</span></span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

export function CycleCard({ field, cycles, current, reload }: { field: any; cycles: any[]; current: any | null; reload: () => void }) {
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const cyc = useApi<{ cycle: any; plans: any[]; facts: any[]; readiness: ReadinessReport | null }>(current ? `/api/v1/cycles/${current.id}` : null);
  const ref = useApi<{ crops: any[]; varieties: any[] }>('/api/v1/reference/crops');
  const crop = ref.data?.crops.find((c) => c.id === current?.crop_id);
  if (!current) {
    return (
      <div>
        <Empty icon="sprout">На полі ще немає культури в поточному сезоні.</Empty>
        {field.permissions.can_record && <div class="row end"><Button variant="primary" icon="plus" onClick={() => setCreating(true)}>Вказати культуру на сезон</Button></div>}
        {creating && <CycleSheet field={field} onClose={() => setCreating(false)} onDone={reload} />}
      </div>
    );
  }
  const plan = cyc.data?.plans.find((p) => p.type === 'sowing' && p.status !== 'cancelled');
  return (
    <div>
      <div class="grid-2">
        <Card title={`Культура · сезон ${current.season_year}`} id="cycle" actions={current.status === 'planned' && field.permissions.can_record && <Button small icon="edit" onClick={() => setEditing(true)}>Змінити</Button>}>
          <KV items={[
            ['Культура', <>{current.crop_name} {crop && <SourceButton title={crop.source_title} url={crop.source_url} checkedAt={crop.source_checked_at} version={crop.version} note={crop.review_note} />}</>],
            ['Сорт / гібрид', current.variety_name ?? 'не вказано'],
            ['Попередник', current.predecessor_status === 'known' ? current.predecessor_name ?? current.predecessor_note : current.predecessor_status === 'unknown' ? 'дані відсутні' : 'не вказано'],
            ['Статус', CYCLE_STATUS_TEXT[current.status]],
            ['Посів (факт)', current.sowing_date ? fmtDate(current.sowing_date) : '—'],
            ['Технологія', current.technology_note ?? '—']
          ]} />
          {crop?.status === 'draft' && <p class="small" style="margin-top:8px"><Badge tone="warn">довідник: чернетка</Badge> Значення культури — навчальні, потребують погодження агрономом.</p>}
        </Card>
        <Card title="План посіву" id="plan" actions={field.permissions.can_record && current.status === 'planned' && (plan
          ? <LinkButton small href={`/plans/${plan.id}/edit`} icon="edit">Редагувати</LinkButton>
          : <LinkButton small href={`/cycles/${current.id}/plan`} icon="plus" variant="primary">Створити план</LinkButton>)}>
          {cyc.loading ? <Spinner /> : !plan ? <p class="muted">Плану ще немає. План — це припущення й цільові параметри; факт фіксується окремо після посіву.</p> : (
            <KV items={[
              ['Дата (план)', fmtDate(plan.planned_date)],
              ['Норма висіву', fmtQty(plan.params.seeding_rate)],
              ['Цільова густота', fmtQty(plan.params.target_density)],
              ['Глибина', fmtQty(plan.params.depth)],
              ['Техніка', plan.machinery_model ? `${plan.machinery_model} (${plan.machinery_code})` : '—'],
              ['Партія насіння', plan.lot_code ? `${plan.lot_name} (${plan.lot_code})` : '—'],
              ['Оператор', plan.operator_name ?? '—'],
              ['Статус', PLAN_STATUS_TEXT[plan.status as keyof typeof PLAN_STATUS_TEXT]],
              ['Версія', plan.version]
            ]} />
          )}
          {current.status === 'planned' && field.permissions.can_record && (
            <div class="row" style="margin-top:12px">
              <LinkButton href={`/cycles/${current.id}/fact/sowing${plan ? `?plan=${plan.id}` : ''}`} variant={plan ? 'primary' : 'default'} icon="sprout">Зафіксувати фактичний посів</LinkButton>
            </div>
          )}
        </Card>
      </div>
      {cyc.data?.readiness && current.status === 'planned' && (
        <Card title="Перевірка готовності" id="readiness"><ReadinessView report={cyc.data.readiness} /></Card>
      )}
      {cycles.length > 1 && (
        <Card title="Сівозміна (історія сезонів)" id="rotation">
          <ul class="list">{cycles.map((c) => <li style="padding:6px 0">{c.season_year}: {c.crop_name}{c.variety_name ? ` «${c.variety_name}»` : ''} — {CYCLE_STATUS_TEXT[c.status]}</li>)}</ul>
        </Card>
      )}
      {current.status === 'harvested' && field.permissions.can_record && (
        <div class="row end"><Button icon="plus" onClick={() => setCreating(true)}>Культура на наступний сезон</Button></div>
      )}
      {creating && <CycleSheet field={field} onClose={() => setCreating(false)} onDone={reload} defaultYear={current.season_year + 1} />}
      {editing && <CycleSheet field={field} cycle={current} onClose={() => setEditing(false)} onDone={reload} />}
    </div>
  );
}

function CycleSheet({ field, cycle, onClose, onDone, defaultYear }: { field: any; cycle?: any; onClose: () => void; onDone: () => void; defaultYear?: number }) {
  const ref = useApi<{ crops: any[]; varieties: any[] }>('/api/v1/reference/crops');
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(String(cycle?.season_year ?? defaultYear ?? (new Date().getMonth() >= 6 ? thisYear + 1 : thisYear)));
  const [crop, setCrop] = useState<string>(cycle?.crop_id ?? '');
  const [variety, setVariety] = useState<string>(cycle?.variety_id ?? '');
  const [predStatus, setPredStatus] = useState<string>(cycle?.predecessor_status ?? '');
  const [pred, setPred] = useState<string>(cycle?.predecessor_crop_id ?? '');
  const [tech, setTech] = useState<string>(cycle?.technology_note ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const crops = ref.data?.crops ?? [];
  const varieties = (ref.data?.varieties ?? []).filter((v) => v.crop_id === crop);
  const selected = crops.find((c) => c.id === crop);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    const body = {
      crop_id: crop, variety_id: variety || null, predecessor_status: predStatus || null,
      predecessor_crop_id: predStatus === 'known' ? pred || null : null, technology_note: tech || null
    };
    try {
      if (cycle) await patch(`/api/v1/cycles/${cycle.id}`, { ...body, version: cycle.version });
      else await post(`/api/v1/fields/${field.id}/cycles`, { ...body, season_year: Number(year) });
      toast('Збережено');
      onDone();
      onClose();
    } catch (e) {
      setErr(errorMessage(e));
      setErrs(fieldErrors(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={cycle ? 'Культура на сезон' : 'Нова культура на полі'} onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      {ref.loading ? <Spinner /> : (
        <>
          {!cycle && <Select label="Сезон (рік збору)" value={year} onChange={setYear} options={[thisYear - 1, thisYear, thisYear + 1, thisYear + 2].map((y) => ({ value: String(y), label: `${y - 1}/${y}` }))} hint="Для озимих: посів восени, збір наступного року." />}
          <Select label="Культура" value={crop} onChange={(v) => { setCrop(v); setVariety(''); }} required placeholder="Оберіть культуру" error={errs.crop_id} options={crops.filter((c) => c.id !== 'fallow').map((c) => ({ value: c.id, label: c.name }))} />
          {selected && (selected.veg_days_min ? (
            <p class="small muted">Тривалість вегетації в довіднику: {selected.veg_days_min}–{selected.veg_days_max} днів від посіву ({selected.status === 'draft' ? 'навчальна чернетка' : selected.status}).</p>
          ) : <p class="small warn-text">Для цієї культури в довіднику немає перевірених даних про тривалість вегетації — вікно збору не буде розраховано.</p>)}
          <Select label="Сорт / гібрид" value={variety} onChange={setVariety} placeholder="Не вказано" error={errs.variety_id} options={varieties.map((v) => ({ value: v.id, label: `${v.name}${v.maturity_group ? ` (${v.maturity_group})` : ''}` }))} />
          <Select label="Попередник" value={predStatus} onChange={setPredStatus} placeholder="Ще не заповнено" options={[{ value: 'known', label: 'Відомий' }, { value: 'unknown', label: 'Дані відсутні' }]} />
          {predStatus === 'known' && <Select label="Культура-попередник" value={pred} onChange={setPred} required placeholder="Оберіть" error={errs.predecessor_crop_id} options={crops.map((c) => ({ value: c.id, label: c.name }))} />}
          <TextArea label="Технологічний сценарій (примітка)" value={tech} onInput={setTech} />
          <div class="row end">
            <Button onClick={onClose}>Скасувати</Button>
            <Button variant="primary" busy={busy} disabled={!crop} onClick={submit}>Зберегти</Button>
          </div>
        </>
      )}
    </Sheet>
  );
}

// ── Форма плану посіву ────────────────────────────────────────────────────────

const q = (v: any, def: QtyValue['unit']): QtyValue => (v ? { value: String(v.value), unit: v.unit } : { value: '', unit: def });

export function PlanFormPage({ cycleId, planId }: { cycleId?: string; planId?: string }) {
  const planReq = useApi<{ plan: any; readiness: ReadinessReport }>(planId ? `/api/v1/plans/${planId}` : null);
  const cid = cycleId ?? planReq.data?.plan.crop_cycle_id;
  const cyc = useApi<{ cycle: any; field: any }>(cid ? `/api/v1/cycles/${cid}` : null);
  if ((planId && planReq.loading) || cyc.loading || !cid) return planReq.error ? <ErrorBox error={planReq.error} /> : <Spinner />;
  if (!cyc.data) return <ErrorBox error={cyc.error} onRetry={cyc.reload} />;
  return <PlanForm cycle={cyc.data.cycle} field={cyc.data.field} plan={planReq.data?.plan ?? null} />;
}

function PlanForm({ cycle, field, plan }: { cycle: any; field: any; plan: any | null }) {
  const profile = currentProfile()!;
  const lots = useApi<{ items: any[] }>(`/api/v1/farms/${field.farm_id}/lots?category=seed`);
  const machinery = useApi<{ items: any[] }>(`/api/v1/farms/${field.farm_id}/machinery`);
  const p = plan?.params ?? {};
  const [date, setDate] = useState<string>(plan?.planned_date ?? '');
  const [rate, setRate] = useState<QtyValue>(q(p.seeding_rate, 'kg_ha'));
  const [density, setDensity] = useState<QtyValue>(q(p.target_density, 'plants_m2'));
  const [depth, setDepth] = useState<QtyValue>(q(p.depth, 'cm'));
  const [rowSpacing, setRowSpacing] = useState<QtyValue>(q(p.row_spacing, 'cm'));
  const [width, setWidth] = useState<QtyValue>(q(p.working_width, 'm'));
  const [sections, setSections] = useState<string>(p.sections ? String(p.sections) : '');
  const [settings, setSettings] = useState<string>(p.seeder_settings ?? '');
  const [control, setControl] = useState<string>(p.control_plan ?? '');
  const [operator, setOperator] = useState<string>(plan?.operator_name ?? '');
  const [machine, setMachine] = useState<string>(plan?.machinery_id ?? '');
  const [lot, setLot] = useState<string>(plan?.seed_lot_id ?? '');
  const [notes, setNotes] = useState<string>(plan?.notes ?? '');
  const [seederChecked, setSeederChecked] = useState<boolean>(Boolean(plan?.confirmations?.seederChecked));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState<any>(null);
  const [calc, setCalc] = useState(false);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    setNavigationGuard(dirty ? () => askConfirm('Є незбережені зміни плану. Вийти без збереження?', { ok: 'Вийти без збереження', danger: true }) : null);
    return () => setNavigationGuard(null);
  }, [dirty]);
  const mark = <T,>(fn: (v: T) => void) => (v: T) => { fn(v); setDirty(true); };
  const selectedLot = lots.data?.items.find((l) => l.id === lot);

  const build = () => {
    const params: Record<string, unknown> = {};
    const add = (k: string, v: QtyValue) => { const x = qtyOrNull(v); if (x) params[k] = x; };
    add('seeding_rate', rate); add('target_density', density); add('depth', depth); add('row_spacing', rowSpacing); add('working_width', width);
    if (sections) params.sections = Number(sections);
    if (settings.trim()) params.seeder_settings = settings.trim();
    if (control.trim()) params.control_plan = control.trim();
    return { planned_date: date, operator_name: operator || null, machinery_id: machine || null, seed_lot_id: lot || null, notes: notes || null, params };
  };

  const formRef = useRef<HTMLFormElement>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!date) {
      setErrs({ planned_date: 'Вкажіть планову дату' });
      setErr('Перевірте позначені поля');
      revealFirstError(formRef.current);
      return;
    }
    setBusy(true);
    setErr(null);
    const body = build();
    try {
      if (plan) {
        await patch(`/api/v1/plans/${plan.id}`, { ...body, version: conflict?.version ?? plan.version, confirmations: { seederChecked } });
      } else {
        const r = await post<{ plan: any }>(`/api/v1/cycles/${cycle.id}/plans`, { ...body, id: uuid(), status: 'ready' });
        if (seederChecked) await patch(`/api/v1/plans/${r.plan.id}`, { version: r.plan.version, confirmations: { seederChecked: true } });
      }
      setDirty(false);
      setNavigationGuard(null);
      toast('План збережено');
      navigate(`/fields/${field.id}?tab=cycle`);
    } catch (e2) {
      const ae = e2 as { code?: string; offline?: boolean; details?: any };
      if (ae.offline) {
        // офлайн: план потрапляє в чергу синхронізації
        if (plan) await enqueue('plan.update', { id: plan.id, ...body, version: plan.version, confirmations: { seederChecked } }, `Зміна плану посіву (${field.name})`, { fieldId: field.id });
        else await enqueue('operation.plan', { id: uuid(), crop_cycle_id: cycle.id, ...body, status: 'ready' }, `План посіву (${field.name})`, { fieldId: field.id });
        setDirty(false);
        setNavigationGuard(null);
        toast('Немає мережі — план збережено на пристрої й буде надіслано.');
        navigate(`/fields/${field.id}?tab=cycle`);
      } else if (ae.code === 'conflict' && ae.details?.server) {
        setConflict(ae.details.server);
        setErr('План змінено іншим користувачем або з іншого пристрою. Порівняйте версії нижче.');
      } else {
        setErr(errorMessage(e2));
        setErrs(fieldErrors(e2));
      }
    } finally {
      setBusy(false);
    }
  };

  const useServer = () => {
    const s = conflict;
    setDate(s.planned_date);
    setRate(q(s.params.seeding_rate, 'kg_ha'));
    setDensity(q(s.params.target_density, 'plants_m2'));
    setDepth(q(s.params.depth, 'cm'));
    setOperator(s.operator_name ?? '');
    setMachine(s.machinery_id ?? '');
    setLot(s.seed_lot_id ?? '');
    setNotes(s.notes ?? '');
    plan.version = s.version;
    setConflict(null);
    setErr(null);
    toast('Підставлено серверну версію. Внесіть зміни й збережіть.');
  };

  return (
    <div>
      <PageHead title={plan ? 'Редагування плану посіву' : 'План посіву'} back={{ href: `/fields/${field.id}?tab=cycle`, label: field.name }}>
        <p class="muted">{cycle.crop_name}{cycle.variety_name ? ` «${cycle.variety_name}»` : ''} · сезон {cycle.season_year}. План — це припущення й цільові параметри, а не факт.</p>
      </PageHead>
      <form ref={formRef} onSubmit={submit} noValidate>
        {err && <Alert tone="danger">{err}</Alert>}
        {conflict && (
          <Card title="Конфлікт версій" id="conflict">
            <div class="grid-2">
              <div><h3>Ваша версія</h3><KV items={[['Дата', fmtDate(date)], ['Норма', rate.value ? `${rate.value} ${rate.unit}` : '—'], ['Глибина', depth.value || '—'], ['Оператор', operator || '—']]} /></div>
              <div><h3>На сервері (версія {conflict.version})</h3><KV items={[['Дата', fmtDate(conflict.planned_date)], ['Норма', fmtQty(conflict.params.seeding_rate)], ['Глибина', fmtQty(conflict.params.depth)], ['Оператор', conflict.operator_name ?? '—']]} /></div>
            </div>
            <div class="row end" style="margin-top:8px">
              <Button onClick={useServer}>Взяти серверну</Button>
              <Button variant="primary" type="submit">Залишити мою (перезаписати)</Button>
            </div>
          </Card>
        )}
        <Card title="Основне" id="main-params">
          <div class="inline-fields">
            <TextInput label="Планова дата посіву" type="date" value={date} onInput={mark(setDate)} required error={errs.planned_date} />
            <TextInput label="Оператор" value={operator} onInput={mark(setOperator)} />
          </div>
          <div class="inline-fields">
            <Select label="Партія насіння" value={lot} onChange={mark(setLot)} placeholder="Не вибрано" options={(lots.data?.items ?? []).filter((l) => !l.crop_id || l.crop_id === cycle.crop_id).map((l) => ({ value: l.id, label: `${l.name} · ${l.lot_code} · залишок ${Math.round(l.balance_value)} ${l.quantity_unit === 't' ? 'т' : 'кг'}` }))}
              hint={selectedLot ? `Схожість ${selectedLot.declared_germination_pct ?? '—'} %, М1000 ${selectedLot.tsw_g ?? '—'} г, сертифікат: ${selectedLot.certificate_source === 'none' ? 'немає' : selectedLot.certificate_number ?? 'є'}` : 'Партія з документом потрібна для готовності'} />
            <Select label="Техніка (сівалка)" value={machine} onChange={mark(setMachine)} placeholder="Не вибрано" options={(machinery.data?.items ?? []).filter((m) => ['seeder', 'tractor', 'other'].includes(m.type)).map((m) => ({ value: m.id, label: `${m.model} (${m.asset_code})${m.status !== 'ready' ? ' — потребує уваги' : ''}` }))} />
          </div>
        </Card>
        <Card title="Параметри посіву" id="sowing-params" actions={<Button small icon="calculator" onClick={() => setCalc(true)}>Розрахувати норму</Button>}>
          <div class="inline-fields">
            <QuantityInput label="Норма висіву" value={rate} onChange={mark(setRate)} units={PARAM_UNITS.seedingRate} error={errs['params.seeding_rate']} />
            <QuantityInput label="Цільова густота" value={density} onChange={mark(setDensity)} units={PARAM_UNITS.targetDensity} />
            <QuantityInput label="Глибина загортання" value={depth} onChange={mark(setDepth)} units={PARAM_UNITS.depth} />
            <QuantityInput label="Міжряддя" value={rowSpacing} onChange={mark(setRowSpacing)} units={['cm']} />
            <QuantityInput label="Робоча ширина" value={width} onChange={mark(setWidth)} units={PARAM_UNITS.width} />
            <TextInput label="Кількість секцій" value={sections} onInput={mark(setSections)} inputMode="numeric" />
          </div>
          <TextArea label="Налаштування сівалки" value={settings} onInput={mark(setSettings)} hint="Лише за інструкцією виробника. RODIVA не дає інструкцій з експлуатації конкретної машини." />
          <Checkbox checked={seederChecked} onChange={mark(setSeederChecked)} label="Налаштування сівалки перевірено за інструкцією виробника (п. 8 чек-листа)" />
          <TextArea label="План контролю після посіву" value={control} onInput={mark(setControl)} hint="Наприклад: контроль сходів через 15 днів, 5 рамок по діагоналі" />
          <TextArea label="Примітки" value={notes} onInput={mark(setNotes)} />
        </Card>
        <div class="row end">
          <LinkButton href={`/fields/${field.id}?tab=cycle`}>Скасувати</LinkButton>
          <Button type="submit" variant="primary" busy={busy}>Зберегти план</Button>
        </div>
      </form>
      {calc && <SeedingCalcSheet lot={selectedLot} density={density.value} rowSpacing={rowSpacing.value} onClose={() => setCalc(false)} onApply={(kgHa) => { setRate({ value: String(kgHa), unit: 'kg_ha' }); setDirty(true); }} userId={profile.user.id} fieldId={field.id} />}
    </div>
  );
}

/** Калькулятор норми прямо в плані (ТЗ §7.3): вхідні дані з партії, результат з джерелом. */
function SeedingCalcSheet({ lot, density, rowSpacing, onClose, onApply, fieldId }: { lot: any; density: string; rowSpacing: string; onClose: () => void; onApply: (kgHa: number) => void; userId: string; fieldId: string }) {
  const [target, setTarget] = useState(density || '');
  const [tsw, setTsw] = useState(lot?.tsw_g ? String(lot.tsw_g) : '');
  const [germ, setGerm] = useState(lot?.declared_germination_pct ? String(lot.declared_germination_pct) : '');
  const [purity, setPurity] = useState(lot?.purity_pct ? String(lot.purity_pct) : '100');
  const [loss, setLoss] = useState('10');
  const [rs, setRs] = useState(rowSpacing);
  const num = (s: string) => (s === '' ? NaN : Number(s.replace(',', '.')));
  const result = useMemo(() => {
    try {
      return { r: runCalculator('seeding_rate', { targetPlants: num(target), tsw: num(tsw), germination: num(germ), purity: num(purity), expectedLoss: num(loss), ...(rs ? { rowSpacing: num(rs) } : {}) }), e: null };
    } catch (e) {
      return { r: null, e: (e as Error).message };
    }
  }, [target, tsw, germ, purity, loss, rs]);
  const save = async () => {
    try {
      await post('/api/v1/calculations', { calculator: 'seeding_rate', inputs: { targetPlants: target, tsw, germination: germ, purity, expectedLoss: loss, rowSpacing: rs || undefined }, save: true, field_id: fieldId, title: 'Норма висіву (план)' });
    } catch {
      /* збереження розрахунку необов'язкове */
    }
  };
  return (
    <Sheet title="Розрахунок норми висіву" onClose={onClose}>
      <div class="inline-fields">
        <TextInput label="Бажана густота, рослин/м²" value={target} onInput={setTarget} inputMode="decimal" />
        <TextInput label="Маса 1000 насінин, г" value={tsw} onInput={setTsw} inputMode="decimal" />
        <TextInput label="Лабораторна схожість, %" value={germ} onInput={setGerm} inputMode="decimal" />
        <TextInput label="Чистота, %" value={purity} onInput={setPurity} inputMode="decimal" />
        <TextInput label="Очікувані втрати, %" value={loss} onInput={setLoss} inputMode="decimal" />
        <TextInput label="Міжряддя, см" value={rs} onInput={setRs} inputMode="decimal" />
      </div>
      {result.e ? <p class="muted" role="status">{result.e}</p> : result.r && (
        <div role="status" aria-live="polite">
          <p class="stat"><span class="value">{fmtQty(result.r.outputs.rateKgHa, 1)}</span><span class="label">{fmtQty(result.r.outputs.seedsM2, 1)} · {fmtQty(result.r.outputs.mlnSeedsHa, 2)}{result.r.outputs.seedsPerMeter ? ` · ${result.r.outputs.seedsPerMeter.value} насінин на 1 м рядка` : ''}</span></p>
          <ol class="steps">{result.r.steps.map((s) => <li>{s.label}: {s.formula} = <strong>{s.value}</strong></li>)}</ol>
          {result.r.warnings.map((w) => <Alert tone="warn">{w}</Alert>)}
          <p class="small muted">Методика {result.r.methodVersion}. <SourceButton title={result.r.source.title} url={result.r.source.url} note={result.r.source.note} /></p>
        </div>
      )}
      <div class="row end">
        <Button onClick={onClose}>Закрити</Button>
        <Button variant="primary" disabled={!result.r} onClick={async () => { await save(); onApply(result.r!.outputs.rateKgHa.value); onClose(); }}>Підставити в план</Button>
      </div>
    </Sheet>
  );
}

