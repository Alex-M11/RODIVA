// Картка поля (ТЗ §4 «Поле →»): паспорт, культура й план, операції, спостереження, агрокалендар,
// урожай, захист рослин, історія, звіт. Модулі V2 додають свої вкладки через registerFieldTab.
import type { ComponentChildren, FunctionComponent } from 'preact';
import { useState } from 'preact/hooks';
import { errorMessage, post, useApi } from '../lib/api.js';
import { setQuery, useLocation } from '../lib/router.js';
import { isStaffRole } from '../lib/session.js';
import { fmtDate, fmtDateTime, fmtHa, fmtQty, fmtRange, fmtRelative } from '../lib/format.js';
import { FieldsMap, MAP_COLORS, PointPicker, type MapFeature } from '../components/map.js';
import { routeUrl } from '../lib/maps.js';
import { PREVIEW } from '../lib/standalone.js';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, KV, LinkButton, PageHead, Select, Sheet, SourceButton, Spinner, StaleNote, TabPanel, Tabs, TextArea, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { ServerPhotos } from '../components/photos.js';
import { COMPLIANCE_TEXT } from '../../../shared/src/protection.js';
import { AREA_SOURCE_TEXT, CYCLE_STATUS_TEXT, IPM_PRINCIPLES, IPM_SOURCES, OPERATION_TYPE_TEXT, PESTICIDE_PROHIBITION, PRIVACY_TEXT, SOIL_STATUS_TEXT } from '../../../shared/src/domain.js';
import { EVENT_TYPE_TEXT } from '../../../shared/src/agrocalendar.js';
import { bbchTitle } from '../../../shared/src/bbch.js';
import { OBS_CATEGORIES, VERIFICATION_STATUS_TEXT } from '../../../shared/src/observations.js';
import { addDays, todayIso } from '../../../shared/src/dates.js';
import { CycleCard } from './cycle.js';
import { enqueue } from '../lib/sync.js';
import { uuid } from '../../../shared/src/ids.js';
import { QrSheet } from '../components/qr.js';
import { HistoryPanel } from '../components/history.js';
import { ConsultantLink } from './consultant.js';

export interface FieldTabProps {
  field: any;
  cycles: any[];
  current: any | null;
  reload: () => void;
}

export interface FieldTabDef {
  id: string;
  label: string;
  order: number;
  component: FunctionComponent<FieldTabProps>;
}

const extraTabs: FieldTabDef[] = [];
export function registerFieldTab(t: FieldTabDef): void {
  if (!extraTabs.some((x) => x.id === t.id)) extraTabs.push(t);
}

export function FieldDetailPage({ id }: { id: string }) {
  const loc = useLocation();
  const [qr, setQr] = useState(false);
  const { data, error, loading, stale, at, reload } = useApi<{ field: any; cycles: any[]; soil_tests: any[]; zones: any[]; assignments: any[] }>(`/api/v1/fields/${id}`);
  if (loading && !data) return <Spinner />;
  if (error || !data) return <ErrorBox error={error} onRetry={reload} />;
  const { field, cycles } = data;
  const current = cycles.find((c) => c.status !== 'archived') ?? null;
  const baseTabs: Array<{ id: string; label: string; order: number }> = [
    { id: 'overview', label: 'Паспорт', order: 10 },
    { id: 'cycle', label: 'Культура і план', order: 20 },
    { id: 'operations', label: 'Операції', order: 30 },
    { id: 'observations', label: 'Спостереження', order: 40 },
    { id: 'calendar', label: 'Агрокалендар', order: 50 },
    { id: 'protection', label: 'Захист рослин', order: 70 },
    { id: 'harvest', label: 'Урожай', order: 80 },
    { id: 'history', label: 'Історія', order: 100 }
  ];
  const tabs = [...baseTabs, ...extraTabs.map((t) => ({ id: t.id, label: t.label, order: t.order }))].sort((a, b) => a.order - b.order);
  const tab = tabs.some((t) => t.id === loc.query.get('tab')) ? loc.query.get('tab')! : 'overview';
  const extra = extraTabs.find((t) => t.id === tab);
  const props: FieldTabProps = { field, cycles, current, reload };
  return (
    <div>
      <PageHead
        title={field.name}
        back={{ href: '/fields', label: 'Поля' }}
        actions={<>
          {field.permissions.can_record && <LinkButton href={`/observations/new?field_id=${field.id}`} variant="primary" icon="plus">Спостереження</LinkButton>}
          {field.permissions.can_manage && <LinkButton href={`/fields/${field.id}/edit`} icon="edit">Межі й паспорт</LinkButton>}
          {field.centroid && !PREVIEW && (
            <a class="btn" href={routeUrl(field.centroid.lat, field.centroid.lon)} target="_blank" rel="noopener noreferrer external" aria-label="Маршрут до поля в Google Maps (відкриється в новому вікні)"><Icon name="route" />Маршрут</a>
          )}
          <Button icon="qr" onClick={() => setQr(true)}>QR</Button>
          <ConsultantLink fieldId={field.id} />
        </>}
      >
        <p class="muted">
          {fmtHa(field.area_ha)} ({AREA_SOURCE_TEXT[field.area_source]}) · {field.farm_name}
          {current && <> · {current.crop_name}{current.variety_name ? ` «${current.variety_name}»` : ''} ({CYCLE_STATUS_TEXT[current.status]})</>}
          {field.archived_at && <> · <Badge>в архіві</Badge></>}
        </p>
      </PageHead>
      <StaleNote stale={stale} at={at} />
      <Tabs label="Розділи поля" tabs={tabs} active={tab} onChange={(t) => setQuery('tab', t)} />
      {qr && <QrSheet title={field.name} subtitle={`Поле · ${field.farm_name}`} path={`/fields/${field.id}`} onClose={() => setQr(false)} />}
      <TabPanel id={tab}>
        {tab === 'overview' && <Overview data={data} reload={reload} />}
        {tab === 'cycle' && <CycleCard field={field} cycles={cycles} current={current} reload={reload} />}
        {tab === 'operations' && <OperationsTab field={field} current={current} />}
        {tab === 'observations' && <ObservationsTab field={field} />}
        {tab === 'calendar' && <CalendarTab field={field} current={current} />}
        {tab === 'protection' && <ProtectionTab field={field} current={current} />}
        {tab === 'harvest' && <HarvestTab field={field} current={current} cycles={cycles} />}
        {tab === 'history' && <HistoryPanel type="field" id={field.id} title="Повна історія змін поля" />}
        {extra && <extra.component {...props} />}
      </TabPanel>
    </div>
  );
}

/** Сівозміна: культури поля за роками з попередником і урожайністю (з записів RODIVA). */
function RotationCard({ cycles }: { cycles: any[] }) {
  const rows = cycles.filter((c) => c.status !== 'archived');
  if (!rows.length) return null;
  return (
    <Card title="Сівозміна" id="rotation">
      <div class="table-wrap" role="region" aria-label="Сівозміна поля за роками" tabIndex={0}>
        <table>
          <thead><tr><th scope="col">Сезон</th><th scope="col">Культура</th><th scope="col">Попередник</th><th scope="col">Стан</th><th scope="col">Урожайність</th></tr></thead>
          <tbody>
            {rows.map((c, i) => {
              const prev = rows[i + 1];
              const repeat = prev && prev.crop_id === c.crop_id;
              return (
                <tr>
                  <th scope="row">{c.season_year}</th>
                  <td>{c.crop_name}{c.variety_name ? ` «${c.variety_name}»` : ''}{repeat && <> <Badge tone="warn" title="Та сама культура, що й попереднього сезону">повторно</Badge></>}</td>
                  <td>{c.predecessor_name ?? (c.predecessor_status === 'unknown' ? 'невідомо' : '—')}</td>
                  <td>{CYCLE_STATUS_TEXT[c.status as keyof typeof CYCLE_STATUS_TEXT] ?? c.status}</td>
                  <td>{c.yield_t_ha != null ? `${(Math.round(Number(c.yield_t_ha) * 100) / 100).toLocaleString('uk-UA')} т/га` : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Overview({ data, reload }: { data: { field: any; cycles: any[]; soil_tests: any[]; zones: any[]; assignments: any[] }; reload: () => void }) {
  const { field, soil_tests, zones, assignments } = data;
  const [soilSheet, setSoilSheet] = useState(false);
  const [zoneSheet, setZoneSheet] = useState(false);
  const [assignSheet, setAssignSheet] = useState(false);
  const features: MapFeature[] = [
    { id: field.id, name: field.name, boundary: field.boundary, color: MAP_COLORS.field },
    ...zones.map((z) => ({ id: z.id, name: ZONE_TEXT[z.kind] ?? z.kind, boundary: z.geometry.type === 'Polygon' ? z.geometry : null, point: z.geometry.type === 'Point' ? z.geometry.coordinates : null, color: MAP_COLORS.zone, label: z.note ?? '' }))
  ];
  const markUnknown = async () => {
    try {
      await post(`/api/v1/fields/${field.id}/soil-unknown`);
      toast('Позначено: дані про ґрунт відсутні');
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  return (
    <div>
      <div class="grid-2">
        <Card title="Паспорт поля" id="passport">
          <KV items={[
            ['Площа', <>{fmtHa(field.area_ha)} <span class="muted">({AREA_SOURCE_TEXT[field.area_source]})</span></>],
            ...(field.area_source === 'manual' ? [['Причина ручної площі', field.area_manual_reason] as [string, string]] : []),
            ...(field.geometry_area_ha && field.area_source === 'manual' ? [['Площа за межами', fmtHa(field.geometry_area_ha)] as [string, string]] : []),
            ['Джерело геометрії', field.geometry_source === 'gps' ? `GPS${field.geometry_accuracy_m ? ` (±${field.geometry_accuracy_m} м)` : ''}` : field.geometry_source === 'demo' ? 'демо (умовні межі)' : field.geometry_source === 'import' ? 'імпорт' : field.geometry_source ? 'намальовано на карті' : '—'],
            ['Система координат', field.crs],
            ['Межі оновлено', field.geometry_updated_at ? fmtDateTime(field.geometry_updated_at) : '—'],
            ['Тип ґрунту', field.soil_type ?? 'невідомо'],
            ...('cadastral_number' in field ? [['Кадастровий номер', field.cadastral_number
              ? <><span class="mono">{field.cadastral_number}</span> <Button small variant="ghost" icon="copy" aria-label="Скопіювати кадастровий номер" onClick={() => void navigator.clipboard?.writeText(field.cadastral_number).then(() => toast('Скопійовано'), () => undefined)}>Копіювати</Button></>
              : <span class="muted">не вказано</span>] as [string, ComponentChildren]] : []),
            ['Дані ґрунту', SOIL_STATUS_TEXT[field.soil_status]],
            ['Приватність', PRIVACY_TEXT[field.privacy_level as keyof typeof PRIVACY_TEXT]]
          ]} />
        </Card>
        <Card title="Карта поля" id="field-map">
          {field.boundary ? <FieldsMap features={features} label={`Карта поля ${field.name} з проблемними зонами`} /> : <Empty icon="map">Межі не намальовано (площа введена вручну).</Empty>}
          {field.permissions.can_record && <Button small icon="flag" onClick={() => setZoneSheet(true)} style="margin-top:8px">Позначити проблемну зону</Button>}
        </Card>
      </div>

      <Card title="Ґрунт" id="soil" actions={field.permissions.can_record && <Button small icon="plus" onClick={() => setSoilSheet(true)}>Аналіз ґрунту</Button>}>
        {!soil_tests.length ? (
          <div>
            <p>Аналізів ґрунту немає. Система не підставляє вигаданих значень — показує «невідомо».</p>
            {field.soil_unknown_marked_at ? <p class="small muted">Позначено «дані відсутні» {fmtDate(field.soil_unknown_marked_at)}.</p>
              : field.permissions.can_record && <Button small onClick={markUnknown}>Позначити «дані відсутні»</Button>}
          </div>
        ) : (
          <ul class="list">
            {soil_tests.map((s) => (
              <li style="padding:10px 0">
                <strong>{fmtDate(s.sampled_at)}</strong> · {s.is_simulated ? <Badge tone="warn">навчальний профіль</Badge> : (s.lab ?? s.source)}
                <div class="small">{s.metrics.map((m: any) => `${m.name}: ${m.value} ${UNIT_TEXT[m.unit] ?? m.unit} (${m.method})`).join('; ')}</div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <RotationCard cycles={data.cycles} />

      {zones.length > 0 && (
        <Card title="Проблемні зони" id="zones">
          <ul class="list">{zones.map((z) => <li style="padding:8px 0"><strong>{ZONE_TEXT[z.kind] ?? z.kind}</strong>{z.note ? ` — ${z.note}` : ''} <span class="small muted">({fmtDate(z.created_at)})</span></li>)}</ul>
        </Card>
      )}

      {field.permissions.can_assign && (
        <Card title="Призначені студенти" id="assign" actions={<Button small icon="plus" onClick={() => setAssignSheet(true)}>Призначити</Button>}>
          {!assignments.length ? <p class="muted">Нікого не призначено.</p> : (
            <ul class="list">{assignments.map((a) => <li class="row between" style="padding:8px 0"><span>{a.display_name}</span><Button small variant="ghost" onClick={async () => { try { await (await import('../lib/api.js')).del(`/api/v1/fields/${field.id}/assignments/${a.id}`); reload(); } catch (e) { toast(errorMessage(e), 'error'); } }}>Зняти</Button></li>)}</ul>
          )}
        </Card>
      )}

      {soilSheet && <SoilSheet field={field} onClose={() => setSoilSheet(false)} onDone={reload} />}
      {zoneSheet && <ZoneSheet field={field} onClose={() => setZoneSheet(false)} onDone={reload} />}
      {assignSheet && <AssignSheet field={field} onClose={() => setAssignSheet(false)} onDone={reload} />}
    </div>
  );
}

const ZONE_TEXT: Record<string, string> = {
  waterlogging: 'Перезволоження', compaction: 'Ущільнення', erosion: 'Ерозія', stones: 'Каміння', ruts: 'Колії', nonstandard: 'Нестандартна ділянка', other: 'Інше'
};
const UNIT_TEXT: Record<string, string> = { ph: '', pct: '%', kg_ha: 'кг/га', mg_kg: 'мг/кг', cmol_kg: 'смоль/кг', g_cm3: 'г/см³' };

function SoilSheet({ field, onClose, onDone }: { field: any; onClose: () => void; onDone: () => void }) {
  const [sampled, setSampled] = useState(todayIso());
  const [lab, setLab] = useState('');
  const [simulated, setSimulated] = useState(false);
  const [rows, setRows] = useState([{ name: 'pH', value: '', unit: 'ph', method: '' }]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await post(`/api/v1/fields/${field.id}/soil-tests`, {
        sampled_at: sampled, lab: lab || undefined, is_simulated: simulated,
        metrics: rows.filter((r) => r.value !== '').map((r) => ({ ...r, value: Number(r.value.replace(',', '.')) }))
      });
      toast('Аналіз ґрунту додано');
      onDone();
      onClose();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="Аналіз ґрунту" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label="Дата відбору" type="date" value={sampled} onInput={setSampled} required />
      <TextInput label="Лабораторія / джерело" value={lab} onInput={setLab} hint="Обов’язково, якщо це не навчальний профіль" />
      <Checkbox checked={simulated} onChange={setSimulated} label="Навчальний (симуляційний) профіль" hint="Буде позначено як симуляція, не як факт" />
      <fieldset>
        <legend>Показники (кожен — з одиницею й методикою)</legend>
        {rows.map((r, i) => (
          <div class="inline-fields">
            <TextInput label="Показник" value={r.name} onInput={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, name: v } : x)))} />
            <TextInput label="Значення" value={r.value} inputMode="decimal" onInput={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, value: v } : x)))} />
            <Select label="Одиниця" value={r.unit} onChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, unit: v } : x)))}
              options={[{ value: 'ph', label: 'pH' }, { value: 'pct', label: '%' }, { value: 'mg_kg', label: 'мг/кг' }, { value: 'kg_ha', label: 'кг/га' }, { value: 'cmol_kg', label: 'смоль/кг' }, { value: 'g_cm3', label: 'г/см³' }]} />
            <TextInput label="Методика" value={r.method} onInput={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, method: v } : x)))} />
          </div>
        ))}
        <Button small icon="plus" onClick={() => setRows([...rows, { name: '', value: '', unit: 'pct', method: '' }])}>Ще показник</Button>
      </fieldset>
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} onClick={submit}>Зберегти</Button>
      </div>
    </Sheet>
  );
}

function ZoneSheet({ field, onClose, onDone }: { field: any; onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState('waterlogging');
  const [note, setNote] = useState('');
  const [pt, setPt] = useState<[number, number] | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!pt) {
      toast('Позначте точку на карті', 'error');
      return;
    }
    setBusy(true);
    await enqueue('zone.create', { id: uuid(), field_id: field.id, kind, note: note || undefined, geometry: { type: 'Point', coordinates: pt } }, `Проблемна зона: ${ZONE_TEXT[kind]} (${field.name})`, { fieldId: field.id });
    setBusy(false);
    toast('Зону збережено (буде надіслано при з’єднанні)');
    onDone();
    onClose();
  };
  return (
    <Sheet title="Проблемна зона" onClose={onClose}>
      <Select label="Тип" value={kind} onChange={setKind} options={Object.entries(ZONE_TEXT).map(([value, label]) => ({ value, label }))} />
      <p class="hint">Торкніться карти, щоб позначити місце.</p>
      <PointPicker value={pt} onChange={setPt} context={field.boundary} />
      <TextArea label="Примітка" value={note} onInput={setNote} />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} onClick={submit}>Зберегти</Button>
      </div>
    </Sheet>
  );
}

function AssignSheet({ field, onClose, onDone }: { field: any; onClose: () => void; onDone: () => void }) {
  const people = useApi<{ students: any[] }>(`/api/v1/farms/${field.farm_id}/people`);
  const [uid, setUid] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Sheet title="Призначити поле студенту" onClose={onClose}>
      {people.loading ? <Spinner /> : (
        <Select label="Студент" value={uid} onChange={setUid} placeholder="Оберіть студента" options={(people.data?.students ?? []).map((s) => ({ value: s.id, label: `${s.display_name}${s.group_name ? ` (${s.group_name})` : ''}` }))} />
      )}
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={!uid} onClick={async () => {
          setBusy(true);
          try {
            await post(`/api/v1/fields/${field.id}/assignments`, { user_id: uid });
            toast('Поле призначено');
            onDone();
            onClose();
          } catch (e) {
            toast(errorMessage(e), 'error');
          } finally {
            setBusy(false);
          }
        }}>Призначити</Button>
      </div>
    </Sheet>
  );
}

export function factSummary(o: any): string {
  const p = o.params ?? {};
  switch (o.type) {
    case 'sowing':
      return `Норма ${fmtQty(p.seeding_rate)}; глибина ${p.depth_avg_cm ?? '—'} см (середня з ${p.depth_points?.length ?? 0} точок)`;
    case 'emergence_check':
      return `${p.plants_m2 ?? '—'} рослин/м²${p.field_germination_pct !== undefined ? `; польова схожість ${p.field_germination_pct} %` : ''}; ${p.uniformity === 'uniform' ? 'рівномірно' : p.uniformity === 'uneven' ? 'нерівномірно' : 'дуже нерівномірно'}`;
    case 'protection':
      return `${p.product_name ?? p.registry_snapshot?.name ?? 'препарат'} — об’єкт: ${p.target ?? p.treatment?.target ?? '—'}`;
    case 'fertilizing':
      return `${p.product_name} — ${fmtQty(p.rate)}`;
    case 'tillage':
      return `${p.kind}${p.depth ? `, ${fmtQty(p.depth)}` : ''}`;
    case 'irrigation':
      return `${fmtQty(p.amount)}`;
    default:
      return p.description ?? '';
  }
}

function OperationsTab({ field, current }: { field: any; current: any | null }) {
  const cyc = useApi<{ plans: any[]; facts: any[] }>(current ? `/api/v1/cycles/${current.id}` : null);
  const [verify, setVerify] = useState<any>(null);
  if (!current) return <Empty icon="sprout">Спершу вкажіть культуру на сезон (вкладка «Культура і план»).</Empty>;
  if (cyc.loading) return <Spinner />;
  const staff = isStaffRole();
  return (
    <div>
      {field.permissions.can_record && current.status !== 'harvested' && (
        <Card title="Записати операцію (факт)" id="new-fact">
          <div class="row">
            {current.status === 'planned' && <LinkButton href={`/cycles/${current.id}/fact/sowing`} variant="primary" icon="sprout">Посів</LinkButton>}
            {current.status === 'sown' && <LinkButton href={`/cycles/${current.id}/fact/emergence_check`} icon="eye">Контроль сходів</LinkButton>}
            {current.status === 'sown' && <LinkButton href={`/cycles/${current.id}/fact/protection`} icon="shield">Обробка ЗЗР</LinkButton>}
            <LinkButton href={`/cycles/${current.id}/fact/fertilizing`} icon="drop">Добрива</LinkButton>
            <LinkButton href={`/cycles/${current.id}/fact/tillage`} icon="tractor">Обробіток ґрунту</LinkButton>
            <LinkButton href={`/cycles/${current.id}/fact/other`} icon="edit">Інша</LinkButton>
          </div>
          <p class="small muted" style="margin-top:8px">Факт — незмінний запис польової події. Помилку виправляють новим записом-виправленням; історія зберігається.</p>
        </Card>
      )}
      <Card title="Журнал операцій" id="facts">
        {!cyc.data?.facts.length ? <p class="muted">Фактів ще немає.</p> : (
          <ul class="list">
            {cyc.data.facts.map((o) => (
              <li style="padding:12px 0" class={o.superseded ? 'muted' : ''}>
                <div class="row between">
                  <strong>{OPERATION_TYPE_TEXT[o.type as keyof typeof OPERATION_TYPE_TEXT]}</strong>
                  <span class="row">
                    {o.superseded && <Badge>замінено виправленням</Badge>}
                    {o.supersedes_id && <Badge tone="info">виправлення</Badge>}
                    <Badge tone={o.status === 'confirmed' ? 'ok' : o.status === 'rejected' ? 'danger' : 'default'}>{o.status === 'recorded' ? 'записано' : o.status === 'confirmed' ? 'підтверджено' : 'відхилено'}</Badge>
                  </span>
                </div>
                <div class="small">{fmtDateTime(o.performed_from)} · {o.author_name}{o.operator_name ? ` · оператор: ${o.operator_name}` : ''}{o.machinery_model ? ` · ${o.machinery_model}` : ''}</div>
                <div>{factSummary(o)}</div>
                {o.weather && <div class="small muted">Погода: {o.weather.summary ?? '—'} ({o.weather.source === 'manual' ? 'спостереження' : o.weather.source === 'provider' ? 'метеосервіс' : 'не зафіксовано'})</div>}
                {o.lot_code && <div class="small muted">Партія: {o.lot_name} ({o.lot_code})</div>}
                {o.problems?.length > 0 && <div class="small">Проблеми: {o.problems.map((p: any) => p.note).join('; ')}</div>}
                {o.official_doc_ref && <div class="small">Документ: {o.official_doc_ref}</div>}
                {o.verify_note && <div class="small">Коментар перевірки: {o.verify_note}</div>}
                <ServerPhotos ids={o.photo_ids} />
                <div class="row" style="margin-top:6px">
                  {staff && o.status === 'recorded' && <Button small onClick={() => setVerify(o)}>Перевірити</Button>}
                  {!o.superseded && field.permissions.can_record && current.status !== 'harvested' && <LinkButton small href={`/cycles/${current.id}/fact/${o.type}?correct=${o.id}`}>Виправити</LinkButton>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {verify && <VerifySheet title="Перевірка запису" url={`/api/v1/operations/${verify.id}/verify`} onClose={() => setVerify(null)} onDone={cyc.reload} />}
    </div>
  );
}

export function VerifySheet({ title, url, onClose, onDone, extra, children }: { title: string; url: string; onClose: () => void; onDone: () => void; extra?: Record<string, unknown>; children?: ComponentChildren }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const act = async (status: 'confirmed' | 'rejected') => {
    setBusy(true);
    setErr(null);
    try {
      await post(url, { status, note: note || undefined, ...(extra ?? {}) });
      toast(status === 'confirmed' ? 'Підтверджено' : 'Відхилено');
      onDone();
      onClose();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={title} onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      {children}
      <TextArea label="Коментар" value={note} onInput={setNote} hint="Для відхилення коментар обов’язковий" />
      <div class="row end">
        <Button variant="danger" busy={busy} onClick={() => act('rejected')}>Відхилити</Button>
        <Button variant="primary" busy={busy} onClick={() => act('confirmed')}>Підтвердити</Button>
      </div>
    </Sheet>
  );
}

function ObservationsTab({ field }: { field: any }) {
  const { data, loading, error, reload } = useApi<{ items: any[] }>(`/api/v1/fields/${field.id}/observations`);
  return (
    <Card title="Спостереження" id="obs" actions={field.permissions.can_record && <LinkButton small href={`/observations/new?field_id=${field.id}`} icon="plus">Нове</LinkButton>}>
      <ErrorBox error={error} onRetry={reload} />
      {loading ? <Spinner /> : !data?.items.length ? <Empty icon="eye">Спостережень ще немає.</Empty> : (
        <ul class="list">
          {data.items.map((o) => (
            <li>
              <a class="row-link" href={`/observations/${o.id}`}>
                <Icon name={o.category === 'pest' ? 'bug' : o.category === 'weed' ? 'leaf' : 'eye'} />
                <span class="grow">
                  <span class="title">{OBS_CATEGORIES.find((c) => c.id === o.category)?.title ?? o.category}</span> — {o.description.slice(0, 90)}{o.description.length > 90 ? '…' : ''}
                  <br /><span class="small muted">{fmtDateTime(o.observed_at)} · {o.author_name}{o.bbch !== null ? ` · ${bbchTitle(o.bbch)}` : ''}</span>
                  <span class="badges">
                    <Badge tone={o.status === 'confirmed' ? 'ok' : o.status === 'rejected' ? 'danger' : o.status === 'needs_review' ? 'warn' : 'default'}>{VERIFICATION_STATUS_TEXT[o.status]}</Badge>
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function CalendarTab({ field, current }: { field: any; current: any | null }) {
  const cal = useApi<{ cycle: any; crop_reference: any; events: any[] }>(current?.sowing_date ? `/api/v1/crop-cycles/${current.id}/calendar` : null);
  const settings = useApi<{ settings: any; version: number }>('/api/v1/me/notification-settings');
  const [showAll, setShowAll] = useState(false);
  if (!current) return <Empty icon="calendar">Культуру не вказано.</Empty>;
  if (!current.sowing_date) return <Empty icon="calendar">Агрокалендар з’явиться після фіксації факту посіву.</Empty>;
  if (cal.loading) return <Spinner />;
  if (!cal.data) return <ErrorBox error={cal.error} onRetry={cal.reload} />;
  const { cycle, crop_reference: ref, events } = cal.data;
  const today = todayIso();
  const soon = addDays(today, 3);
  const horizon = addDays(today, 35);
  const keyTypes = ['harvest_window', 'harvest_approach_14', 'vegetation_resume'];
  const visibleEvents = showAll ? events : events.filter((e) => e.planned_from <= horizon || keyTypes.includes(e.type));
  const hiddenCount = events.length - visibleEvents.length;
  const muted = settings.data?.settings.mutedFieldIds?.includes(field.id) ?? false;
  const toggleMute = async () => {
    if (!settings.data) return;
    const s = settings.data.settings;
    const ids = muted ? s.mutedFieldIds.filter((x: string) => x !== field.id) : [...s.mutedFieldIds, field.id];
    try {
      await (await import('../lib/api.js')).put('/api/v1/me/notification-settings', { version: settings.data.version, settings: { ...s, mutedFieldIds: ids } });
      toast(muted ? 'Сповіщення для поля ввімкнено' : 'Сповіщення для поля вимкнено. Події залишаються в календарі.');
      settings.reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  return (
    <div>
      <Card title="Вікно збору" id="harvest-window">
        {cycle.harvest_from ? (
          <>
            <p style="font-size:1.15em">
              Посів {(cycle.crop_name_genitive ?? cycle.crop_name).toLowerCase()} на полі {field.name} відбувся <strong>{fmtDate(cycle.sowing_date)}</strong>. Орієнтовний період збору — <strong>{fmtRange(cycle.harvest_from, cycle.harvest_to)}</strong> <Badge tone="forecast">прогноз</Badge>
            </p>
            <p class="small muted">{cycle.harvest_note} Метод: {cycle.harvest_method === 'gdd' ? 'сума ефективних температур (GDD)' : 'тривалість вегетації'}. Остаточне рішення про початок збору приймає агроном.</p>
          </>
        ) : <Alert tone="info">Вікно збору не розраховано: у довіднику немає перевірених даних про тривалість вегетації ({ref?.review_note ?? 'культура/сорт'}).</Alert>}
        {ref && (
          <p class="small">
            Довідник культури: {ref.status === 'draft' ? <Badge tone="warn">чернетка — потребує погодження агрономом</Badge> : <Badge tone="ok">{ref.status}</Badge>} версія {ref.version}
            {' '}<SourceButton title={ref.source_title} url={ref.source_url} checkedAt={ref.checked_at} version={ref.version} note={ref.review_note} />
          </p>
        )}
      </Card>
      <Card title="Події агрокалендаря" id="events" actions={<>
        <Button small variant={muted ? 'primary' : 'default'} icon="bell" onClick={toggleMute}>{muted ? 'Увімкнути сповіщення поля' : 'Не сповіщати про це поле'}</Button>
        <a class="btn small" href="/api/v1/me/calendar.ics" download rel="external"><Icon name="download" />.ics</a>
      </>}>
        <ul class="timeline">
          {visibleEvents.map((e) => (
            <li class={`${e.status === 'done' ? 'done' : ''} ${e.is_forecast ? 'forecast' : ''} ${e.status === 'cancelled' ? 'cancelled' : ''}`}>
              <div class="row between">
                <strong>{EVENT_TYPE_TEXT[e.type as keyof typeof EVENT_TYPE_TEXT] ?? e.type}</strong>
                <span class="row">
                  {e.is_forecast && <Badge tone="forecast">прогноз</Badge>}
                  {e.status === 'done' && <Badge tone="ok">виконано</Badge>}
                  {e.status === 'cancelled' && <Badge>скасовано</Badge>}
                  {e.my_notifications?.some((n: any) => n.status === 'suppressed') && <Badge title="Подія лишається в календарі, але нагадування вимкнене вашими налаштуваннями">без нагадування</Badge>}
                </span>
              </div>
              <div class="small">{e.planned_from === e.planned_to ? fmtDate(e.planned_from) : fmtRange(e.planned_from, e.planned_to)} · {e.method === 'fact' ? 'факт' : e.method === 'gdd' ? 'за GDD' : e.method === 'days' ? 'за тривалістю' : 'за інтервалом'}</div>
              {e.note && <div class="small muted">{e.note}</div>}
              {e.status === 'scheduled' && field.permissions.can_record && e.type !== 'emergence_expected' && !e.type.startsWith('harvest_approach') && e.planned_from <= soon && (
                <Button small variant="ghost" onClick={async () => { try { await post(`/api/v1/calendar-events/${e.id}/done`); cal.reload(); } catch (er) { toast(errorMessage(er), 'error'); } }}>Позначити виконаним</Button>
              )}
            </li>
          ))}
        </ul>
        {hiddenCount > 0 && (
          <Button small onClick={() => setShowAll(true)}>Показати всі події ({hiddenCount} пізніших, зокрема вікно збору)</Button>
        )}
      </Card>
    </div>
  );
}

function ProtectionTab({ field, current }: { field: any; current: any | null }) {
  const cyc = useApi<{ facts: any[] }>(current ? `/api/v1/cycles/${current.id}` : null);
  const treatments = (cyc.data?.facts ?? []).filter((f) => f.type === 'protection');
  return (
    <div>
      <Alert tone="warn" title="Програмна заборона"><p>{PESTICIDE_PROHIBITION}</p></Alert>
      <div class="grid-2">
        <Card title="IPM: інтегрований захист" id="ipm">
          <ol class="steps">{IPM_PRINCIPLES.map((p) => <li><strong>{p.title}.</strong> {p.text}</li>)}</ol>
          <p class="small">Джерела: {IPM_SOURCES.map((s, i) => <>{i > 0 && ' · '}<a href={s.url} target="_blank" rel="noopener noreferrer external">{s.title}</a></>)}</p>
        </Card>
        <Card title="Журнал обробок" id="treatments" actions={current?.status === 'sown' && field.permissions.can_record && <LinkButton small href={`/cycles/${current.id}/fact/protection`} icon="plus">Записати обробку</LinkButton>}>
          {!current ? <p class="muted">Культуру не вказано.</p> : cyc.loading ? <Spinner /> : !treatments.length ? <p class="muted">Обробок не зафіксовано.</p> : (
            <ul class="list">
              {treatments.map((t) => {
                const p = t.params ?? {};
                const snap = p.registry_snapshot;
                return (
                  <li style="padding:10px 0">
                    <strong>{snap?.name ?? p.product_name}</strong> {snap && <span class="small muted">№ реєстрації {snap.registration_number}</span>}{' '}
                    <Badge tone={p.compliance?.status === 'ok' ? 'ok' : p.compliance?.status === 'violation' ? 'danger' : p.compliance?.status === 'warning' ? 'warn' : 'default'}>{COMPLIANCE_TEXT[(p.compliance?.status ?? 'unverified') as keyof typeof COMPLIANCE_TEXT]}</Badge>
                    {p.compliance?.checks?.some((c: any) => c.status !== 'ok') && (
                      <ul class="small" style="margin:4px 0">{p.compliance.checks.filter((c: any) => c.status !== 'ok').map((c: any) => <li class={c.status === 'violation' ? 'danger-text' : 'warn-text'}>{c.text}</li>)}</ul>
                    )}
                    <div class="small">{fmtDateTime(t.performed_from)} · об’єкт: {p.treatment?.target ?? p.target}{p.treatment?.bbch ?? p.bbch ? ` · ${bbchTitle(p.treatment?.bbch ?? p.bbch)}` : ''}{p.treatment?.zone ?? p.zone ? ` · зона: ${p.treatment?.zone ?? p.zone}` : ''}</div>
                    {snap && <div class="small">Реєстр: {snap.edition_title ?? snap.edition_id}; статус на момент обробки: {snap.check_status === 'verified' ? 'перевірено' : snap.check_status}{snap.warning ? ` — ${snap.warning}` : ''}</div>}
                    {p.product_rate && <div class="small">Фактична норма: {fmtQty(p.product_rate)}</div>}
                    <div class="small">Документ: {t.official_doc_ref}</div>
                    <div class="small muted">Погода: {t.weather?.summary}</div>
                    {(p.treatment?.buffer_notes ?? p.buffer_notes) && <div class="small">Буферні зони/чутливі об’єкти: {p.treatment?.buffer_notes ?? p.buffer_notes}</div>}
                    {t.machinery_model && <div class="small muted">Техніка: {t.machinery_model}</div>}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

function HarvestTab({ field, current, cycles }: { field: any; current: any | null; cycles: any[] }) {
  const ids = cycles.filter((c) => c.status === 'harvested' || c.id === current?.id).map((c) => c.id);
  return (
    <div>
      {current && current.status === 'sown' && field.permissions.can_record && (
        <Card title="Зафіксувати збір" id="harvest-new">
          <p>Урожай фіксується з джерелом вимірювання (ваги, монітор комбайна, оцінка) — це впливає на довіру до даних.</p>
          <LinkButton href={`/cycles/${current.id}/harvest`} variant="primary" icon="sprout">Записати урожай</LinkButton>
        </Card>
      )}
      {ids.map((cid) => <HarvestList cycleId={cid} title={cycles.find((c) => c.id === cid)?.crop_name + ' · сезон ' + cycles.find((c) => c.id === cid)?.season_year} />)}
    </div>
  );
}

const MEASURE_TEXT: Record<string, string> = { weighbridge: 'автомобільні ваги', combine_monitor: 'монітор урожайності комбайна', estimate: 'оцінка', other: 'інше' };

function HarvestList({ cycleId, title }: { cycleId: string; title: string }) {
  const d = useApi<{ harvests: any[] }>(`/api/v1/cycles/${cycleId}`);
  if (d.loading) return <Spinner />;
  if (!d.data?.harvests.length) return null;
  return (
    <Card title={title} id={`h-${cycleId}`}>
      {d.data.harvests.map((h) => (
        <KV items={[
          ['Дата', fmtDate(h.harvested_on)],
          ['Кількість', `${h.quantity_value} ${h.quantity_unit === 't' ? 'т' : 'кг'}`],
          ['Площа', fmtHa(h.area_ha)],
          ['Урожайність', `${h.yield_t_ha} т/га`],
          ['Вологість', h.moisture_pct !== null ? `${h.moisture_pct} %` : '—'],
          ['Якість', [h.quality?.grade, h.quality?.protein_pct ? `білок ${h.quality.protein_pct} %` : null].filter(Boolean).join(', ') || '—'],
          ['Зберігання', h.storage ?? '—'],
          ['Джерело вимірювання', MEASURE_TEXT[h.measurement_source]]
        ]} />
      ))}
    </Card>
  );
}


