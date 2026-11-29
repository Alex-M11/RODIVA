// Факт операції як «польовий сеанс» (ТЗ §7.6, Додаток Б): інтервал, техніка, оператор, норма,
// глибина на контрольних точках, погода, проблеми, фото. Працює офлайн через чергу синхронізації.
import type { ComponentChildren, FunctionComponent } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { useApi } from '../lib/api.js';
import { setNavigationGuard, useLocation } from '../lib/router.js';
import { enqueue, flush, listOutbox, discardItem, takeWarnings } from '../lib/sync.js';
import { fromLocalInput, localDateTimeInput, fmtDate, fmtNum } from '../lib/format.js';
import { Alert, askConfirm, Button, Card, Checkbox, ErrorBox, LinkButton, PageHead, qtyOrNull, QuantityInput, Select, Spinner, TextArea, TextInput, toast, type QtyValue } from '../components/ui.js';
import { PhotoInput } from '../components/photos.js';
import { BbchPicker } from '../components/bbch.js';
import { OPERATION_TYPE_TEXT, type OperationType } from '../../../shared/src/domain.js';
import { PARAM_UNITS, convert } from '../../../shared/src/units.js';
import { buildCalendar, sowingSummary, type CropCalendarParams } from '../../../shared/src/agrocalendar.js';
import { dateInTz } from '../../../shared/src/dates.js';
import { uuid } from '../../../shared/src/ids.js';
import { NotificationPermissionCard } from './notifications.js';

export interface WeatherState {
  source: 'manual' | 'provider' | 'none';
  temp: string;
  precip: string;
  wind: string;
  humidity: string;
  conditions: string;
  observedAt?: string;
  providerRef?: string;
}

export interface FactSectionProps {
  cycle: any;
  field: any;
  params: Record<string, any>;
  setParams: (p: Record<string, any>) => void;
  ext: Record<string, any>;
  setExt: (e: Record<string, any>) => void;
  errors: Record<string, string>;
  /** Вибрана техніка (для мотогодин) і час операції. */
  machineryId?: string;
  performedFrom?: string;
}

/** Розширення форми (модулі V2): секції для типів операцій і віджет погоди. */
export const factSections: Partial<Record<OperationType, FunctionComponent<FactSectionProps>>> = {};
export const factExtras: Array<FunctionComponent<FactSectionProps & { type: OperationType }>> = [];
export const weatherProviders: Array<FunctionComponent<{ field: any; at: string; onFill: (w: WeatherState) => void }>> = [];
export const factValidators: Array<(type: OperationType, params: Record<string, any>, ext: Record<string, any>) => Record<string, string>> = [];

const PROBLEM_KINDS = [
  { value: 'stop', label: 'Зупинка' }, { value: 'skip', label: 'Пропуск' }, { value: 'double', label: 'Подвійний висів / перекриття' },
  { value: 'repeat_pass', label: 'Повторний прохід' }, { value: 'clogging', label: 'Забивання' }, { value: 'breakdown', label: 'Поломка' },
  { value: 'uneven', label: 'Нерівномірність' }, { value: 'other', label: 'Інше' }
];

export function FactFormPage({ cycleId, type }: { cycleId: string; type: OperationType }) {
  const cyc = useApi<{ cycle: any; field: any; plans: any[]; facts: any[] }>(`/api/v1/cycles/${cycleId}`);
  const fieldReq = useApi<{ field: any }>(cyc.data ? `/api/v1/fields/${cyc.data.field.id}` : null);
  if (cyc.loading || (cyc.data && fieldReq.loading)) return <Spinner />;
  if (!cyc.data || !fieldReq.data) return <ErrorBox error={cyc.error ?? fieldReq.error} onRetry={cyc.reload} />;
  if (!(type in OPERATION_TYPE_TEXT) || type === 'harvest') return <ErrorBox error={{ message: 'Невідомий тип операції' }} />;
  return <FactForm cycle={cyc.data.cycle} field={fieldReq.data.field} plans={cyc.data.plans} facts={cyc.data.facts} type={type} />;
}

function FactForm({ cycle, field, plans, facts, type }: { cycle: any; field: any; plans: any[]; facts: any[]; type: OperationType }) {
  const loc = useLocation();
  const correctId = loc.query.get('correct');
  const correcting = correctId ? facts.find((f) => f.id === correctId) : null;
  const plan = plans.find((p) => p.id === loc.query.get('plan')) ?? plans.find((p) => p.type === type && p.status !== 'cancelled' && p.status !== 'done') ?? null;
  const lots = useApi<{ items: any[] }>(`/api/v1/farms/${field.farm_id}/lots?category=seed`);
  const machinery = useApi<{ items: any[] }>(`/api/v1/farms/${field.farm_id}/machinery`);
  const crops = useApi<{ crops: any[]; varieties: any[] }>('/api/v1/reference/crops');
  const base = correcting ?? null;
  const pp = plan?.params ?? {};

  const [from, setFrom] = useState(base ? localDateTimeInput(new Date(base.performed_from)) : localDateTimeInput());
  const [to, setTo] = useState(base?.performed_to ? localDateTimeInput(new Date(base.performed_to)) : '');
  const [operator, setOperator] = useState<string>(base?.operator_name ?? plan?.operator_name ?? '');
  const [machine, setMachine] = useState<string>(base?.machinery_id ?? plan?.machinery_id ?? '');
  const [lot, setLot] = useState<string>(base?.seed_lot_id ?? plan?.seed_lot_id ?? '');
  const [seedUsed, setSeedUsed] = useState<QtyValue>({ value: '', unit: 'kg' });
  const [area, setArea] = useState<string>(base?.area_ha ? String(base.area_ha) : type === 'sowing' ? String(field.area_ha) : '');
  const [notes, setNotes] = useState<string>(base?.notes ?? '');
  const [docRef, setDocRef] = useState<string>(base?.official_doc_ref ?? '');
  const [problems, setProblems] = useState<Array<{ kind: string; note: string }>>(base?.problems ?? []);
  const [photos, setPhotos] = useState<string[]>([]);
  const [w, setW] = useState<WeatherState>(() => base?.weather ? {
    source: base.weather.source, temp: base.weather.temp_c?.toString() ?? '', precip: base.weather.precip_mm?.toString() ?? '', wind: base.weather.wind_ms?.toString() ?? '',
    humidity: base.weather.humidity_pct?.toString() ?? '', conditions: base.weather.conditions ?? ''
  } : { source: 'manual', temp: '', precip: '', wind: '', humidity: '', conditions: '' });
  const [params, setParams] = useState<Record<string, any>>(() => base?.params ? { ...base.params } : initialParams(type, pp));
  const [ext, setExt] = useState<Record<string, any>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ message: string; offline: boolean; first: boolean; warnings: string[] } | null>(null);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    setNavigationGuard(dirty && !done ? () => askConfirm('Запис не збережено. Вийти без збереження?', { ok: 'Вийти без збереження', danger: true }) : null);
    return () => setNavigationGuard(null);
  }, [dirty, done]);
  useEffect(() => setDirty(true), [params, notes, photos, problems, ext]);

  const sectionProps: FactSectionProps = { cycle, field, params, setParams, ext, setExt, errors, machineryId: machine || undefined, performedFrom: from };
  const Section = factSections[type] ?? BUILTIN_SECTIONS[type];

  const localSowingSummary = (sowingIso: string): string => {
    const crop = crops.data?.crops.find((c) => c.id === cycle.crop_id);
    if (!crop) return 'Посів зафіксовано.';
    const variety = crops.data?.varieties.find((v) => v.id === cycle.variety_id);
    const p: CropCalendarParams = {
      cropId: crop.id, cropName: crop.name, cropNameGenitive: crop.name_genitive, isWinter: crop.is_winter,
      emergenceDays: crop.emergence_days_min !== null ? [crop.emergence_days_min, crop.emergence_days_max] : null,
      emergenceCheckDays: crop.emergence_check_days, scoutingIntervalDays: crop.scouting_interval_days,
      vegDays: (variety?.veg_days_min ?? crop.veg_days_min) !== null ? [variety?.veg_days_min ?? crop.veg_days_min, variety?.veg_days_max ?? crop.veg_days_max] : null,
      sourceId: crop.source_id, sourceTitle: crop.source_title ?? '', contentStatus: crop.status, version: crop.version, springResume: crop.spring_resume
    };
    const d = dateInTz(new Date(sowingIso), field.timezone ?? 'Europe/Kyiv');
    return sowingSummary(crop.name_genitive ?? crop.name, field.name, d, buildCalendar(d, field.name, p).harvest);
  };

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (!from) e.performed_from = 'Вкажіть час початку';
    else if (new Date(from).getTime() > Date.now() + 10 * 60000) e.performed_from = 'Факт не може бути в майбутньому — для майбутніх робіт створіть план';
    if (to && from && new Date(to) < new Date(from)) e.performed_to = 'Кінець раніше за початок';
    if ((type === 'sowing' || type === 'protection') && w.source === 'none') e.weather = 'Зафіксуйте погоду на момент операції';
    if (w.source === 'manual' && !w.temp && !w.wind && !w.conditions) e.weather = 'Вкажіть хоча б температуру, вітер або опис погоди';
    if (type === 'sowing') {
      if (!params.seeding_rate?.value) e['params.seeding_rate'] = 'Вкажіть фактичну норму';
      const pts = (params.depth_points ?? []).filter((p: any) => p.depth?.value !== '' && p.depth?.value !== undefined);
      if (!pts.length) e['params.depth_points'] = 'Виміряйте глибину хоча б на одній контрольній точці';
    }
    if (type === 'emergence_check') {
      if ((params.methodology ?? '').trim().length < 5) e['params.methodology'] = 'Опишіть методику підрахунку (щонайменше 5 символів)';
      if (!(params.points ?? []).some((p: any) => p.count !== '' && p.area_m2 !== '')) e['params.points'] = 'Додайте хоча б одну облікову точку';
    }
    if (type === 'protection' && !docRef.trim() && !ext.registry_product_id) e.official_doc_ref = 'Посилання на офіційний документ обов’язкове';
    for (const v of factValidators) Object.assign(e, v(type, params, ext));
    return e;
  };

  const submit = async (ev: Event) => {
    ev.preventDefault();
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) {
      setError(`Перевірте позначені поля (${Object.keys(e).length})`);
      const first = document.querySelector('[aria-invalid="true"]') as HTMLElement | null;
      first?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));
    const payload: Record<string, unknown> = {
      id: uuid(),
      type,
      crop_cycle_id: cycle.id,
      plan_id: plan && !correcting ? plan.id : null,
      performed_from: fromLocalInput(from),
      performed_to: to ? fromLocalInput(to) : null,
      operator_name: operator || null,
      machinery_id: machine || null,
      seed_lot_id: type === 'sowing' ? lot || null : null,
      seed_used: type === 'sowing' ? qtyOrNull(seedUsed) : null,
      area_ha: num(area),
      weather: w.source === 'none' ? { source: 'none' } : {
        source: w.source, temp_c: num(w.temp), precip_mm: num(w.precip), wind_ms: num(w.wind), humidity_pct: num(w.humidity),
        conditions: w.conditions || null, observed_at: w.observedAt ?? null, provider_ref: w.providerRef ?? null
      },
      problems: problems.filter((p) => p.note.trim().length >= 2),
      notes: notes || null,
      photo_ids: photos,
      official_doc_ref: docRef.trim() || null,
      params: cleanParams(type, params),
      device_created_at: new Date().toISOString(),
      supersedes_id: correcting?.id ?? null,
      ext: Object.keys(ext).length ? ext : undefined
    };
    const title = `${OPERATION_TYPE_TEXT[type]}${correcting ? ' (виправлення)' : ''} — ${field.name}`;
    const item = await enqueue('operation.fact', payload, title, { photoIds: photos, fieldId: field.id });
    await flush();
    const left = (await listOutbox()).find((i) => i.client_event_id === item.client_event_id);
    setBusy(false);
    if (left && (left.status === 'failed' || left.status === 'conflict')) {
      await discardItem(left.client_event_id);
      setError(left.error ?? 'Сервер відхилив запис');
      return;
    }
    setDirty(false);
    setNavigationGuard(null);
    const offline = Boolean(left);
    const message = type === 'sowing' ? localSowingSummary(payload.performed_from as string) : `${OPERATION_TYPE_TEXT[type]} зафіксовано.`;
    setDone({ message, offline, first: type === 'sowing', warnings: offline ? [] : takeWarnings(item.client_event_id) });
    toast(offline ? 'Немає мережі — запис збережено на пристрої й буде надіслано.' : 'Запис збережено');
  };

  if (done) {
    return (
      <div class="narrow">
        <PageHead title={`${OPERATION_TYPE_TEXT[type]} зафіксовано`} back={{ href: `/fields/${field.id}`, label: field.name }} />
        <Alert tone="ok" title={done.offline ? 'Збережено на пристрої' : 'Збережено'}>
          <p style="font-size:1.1em">{done.message}</p>
          {done.offline && <p>Запис надішлеться автоматично, щойно з’явиться мережа. Статус — у шапці («У черзі»).</p>}
        </Alert>
        {done.warnings.length > 0 && (
          <Alert tone="warn" title="Зверніть увагу">
            <ul>{done.warnings.map((w) => <li>{w}</li>)}</ul>
          </Alert>
        )}
        {done.first && <NotificationPermissionCard />}
        <div class="row">
          <LinkButton href={`/fields/${field.id}?tab=${type === 'sowing' ? 'calendar' : 'operations'}`} variant="primary">{type === 'sowing' ? 'Відкрити агрокалендар' : 'До журналу операцій'}</LinkButton>
          <LinkButton href={`/observations/new?field_id=${field.id}`}>Додати спостереження</LinkButton>
        </div>
      </div>
    );
  }

  const machines = (machinery.data?.items ?? []).filter((m) => m.status !== 'retired');
  return (
    <div>
      <PageHead title={`${OPERATION_TYPE_TEXT[type]}: факт${correcting ? ' (виправлення)' : ''}`} back={{ href: `/fields/${field.id}?tab=operations`, label: field.name }}>
        <p class="muted">{cycle.crop_name} · {field.name}{plan && !correcting ? ` · за планом від ${fmtDate(plan.planned_date)}` : ''}</p>
      </PageHead>
      {correcting && <Alert tone="info">Виправлення не змінює попередній запис — додається нова версія з посиланням на попередню. Історія зберігається.</Alert>}
      <form onSubmit={submit} noValidate>
        {error && <Alert tone="danger" title="Не збережено">{error}</Alert>}
        <Card title="Польовий сеанс" id="session">
          <div class="inline-fields">
            <TextInput label="Початок" type="datetime-local" value={from} onInput={setFrom} required error={errors.performed_from} />
            <TextInput label="Завершення" type="datetime-local" value={to} onInput={setTo} error={errors.performed_to} />
            <TextInput label="Оператор / відповідальна особа" value={operator} onInput={setOperator} />
            <TextInput label="Оброблена площа, га" value={area} onInput={setArea} inputMode="decimal" hint={`Площа поля: ${fmtNum(field.area_ha)} га`} />
          </div>
          <Select label="Техніка" value={machine} onChange={setMachine} placeholder="Без техніки / не вказано"
            options={machines.map((m) => ({ value: m.id, label: `${m.model} (${m.asset_code})${m.status !== 'ready' ? ' — потребує уваги' : ''}` }))} />
          {type === 'sowing' && (
            <div class="inline-fields">
              <Select label="Партія насіння" value={lot} onChange={setLot} placeholder="Не вибрано" options={(lots.data?.items ?? []).filter((l) => !l.crop_id || l.crop_id === cycle.crop_id).map((l) => ({ value: l.id, label: `${l.lot_code} · залишок ${Math.round(l.balance_value)} ${l.quantity_unit === 't' ? 'т' : 'кг'}` }))} />
              <QuantityInput label="Фактично використано насіння" value={seedUsed} onChange={setSeedUsed} units={['kg', 't']} hint="Спишеться з залишку партії (трасування)" />
            </div>
          )}
        </Card>
        <Section {...sectionProps} />
        {factExtras.map((X) => <X {...sectionProps} type={type} />)}
        {type === 'protection' && (
          <Card title="Документ" id="doc">
            <TextInput label="Посилання на офіційний документ (етикетка / регламент)" value={docRef} onInput={setDocRef} required={!ext.registry_product_id} error={errors.official_doc_ref}
              hint="URL або реквізити документа. Без документа обробка не записується (ТЗ §9.1)." />
          </Card>
        )}
        <WeatherCard field={field} value={w} onChange={setW} error={errors.weather} at={from} required={type === 'sowing' || type === 'protection'} />
        <Card title="Проблеми, зупинки, повторні проходи" id="problems">
          {problems.map((p, i) => (
            <div class="inline-fields">
              <Select label={`Проблема ${i + 1}`} value={p.kind} onChange={(v) => setProblems(problems.map((x, j) => (j === i ? { ...x, kind: v } : x)))} options={PROBLEM_KINDS} />
              <TextInput label="Опис" value={p.note} onInput={(v) => setProblems(problems.map((x, j) => (j === i ? { ...x, note: v } : x)))} />
              <div class="field"><span class="label" aria-hidden="true">&nbsp;</span><Button small variant="ghost" onClick={() => setProblems(problems.filter((_, j) => j !== i))}>Прибрати</Button></div>
            </div>
          ))}
          <Button small icon="plus" onClick={() => setProblems([...problems, { kind: 'stop', note: '' }])}>Додати проблему</Button>
        </Card>
        <Card title="Фото та примітки" id="media">
          <PhotoInput fieldId={field.id} value={photos} onChange={setPhotos} />
          <TextArea label="Примітки" value={notes} onInput={setNotes} />
        </Card>
        <div class="row end">
          <LinkButton href={`/fields/${field.id}?tab=operations`}>Скасувати</LinkButton>
          <Button type="submit" variant="primary" busy={busy}>Зберегти факт</Button>
        </div>
      </form>
    </div>
  );
}

function initialParams(type: OperationType, plan: Record<string, any>): Record<string, any> {
  const q = (v: any, unit: string) => (v ? { value: String(v.value), unit: v.unit } : { value: '', unit });
  switch (type) {
    case 'sowing':
      return {
        seeding_rate: q(plan.seeding_rate, 'kg_ha'),
        depth_points: [1, 2, 3].map((i) => ({ label: `Т${i}`, depth: { value: '', unit: plan.depth?.unit ?? 'cm' } })),
        row_spacing: q(plan.row_spacing, 'cm'),
        working_width: q(plan.working_width, 'm'),
        speed: { value: '', unit: 'km_h' },
        sections_checked: false,
        seed_soil_contact: '',
        settings: plan.seeder_settings ?? ''
      };
    case 'emergence_check':
      return { method: 'frame', methodology: '', points: [1, 2, 3, 4, 5].map((i) => ({ label: `Т${i}`, count: '', area_m2: '0.25' })), uniformity: 'uniform', damage_note: '', bbch: null };
    case 'protection':
      return { product_name: '', product_rate: { value: '', unit: 'l_ha' }, target: '', bbch: null, zone: '', buffer_notes: '' };
    case 'fertilizing':
      return { product_name: '', rate: { value: '', unit: 'kg_ha' }, nutrient_note: '' };
    case 'tillage':
      return { kind: '', depth: { value: '', unit: 'cm' } };
    case 'irrigation':
      return { amount: { value: '', unit: 'mm' } };
    default:
      return { description: '' };
  }
}

function qn(v: any): any {
  if (!v || v.value === '' || v.value === undefined || v.value === null) return undefined;
  const n = Number(String(v.value).replace(',', '.'));
  return { value: n, unit: v.unit };
}

function cleanParams(type: OperationType, p: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, val] of Object.entries(p)) {
    if (val === '' || val === null || val === undefined) continue;
    if (val && typeof val === 'object' && 'unit' in val && 'value' in val) {
      const x = qn(val);
      if (x) out[k] = x;
    } else out[k] = val;
  }
  if (type === 'sowing') {
    out.depth_points = (p.depth_points ?? []).filter((d: any) => d.depth?.value !== '').map((d: any) => ({ label: d.label, depth: qn(d.depth) }));
    if (!p.seed_soil_contact) delete out.seed_soil_contact;
  }
  if (type === 'emergence_check') {
    out.points = (p.points ?? []).filter((x: any) => x.count !== '' && x.area_m2 !== '').map((x: any) => ({ label: x.label, count: Number(x.count), area_m2: Number(String(x.area_m2).replace(',', '.')) }));
  }
  return out;
}

function SowingSection({ params, setParams, errors }: FactSectionProps) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const avg = useMemo(() => {
    const vals = (params.depth_points ?? []).map((d: any) => qn(d.depth)).filter(Boolean).map((qv: any) => convert(qv, 'cm').value);
    return vals.length ? Math.round((vals.reduce((s: number, x: number) => s + x, 0) / vals.length) * 100) / 100 : null;
  }, [params.depth_points]);
  return (
    <Card title="Параметри посіву (факт)" id="sowing">
      <div class="inline-fields">
        <QuantityInput label="Фактична норма висіву" value={params.seeding_rate} onChange={(v) => set('seeding_rate', v)} units={PARAM_UNITS.seedingRate} required error={errors['params.seeding_rate']} />
        <QuantityInput label="Міжряддя" value={params.row_spacing} onChange={(v) => set('row_spacing', v)} units={['cm']} />
        <QuantityInput label="Робоча ширина" value={params.working_width} onChange={(v) => set('working_width', v)} units={PARAM_UNITS.width} />
        <QuantityInput label="Швидкість" value={params.speed} onChange={(v) => set('speed', v)} units={['km_h']} />
      </div>
      <fieldset>
        <legend>Фактична глибина на контрольних точках *</legend>
        <p class="hint muted small">Виміряйте лінійкою після першого проходу — не переписуйте число з меню сівалки (ТЗ §7.5).</p>
        {errors['params.depth_points'] && <p class="error-text" role="alert">{errors['params.depth_points']}</p>}
        {(params.depth_points ?? []).map((d: any, i: number) => (
          <div class="inline-fields">
            <TextInput label="Точка" value={d.label} onInput={(v) => set('depth_points', params.depth_points.map((x: any, j: number) => (j === i ? { ...x, label: v } : x)))} />
            <QuantityInput label={`Глибина (${d.label})`} value={d.depth} onChange={(v) => set('depth_points', params.depth_points.map((x: any, j: number) => (j === i ? { ...x, depth: v } : x)))} units={PARAM_UNITS.depth} />
          </div>
        ))}
        <div class="row">
          <Button small icon="plus" onClick={() => set('depth_points', [...params.depth_points, { label: `Т${params.depth_points.length + 1}`, depth: { value: '', unit: 'cm' } }])}>Ще точка</Button>
          {avg !== null && <span aria-live="polite">Середня глибина: <strong>{avg} см</strong></span>}
        </div>
      </fieldset>
      <Checkbox checked={Boolean(params.sections_checked)} onChange={(v) => set('sections_checked', v)} label="Перевірено рівномірність роботи по секціях (пропуски / подвійний висів)" />
      <Select label="Контакт насіння з ґрунтом" value={params.seed_soil_contact ?? ''} onChange={(v) => set('seed_soil_contact', v)} placeholder="Не оцінювали" options={[{ value: 'good', label: 'Добрий' }, { value: 'partial', label: 'Частковий' }, { value: 'poor', label: 'Поганий' }]} />
      <TextArea label="Фактичні налаштування сівалки" value={params.settings ?? ''} onInput={(v) => set('settings', v)} />
    </Card>
  );
}

function EmergenceSection({ params, setParams, errors }: FactSectionProps) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const pts = params.points ?? [];
  const totals = pts.reduce((s: { c: number; a: number }, p: any) => (p.count !== '' && p.area_m2 !== '' ? { c: s.c + Number(p.count), a: s.a + Number(String(p.area_m2).replace(',', '.')) } : s), { c: 0, a: 0 });
  const density = totals.a > 0 ? Math.round((totals.c / totals.a) * 10) / 10 : null;
  return (
    <Card title="Контроль сходів" id="emergence">
      <Select label="Метод підрахунку" value={params.method} onChange={(v) => set('method', v)} options={[{ value: 'frame', label: 'Облікова рамка' }, { value: 'row_meter', label: 'Відрізок рядка' }]} />
      <TextArea label="Методика (як і де рахували)" value={params.methodology} onInput={(v) => set('methodology', v)} required error={errors['params.methodology']}
        hint="Напр.: рамка 0,25 м², 5 точок по діагоналі поля. «Польова схожість» без методики не має сенсу (ТЗ §7.8)." />
      <fieldset>
        <legend>Облікові точки</legend>
        {errors['params.points'] && <p class="error-text" role="alert">{errors['params.points']}</p>}
        {pts.map((p: any, i: number) => (
          <div class="inline-fields">
            <TextInput label="Точка" value={p.label} onInput={(v) => set('points', pts.map((x: any, j: number) => (j === i ? { ...x, label: v } : x)))} />
            <TextInput label="Рослин, шт" value={String(p.count)} inputMode="numeric" onInput={(v) => set('points', pts.map((x: any, j: number) => (j === i ? { ...x, count: v } : x)))} />
            <TextInput label="Площа точки, м²" value={String(p.area_m2)} inputMode="decimal" onInput={(v) => set('points', pts.map((x: any, j: number) => (j === i ? { ...x, area_m2: v } : x)))} />
          </div>
        ))}
        <div class="row">
          <Button small icon="plus" onClick={() => set('points', [...pts, { label: `Т${pts.length + 1}`, count: '', area_m2: pts[0]?.area_m2 ?? '0.25' }])}>Ще точка</Button>
          {density !== null && <span aria-live="polite">Густота: <strong>{density} рослин/м²</strong> (польову схожість розрахує сервер за фактичною нормою посіву)</span>}
        </div>
      </fieldset>
      <Select label="Рівномірність" value={params.uniformity} onChange={(v) => set('uniformity', v)} options={[{ value: 'uniform', label: 'Рівномірно' }, { value: 'uneven', label: 'Нерівномірно' }, { value: 'very_uneven', label: 'Дуже нерівномірно' }]} />
      <BbchPicker value={params.bbch ?? null} onChange={(v) => set('bbch', v)} />
      <TextArea label="Пошкодження, проблемні зони" value={params.damage_note ?? ''} onInput={(v) => set('damage_note', v)} />
    </Card>
  );
}

function ProtectionSection({ params, setParams, errors }: FactSectionProps) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  return (
    <Card title="Обробка (захист рослин)" id="protection">
      <Alert tone="warn">RODIVA не призначає препарати й норми. Записуйте лише фактичну обробку за офіційною етикеткою/регламентом.</Alert>
      <TextInput label="Препарат (як у документі)" value={params.product_name} onInput={(v) => set('product_name', v)} required error={errors['params.product_name']} />
      <QuantityInput label="Норма за етикеткою" value={params.product_rate} onChange={(v) => set('product_rate', v)} units={PARAM_UNITS.productRate} />
      <TextInput label="Об’єкт (шкідник/хвороба/бур’ян)" value={params.target} onInput={(v) => set('target', v)} required error={errors['params.target']} />
      <TextInput label="Зона поля" value={params.zone ?? ''} onInput={(v) => set('zone', v)} />
      <TextArea label="Буферні зони, чутливі об’єкти, локальні умови" value={params.buffer_notes ?? ''} onInput={(v) => set('buffer_notes', v)} />
      <BbchPicker value={params.bbch ?? null} onChange={(v) => set('bbch', v)} />
    </Card>
  );
}

function FertilizingSection({ params, setParams, errors }: FactSectionProps) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  return (
    <Card title="Внесення добрив" id="fert">
      <TextInput label="Добриво" value={params.product_name} onInput={(v) => set('product_name', v)} required error={errors['params.product_name']} />
      <QuantityInput label="Фактична норма" value={params.rate} onChange={(v) => set('rate', v)} units={['kg_ha', 'l_ha', 't_ha']} required />
      <TextInput label="Діюча речовина / примітка" value={params.nutrient_note ?? ''} onInput={(v) => set('nutrient_note', v)} />
    </Card>
  );
}

function TillageSection({ params, setParams }: FactSectionProps) {
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  return (
    <Card title="Обробіток ґрунту" id="tillage">
      <TextInput label="Вид обробітку" value={params.kind} onInput={(v) => set('kind', v)} required hint="Напр.: дискування, культивація, оранка" />
      <QuantityInput label="Глибина" value={params.depth} onChange={(v) => set('depth', v)} units={PARAM_UNITS.depth} />
    </Card>
  );
}

function IrrigationSection({ params, setParams }: FactSectionProps) {
  return (
    <Card title="Зрошення" id="irrigation">
      <QuantityInput label="Поливна норма" value={params.amount} onChange={(v) => setParams({ ...params, amount: v })} units={['mm']} required />
    </Card>
  );
}

function OtherSection({ params, setParams }: FactSectionProps) {
  return (
    <Card title="Опис операції" id="other">
      <TextArea label="Що зроблено" value={params.description} onInput={(v) => setParams({ ...params, description: v })} required />
    </Card>
  );
}

const BUILTIN_SECTIONS: Record<OperationType, FunctionComponent<FactSectionProps>> = {
  sowing: SowingSection,
  emergence_check: EmergenceSection,
  protection: ProtectionSection,
  fertilizing: FertilizingSection,
  tillage: TillageSection,
  irrigation: IrrigationSection,
  harvest: OtherSection,
  other: OtherSection
};

export function WeatherCard({ field, value, onChange, error, at, required }: { field: any; value: WeatherState; onChange: (w: WeatherState) => void; error?: string; at: string; required?: boolean }): ComponentChildren {
  const set = (k: keyof WeatherState, v: string) => onChange({ ...value, [k]: v });
  return (
    <Card title={`Погодні умови${required ? ' *' : ''}`} id="weather">
      <p class="hint muted small">Погода зберігається разом із подією: вона впливає і на культуру, і на придатність операції (ТЗ §9.3).</p>
      {error && <p class="error-text" role="alert">{error}</p>}
      <Select<WeatherState['source']> label="Джерело" value={value.source} onChange={(v) => onChange({ ...value, source: v })}
        options={[{ value: 'manual', label: 'Спостереження в полі' }, { value: 'provider', label: 'Дані метеосервісу' }, ...(required ? [] : [{ value: 'none' as const, label: 'Не фіксувати' }])]} />
      {weatherProviders.map((P) => <P field={field} at={at} onFill={onChange} />)}
      {value.source !== 'none' && (
        <div class="inline-fields">
          <TextInput label="Температура, °C" value={value.temp} onInput={(v) => set('temp', v)} inputMode="decimal" />
          <TextInput label="Вітер, м/с" value={value.wind} onInput={(v) => set('wind', v)} inputMode="decimal" />
          <TextInput label="Опади, мм" value={value.precip} onInput={(v) => set('precip', v)} inputMode="decimal" />
          <TextInput label="Вологість повітря, %" value={value.humidity} onInput={(v) => set('humidity', v)} inputMode="decimal" />
          <TextInput label="Опис" value={value.conditions} onInput={(v) => set('conditions', v)} placeholder="хмарно, ґрунт вологий…" />
        </div>
      )}
    </Card>
  );
}

