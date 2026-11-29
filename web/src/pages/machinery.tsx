// Техніка (ТЗ §5.9, §10.1): реєстр машин; стан з фактів; планове ТО окремо від виконаного;
// журнал несправностей, мотогодин і заправок; прив'язані операції. Несправність і мотогодини
// можна записати офлайн — вони підуть у чергу синхронізації.
import { useState } from 'preact/hooks';
import { errorMessage, fieldErrors, patch, post, useApi } from '../lib/api.js';
import { navigate } from '../lib/router.js';
import { enqueue, flush, listOutbox, discardItem } from '../lib/sync.js';
import { fmtDate, fmtDateTime, fmtNum, fromLocalInput, localDateTimeInput } from '../lib/format.js';
import { Alert, Badge, Button, Card, Empty, ErrorBox, KV, LinkButton, PageHead, Select, Sheet, Spinner, StaleNote, TextArea, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { PhotoInput } from '../components/photos.js';
import { FarmPicker, useFarm } from '../components/farm.js';
import { MACHINE_EVENT_TEXT, MACHINE_STATUS_TEXT, MACHINE_TYPES, PLAN_KIND_TEXT, machineTypeTitle, type MachineEventKind, type MachineStatus, type PlanKind } from '../../../shared/src/machinery.js';
import { OPERATION_TYPE_TEXT } from '../../../shared/src/domain.js';
import { uuid } from '../../../shared/src/ids.js';
import { QrSheet } from '../components/qr.js';
import { HistoryPanel } from '../components/history.js';

const STATUS_TONE: Record<MachineStatus, 'ok' | 'warn' | 'danger' | 'default'> = { ready: 'ok', maintenance_due: 'warn', broken: 'danger', retired: 'default' };
const DUE_TEXT = { overdue: 'прострочено', soon: 'скоро', ok: 'за планом' } as const;
const DUE_TONE = { overdue: 'danger', soon: 'warn', ok: 'info' } as const;
const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));

export function MachineryPage() {
  const { farmId, farms, setFarm } = useFarm();
  const { data, loading, error, reload, stale, at } = useApi<{ items: any[]; can_manage: boolean }>(farmId ? `/api/v1/farms/${farmId}/machinery` : null);
  const canManage = data?.can_manage;
  if (!farmId) return <Empty icon="tractor">Ви ще не належите до жодного господарства.</Empty>;
  return (
    <div>
      <PageHead title="Техніка" actions={canManage && <LinkButton href={`/machinery/new?farm=${farmId}`} variant="primary" icon="plus">Додати машину</LinkButton>}>
        <p class="muted">Стан машини визначається журналом: несправності, виконане й заплановане ТО, мотогодини. Планове ТО і виконане ТО — різні записи.</p>
      </PageHead>
      <FarmPicker farmId={farmId} farms={farms} onChange={setFarm} />
      <StaleNote stale={stale} at={at} />
      <ErrorBox error={error} onRetry={reload} />
      {loading ? <Spinner /> : !data?.items.length ? <Empty icon="tractor">Техніки ще не додано.</Empty> : (
        <div class="grid-2">
          {data.items.map((m) => (
            <Card title={<a href={`/machinery/${m.id}`}>{m.model}</a>} id={`m-${m.id}`} headingLevel={2}>
              <div class="row" style="gap:6px">
                <Badge tone={STATUS_TONE[m.status as MachineStatus]}>{MACHINE_STATUS_TEXT[m.status as MachineStatus]}</Badge>
                {m.open_faults > 0 && <Badge tone="warn">несправностей: {m.open_faults}</Badge>}
                {m.next_service && m.next_service.due !== 'ok' && <Badge tone={DUE_TONE[m.next_service.due as keyof typeof DUE_TONE]}>ТО {DUE_TEXT[m.next_service.due as keyof typeof DUE_TEXT]}</Badge>}
              </div>
              <KV items={[
                ['Тип', machineTypeTitle(m.type)],
                ['Номер', <span class="mono">{m.asset_code}</span>],
                ['Мотогодини', fmtNum(m.hours, 1)],
                ['Наступне ТО', m.next_service ? `${m.next_service.title}${m.next_service.due_date ? ` · до ${fmtDate(m.next_service.due_date)}` : ''}${m.next_service.due_hours !== null ? ` · ${fmtNum(m.next_service.due_hours, 1)} мотогод` : ''}` : 'не заплановано']
              ]} />
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

type SheetKind = MachineEventKind | 'plan' | 'edit' | null;

export function MachinePage({ id }: { id: string }) {
  const { data, loading, error, reload, stale, at } = useApi<any>(`/api/v1/machinery/${id}`);
  const [sheet, setSheet] = useState<SheetKind>(null);
  const [preset, setPreset] = useState<Record<string, any>>({});
  const [voiding, setVoiding] = useState<any | null>(null);
  const [cancelPlan, setCancelPlan] = useState<any | null>(null);
  const [qr, setQr] = useState(false);
  if (loading) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const m = data.machine;
  const open = (k: SheetKind, p: Record<string, any> = {}) => { setPreset(p); setSheet(k); };
  const retired = m.status === 'retired';
  return (
    <div>
      <PageHead title={m.model} back={{ href: `/machinery?farm=${m.farm_id}`, label: 'Техніка' }} actions={<div class="row">{data.can_manage && <Button icon="edit" onClick={() => open('edit')}>Змінити</Button>}<Button icon="qr" onClick={() => setQr(true)}>QR</Button></div>}>
        <p class="muted">{machineTypeTitle(m.type)} · <span class="mono">{m.asset_code}</span>{m.year ? ` · ${m.year} р.` : ''}</p>
      </PageHead>
      <StaleNote stale={stale} at={at} />
      <Card title="Стан" id="state">
        <p style="font-size:1.3em;margin:0 0 8px"><Badge tone={STATUS_TONE[data.state.status as MachineStatus]}>{data.state.status_text}</Badge> · <strong>{fmtNum(m.hours, 1)}</strong> мотогод</p>
        {data.state.reasons.length > 0 && <ul>{data.state.reasons.map((r: string) => <li>{r}</li>)}</ul>}
        {!retired && (
          <div class="row">
            <Button icon="clock" onClick={() => open('hours_reading')}>Мотогодини</Button>
            <Button icon="alert" onClick={() => open('fault')}>Повідомити про несправність</Button>
            <Button icon="drop" onClick={() => open('fuel')}>Заправка</Button>
            {data.can_manage && <Button icon="check" onClick={() => open('service_done')}>ТО виконано</Button>}
          </div>
        )}
        {retired && data.can_manage && <Button onClick={() => open('return_to_service')}>Повернути в експлуатацію</Button>}
      </Card>

      {data.open_faults.length > 0 && (
        <Card title="Відкриті несправності" id="faults">
          <ul class="list">
            {data.open_faults.map((f: any) => (
              <li class="row between" style="padding:8px 0;border-bottom:1px solid var(--border)">
                <span class="grow">
                  <Badge tone={f.severity === 'blocking' ? 'danger' : 'warn'}>{f.severity === 'blocking' ? 'робота неможлива' : 'можна працювати'}</Badge> {f.description}
                  <div class="small muted">{fmtDateTime(f.occurred_at)}{f.author_name ? ` · ${f.author_name}` : ''}{f.hours_reading !== null ? ` · ${fmtNum(f.hours_reading, 1)} мотогод` : ''}</div>
                </span>
                {data.can_manage && <Button small onClick={() => open('repair', { fault_id: f.id, fault: f.description })}>Усунено</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div class="grid-2">
        <Card title="Заплановане ТО" id="plans" actions={data.can_manage && !retired && <Button small icon="plus" onClick={() => open('plan')}>Запланувати</Button>}>
          {!data.plans.planned.length ? <p class="muted">Немає запланованого ТО.</p> : (
            <ul class="list">
              {data.plans.planned.map((p: any) => (
                <li style="padding:8px 0;border-bottom:1px solid var(--border)">
                  <div class="row between">
                    <strong>{p.title}</strong>
                    <Badge tone={DUE_TONE[p.due as keyof typeof DUE_TONE]}>{DUE_TEXT[p.due as keyof typeof DUE_TEXT]}</Badge>
                  </div>
                  <div class="small muted">{PLAN_KIND_TEXT[p.kind as PlanKind]}{p.due_date ? ` · до ${fmtDate(p.due_date)}` : ''}{p.due_hours !== null ? ` · ${fmtNum(p.due_hours, 1)} мотогод` : ''}</div>
                  {p.checklist?.length > 0 && <ul class="small">{p.checklist.map((c: string) => <li>{c}</li>)}</ul>}
                  {data.can_manage && (
                    <div class="row">
                      <Button small variant="primary" onClick={() => open('service_done', { plan_id: p.id, plan: p.title })}>Виконано</Button>
                      <Button small variant="ghost" onClick={() => setCancelPlan(p)}>Скасувати план</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Виконане ТО" id="done">
          {!data.plans.done.length && !data.events.some((e: any) => e.kind === 'service_done') ? <p class="muted">Записів про виконане ТО ще немає.</p> : (
            <ul class="list">
              {data.events.filter((e: any) => e.kind === 'service_done' && !e.voided_at).map((e: any) => (
                <li style="padding:8px 0;border-bottom:1px solid var(--border)">
                  <strong>{e.plan_title ?? 'ТО (позапланове)'}</strong> · {fmtDate(e.occurred_at)}{e.hours_reading !== null ? ` · ${fmtNum(e.hours_reading, 1)} мотогод` : ''}
                  <div class="small">{e.description}</div>
                  <div class="small muted">{e.performed_by_name ?? e.author_name}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card title="Журнал" id="journal">
        {!data.events.length ? <Empty icon="tractor">Записів ще немає.</Empty> : (
          <ul class="list">
            {data.events.map((e: any) => (
              <li style={`padding:8px 0;border-bottom:1px solid var(--border);${e.voided_at ? 'opacity:.65' : ''}`}>
                <div class="row between">
                  <span>
                    <strong>{MACHINE_EVENT_TEXT[e.kind as MachineEventKind]}</strong>
                    {e.kind === 'fault' && <> <Badge tone={e.repair_id ? 'ok' : e.severity === 'blocking' ? 'danger' : 'warn'}>{e.repair_id ? 'усунено' : e.severity === 'blocking' ? 'робота неможлива' : 'відкрита'}</Badge></>}
                    {e.voided_at && <> <Badge>недійсний</Badge></>}
                  </span>
                  <span class="small muted">{fmtDateTime(e.occurred_at)}</span>
                </div>
                <div class="small">
                  {e.hours_reading !== null && <span>{fmtNum(e.hours_reading, 1)} мотогод. </span>}
                  {e.fuel_value !== null && <span>{fmtNum(e.fuel_value, 1)} л{e.fuel_lot_code ? ` зі складу (${e.fuel_lot_code})` : ''}. </span>}
                  {e.description && <span>{e.description} </span>}
                  {e.field_id && <a href={`/fields/${e.field_id}?tab=operations`}>{e.field_name}: {OPERATION_TYPE_TEXT[e.operation_type as keyof typeof OPERATION_TYPE_TEXT] ?? e.operation_type}</a>}
                </div>
                <div class="small muted">{e.author_name}{e.downtime_hours !== null ? ` · простій ${fmtNum(e.downtime_hours, 1)} год` : ''}{e.voided_at ? ` · скасовано: ${e.voided_reason}` : ''}</div>
                {!e.voided_at && ['hours_reading', 'fault', 'fuel'].includes(e.kind) && !(e.kind === 'fault' && e.repair_id) && e.source !== 'operation' && (
                  <Button small variant="ghost" onClick={() => setVoiding(e)}>Помилковий запис</Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div class="grid-2">
        <Card title="Операції цією машиною" id="ops">
          {!data.operations.length ? <p class="muted">Операцій ще немає.</p> : (
            <ul class="list">
              {data.operations.map((o: any) => (
                <li style="padding:6px 0">
                  <a href={`/fields/${o.field_id}?tab=operations`}>{o.field_name}</a> · {OPERATION_TYPE_TEXT[o.type as keyof typeof OPERATION_TYPE_TEXT] ?? o.type} {o.kind === 'plan' ? '(план)' : ''}
                  <div class="small muted">{o.performed_from ? fmtDateTime(o.performed_from) : fmtDate(o.planned_date)} · {o.crop_name}, {o.season_year}{o.machine_hours?.worked ? ` · ${fmtNum(o.machine_hours.worked, 1)} мотогод` : ''}{o.operator_name ? ` · ${o.operator_name}` : ''}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Паспорт" id="passport">
          <KV items={[
            ['Робоча ширина', m.working_width_m ? `${fmtNum(m.working_width_m)} м` : '—'],
            ['Секцій', m.sections ?? '—'],
            ['Останнє ТО', fmtDate(m.last_service_at)],
            ['Пальне: цього року', `${fmtNum(data.fuel.this_year_l, 1)} л`],
            ['Пальне: усього', `${fmtNum(data.fuel.total_l, 1)} л`],
            ['Примітки', m.notes ?? '—']
          ]} />
        </Card>
      </div>

      {sheet && sheet !== 'plan' && sheet !== 'edit' && <EventSheet machine={m} kind={sheet} preset={preset} canManage={data.can_manage} onClose={() => setSheet(null)} onDone={() => { setSheet(null); reload(); }} />}
      {sheet === 'plan' && <PlanSheet machineId={m.id} onClose={() => setSheet(null)} onDone={() => { setSheet(null); reload(); }} />}
      {sheet === 'edit' && <EditSheet m={m} onClose={() => setSheet(null)} onDone={() => { setSheet(null); reload(); }} onRetire={() => open('retire')} />}
      <HistoryPanel type="machinery" id={m.id} />
      {qr && <QrSheet title={`${m.model} · ${m.asset_code}`} subtitle="Техніка: мотогодини, несправність, заправка" path={`/machinery/${m.id}`} onClose={() => setQr(false)} />}
      {voiding && <ReasonSheet title="Позначити запис недійсним" text="Запис лишиться в журналі з позначкою «недійсний» і причиною; у розрахунках не враховується." url={`/api/v1/machine-events/${voiding.id}/void`} onClose={() => setVoiding(null)} onDone={() => { setVoiding(null); reload(); }} />}
      {cancelPlan && <ReasonSheet title={`Скасувати план: ${cancelPlan.title}`} text="Скасований план зберігається в історії з причиною." url={`/api/v1/maintenance-plans/${cancelPlan.id}`} method="PATCH" extra={{ version: cancelPlan.version }} field="cancel_reason" onClose={() => setCancelPlan(null)} onDone={() => { setCancelPlan(null); reload(); }} />}
    </div>
  );
}

function EventSheet({ machine, kind, preset, canManage, onClose, onDone }: { machine: any; kind: MachineEventKind; preset: Record<string, any>; canManage: boolean; onClose: () => void; onDone: () => void }) {
  const [when, setWhen] = useState(localDateTimeInput());
  const [hours, setHours] = useState('');
  const [desc, setDesc] = useState('');
  const [severity, setSeverity] = useState<'minor' | 'blocking' | ''>('');
  const [fuel, setFuel] = useState('');
  const [fuelLot, setFuelLot] = useState('');
  const [downtime, setDowntime] = useState('');
  const [by, setBy] = useState('');
  const [photos, setPhotos] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const lots = useApi<{ items: any[] }>(kind === 'fuel' && canManage ? `/api/v1/farms/${machine.farm_id}/lots?category=fuel` : null);
  const titles: Record<MachineEventKind, string> = {
    hours_reading: 'Показник мотогодин', fault: 'Повідомити про несправність', repair: 'Несправність усунено', service_done: preset.plan ? `Виконано: ${preset.plan}` : 'ТО виконано',
    fuel: 'Заправка', retire: 'Списати машину', return_to_service: 'Повернути в експлуатацію'
  };
  // мотогодини й несправність — у черзі офлайн; решта — лише онлайн (зачіпає склад або плани)
  const offlineOk = kind === 'hours_reading' || kind === 'fault' || (kind === 'fuel' && !fuelLot);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    const payload: Record<string, unknown> = {
      id: uuid(), kind, occurred_at: fromLocalInput(when), hours_reading: num(hours), description: desc.trim() || null,
      severity: kind === 'fault' ? severity || null : null, fault_id: preset.fault_id ?? null, plan_id: preset.plan_id ?? null,
      fuel: kind === 'fuel' && num(fuel) ? { value: num(fuel), unit: 'l' } : null, fuel_lot_id: fuelLot || null,
      downtime_hours: num(downtime), performed_by_name: by.trim() || null, photo_ids: photos
    };
    try {
      if (offlineOk) {
        const item = await enqueue('machine.event', { ...payload, machinery_id: machine.id }, `${titles[kind]} — ${machine.model}`, { photoIds: photos });
        await flush();
        const left = (await listOutbox()).find((i) => i.client_event_id === item.client_event_id);
        if (left && (left.status === 'failed' || left.status === 'conflict')) {
          await discardItem(left.client_event_id);
          setErr(left.error ?? 'Сервер відхилив запис');
          return;
        }
        toast(left ? 'Немає мережі — запис збережено на пристрої й буде надіслано.' : 'Записано');
      } else {
        await post(`/api/v1/machinery/${machine.id}/events`, payload);
        toast('Записано');
      }
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
      setErrors(fieldErrors(e));
    } finally {
      setBusy(false);
    }
  };
  const valid =
    Boolean(when) &&
    (kind !== 'hours_reading' || num(hours) !== null) &&
    (kind !== 'fault' || (severity && desc.trim().length >= 3)) &&
    (!['repair', 'service_done', 'retire'].includes(kind) || desc.trim().length >= 3) &&
    (kind !== 'fuel' || Boolean(num(fuel)));
  return (
    <Sheet title={titles[kind]} onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      {kind === 'repair' && <p>Несправність: <strong>{preset.fault}</strong></p>}
      <div class="inline-fields">
        <TextInput label="Коли" type="datetime-local" value={when} onInput={setWhen} required error={errors.occurred_at} />
        <TextInput label="Мотогодини на лічильнику" value={hours} onInput={setHours} inputMode="decimal" required={kind === 'hours_reading'} error={errors.hours_reading} hint={`Останній показник: ${fmtNum(machine.hours, 1)}`} />
      </div>
      {kind === 'fault' && (
        <Select label="Чи можна працювати далі?" value={severity} onChange={(v) => setSeverity(v as 'minor' | 'blocking')} required placeholder="Оберіть" options={[{ value: 'minor', label: 'Так, але потрібен ремонт' }, { value: 'blocking', label: 'Ні — машина не може працювати' }]} />
      )}
      {kind === 'fuel' && (
        <div class="inline-fields">
          <TextInput label="Заправлено, л" value={fuel} onInput={setFuel} inputMode="decimal" required error={errors.fuel} />
          {canManage && <Select label="Зі складу (партія)" value={fuelLot} onChange={setFuelLot} placeholder="Не зі складу (АЗС тощо)" options={(lots.data?.items ?? []).filter((l) => l.balance_value > 0).map((l) => ({ value: l.id, label: `${l.lot_code} · залишок ${fmtNum(l.balance_value, 0)} л` }))} />}
        </div>
      )}
      {kind !== 'hours_reading' && kind !== 'fuel' && kind !== 'return_to_service' && (
        <TextArea label={kind === 'fault' ? 'Що сталося' : kind === 'retire' ? 'Підстава списання (акт)' : 'Що зроблено'} value={desc} onInput={setDesc} required error={errors.description}
          hint={kind === 'fault' ? 'Опишіть ознаки: звук, підтікання, що не працює. Інструкції з ремонту — лише за документацією виробника.' : undefined} />
      )}
      {(kind === 'repair' || kind === 'service_done') && (
        <div class="inline-fields">
          <TextInput label="Виконавець" value={by} onInput={setBy} />
          {kind === 'repair' && <TextInput label="Простій, год" value={downtime} onInput={setDowntime} inputMode="decimal" />}
        </div>
      )}
      {kind === 'fault' && <PhotoInput fieldId={null} value={photos} onChange={setPhotos} />}
      {offlineOk && <p class="small muted"><Icon name="cloudOff" size={16} /> Працює без мережі — запис надішлеться, щойно з’явиться зв’язок.</p>}
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={!valid} onClick={submit}>Записати</Button>
      </div>
    </Sheet>
  );
}

function PlanSheet({ machineId, onClose, onDone }: { machineId: string; onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<PlanKind>('service');
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [hours, setHours] = useState('');
  const [checklist, setChecklist] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Sheet title="Запланувати ТО" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <Select label="Вид" value={kind} onChange={(v) => setKind(v as PlanKind)} options={Object.entries(PLAN_KIND_TEXT).map(([value, label]) => ({ value, label }))} />
      <TextInput label="Назва" value={title} onInput={setTitle} required hint="Напр.: «ТО-2 (500 мотогод)»" />
      <div class="inline-fields">
        <TextInput label="До дати" type="date" value={date} onInput={setDate} />
        <TextInput label="Або до мотогодин" value={hours} onInput={setHours} inputMode="decimal" />
      </div>
      <p class="small muted">Строк — дата або мотогодини (що настане раніше). Це план; виконане ТО записується окремо, коли роботи зроблено.</p>
      <TextArea label="Перелік робіт (кожна з нового рядка)" value={checklist} onInput={setChecklist} />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={title.trim().length < 3 || (!date && !hours.trim())} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await post(`/api/v1/machinery/${machineId}/maintenance-plans`, { kind, title, due_date: date || null, due_hours: num(hours), checklist: checklist.split('\n').map((s) => s.trim()).filter(Boolean) });
            toast('ТО заплановано');
            onDone();
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}>Запланувати</Button>
      </div>
    </Sheet>
  );
}

function EditSheet({ m, onClose, onDone, onRetire }: { m: any; onClose: () => void; onDone: () => void; onRetire: () => void }) {
  const [model, setModel] = useState(m.model);
  const [code, setCode] = useState(m.asset_code);
  const [year, setYear] = useState(m.year ? String(m.year) : '');
  const [width, setWidth] = useState(m.working_width_m ? String(m.working_width_m) : '');
  const [sections, setSections] = useState(m.sections ? String(m.sections) : '');
  const [notes, setNotes] = useState(m.notes ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Sheet title="Картка машини" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label="Модель" value={model} onInput={setModel} required />
      <div class="inline-fields">
        <TextInput label="Внутрішній номер" value={code} onInput={setCode} required />
        <TextInput label="Рік випуску" value={year} onInput={setYear} inputMode="numeric" />
        <TextInput label="Робоча ширина, м" value={width} onInput={setWidth} inputMode="decimal" />
        <TextInput label="Секцій" value={sections} onInput={setSections} inputMode="numeric" />
      </div>
      <TextArea label="Примітки" value={notes} onInput={setNotes} />
      <p class="small muted">Мотогодини не редагуються в картці — лише показниками в журналі.</p>
      <div class="row between">
        {m.status !== 'retired' ? <Button variant="ghost" onClick={onRetire}>Списати машину</Button> : <span />}
        <div class="row">
          <Button onClick={onClose}>Скасувати</Button>
          <Button variant="primary" busy={busy} onClick={async () => {
            setBusy(true);
            setErr(null);
            try {
              await patch(`/api/v1/machinery/${m.id}`, { version: m.version, model, asset_code: code, year: num(year), working_width_m: num(width), sections: num(sections), notes: notes || null });
              toast('Збережено');
              onDone();
            } catch (e) {
              setErr(errorMessage(e));
            } finally {
              setBusy(false);
            }
          }}>Зберегти</Button>
        </div>
      </div>
    </Sheet>
  );
}

function ReasonSheet({ title, text, url, method = 'POST', extra = {}, field = 'reason', onClose, onDone }: { title: string; text: string; url: string; method?: 'POST' | 'PATCH'; extra?: Record<string, unknown>; field?: string; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Sheet title={title} onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <p>{text}</p>
      <TextArea label="Причина" value={reason} onInput={setReason} required />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={reason.trim().length < 3} onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const body = { ...extra, [field]: reason };
            if (method === 'PATCH') await patch(url, body);
            else await post(url, body);
            toast('Готово');
            onDone();
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}>Підтвердити</Button>
      </div>
    </Sheet>
  );
}

export function MachineFormPage() {
  const { farmId } = useFarm();
  const [type, setType] = useState('tractor');
  const [model, setModel] = useState('');
  const [code, setCode] = useState('');
  const [year, setYear] = useState('');
  const [hours, setHours] = useState('');
  const [width, setWidth] = useState('');
  const [sections, setSections] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async (ev: Event) => {
    ev.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ id: string }>(`/api/v1/farms/${farmId}/machinery`, { type, model, asset_code: code, year: num(year), hours: num(hours), working_width_m: num(width), sections: num(sections) });
      toast('Машину додано');
      navigate(`/machinery/${r.id}`);
    } catch (e) {
      setErr(errorMessage(e));
      setErrors(fieldErrors(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="narrow">
      <PageHead title="Нова машина" back={{ href: `/machinery?farm=${farmId}`, label: 'Техніка' }} />
      <form onSubmit={submit} noValidate>
        {err && <Alert tone="danger" title="Не збережено">{err}</Alert>}
        <Card title="Паспорт" id="new-machine">
          <Select label="Тип" value={type} onChange={setType} options={MACHINE_TYPES.map((t) => ({ value: t.id, label: t.title }))} />
          <TextInput label="Модель" value={model} onInput={setModel} required error={errors.model} />
          <div class="inline-fields">
            <TextInput label="Внутрішній номер" value={code} onInput={setCode} required error={errors.asset_code} />
            <TextInput label="Рік випуску" value={year} onInput={setYear} inputMode="numeric" error={errors.year} />
            <TextInput label="Мотогодини зараз" value={hours} onInput={setHours} inputMode="decimal" hint="Стане першим показником у журналі" />
          </div>
          {['seeder', 'sprayer', 'spreader', 'cultivator'].includes(type) && (
            <div class="inline-fields">
              <TextInput label="Робоча ширина, м" value={width} onInput={setWidth} inputMode="decimal" />
              <TextInput label="Секцій" value={sections} onInput={setSections} inputMode="numeric" />
            </div>
          )}
        </Card>
        <div class="row end">
          <LinkButton href={`/machinery?farm=${farmId}`}>Скасувати</LinkButton>
          <Button type="submit" variant="primary" busy={busy} disabled={model.trim().length < 2 || !code.trim()}>Додати</Button>
        </div>
      </form>
    </div>
  );
}
