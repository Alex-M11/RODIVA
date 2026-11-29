// Захист рослин (ТЗ §5.8, §9): довідник державного реєстру з редакціями й датою перевірки,
// журнал обробок господарства зі звіркою регламенту, IPM; секція форми обробки — лише препарат
// з довідника (система не призначає препарат і норму, а звіряє факт).
import { useEffect, useMemo, useState } from 'preact/hooks';
import { errorMessage, post, useApi } from '../lib/api.js';
import { setQuery, useLocation } from '../lib/router.js';
import { hasRole } from '../lib/session.js';
import { fmtDate, fmtDateTime, fmtNum, fmtQty } from '../lib/format.js';
import { Alert, askConfirm, Badge, Button, Card, Checkbox, Empty, ErrorBox, KV, PageHead, QuantityInput, Select, Sheet, Spinner, StaleNote, TabPanel, Tabs, TextArea, TextInput, toast } from '../components/ui.js';
import { BbchPicker } from '../components/bbch.js';
import { FarmPicker, useFarm } from '../components/farm.js';
import { COMPLIANCE_TEXT, EDITION_STATUS_TEXT, PRODUCT_CLASSES, REGISTRY_CSV_COLUMNS, checkTreatment, productClassTitle, type Compliance } from '../../../shared/src/protection.js';
import { IPM_PRINCIPLES, IPM_SOURCES, PESTICIDE_PROHIBITION } from '../../../shared/src/domain.js';
import { PARAM_UNITS, unitLabel, type Unit } from '../../../shared/src/units.js';
import { dateInTz } from '../../../shared/src/dates.js';
import type { FactSectionProps } from './fact-form.js';

const COMPLIANCE_TONE = { ok: 'ok', warning: 'warn', violation: 'danger', unverified: 'default' } as const;
const rateText = (u: any) => `${u.rate_min !== null ? fmtNum(u.rate_min, 3) + '–' : 'до '}${fmtNum(u.rate_max, 3)} ${unitLabel(u.rate_unit as Unit)}`;

export function ComplianceBadge({ c }: { c: Compliance | { status: 'unverified' } | null | undefined }) {
  const s = (c?.status ?? 'unverified') as keyof typeof COMPLIANCE_TONE;
  return <Badge tone={COMPLIANCE_TONE[s]}>{COMPLIANCE_TEXT[s]}</Badge>;
}

export function ComplianceChecks({ c }: { c: Compliance | null | undefined }) {
  if (!c?.checks?.length) return null;
  return (
    <ul class="small" style="margin:4px 0 0">
      {c.checks.map((x) => <li class={x.status === 'violation' ? 'danger-text' : x.status === 'warning' ? 'warn-text' : ''}>{x.status === 'ok' ? '✓ ' : x.status === 'warning' ? '! ' : '✗ '}{x.text}</li>)}
    </ul>
  );
}

function EditionBanner({ e }: { e: any }) {
  if (!e) return <Alert tone="warn" title="Немає чинної редакції реєстру">Обробки записуються лише з посиланням на офіційний документ і позначкою «не перевірено за реєстром».</Alert>;
  return (
    <Alert tone={e.is_demo || e.stale ? 'warn' : 'info'} title={e.title}>
      <p>Чинна редакція{e.published_at ? ` від ${fmtDate(e.published_at)}` : ''}; звірено з офіційним джерелом {fmtDate(e.checked_at)}{e.stale ? ` — понад ${e.days_since_check} дн. тому, потрібна повторна звірка` : ''}.
        {e.source_url && <> <a href={e.source_url} target="_blank" rel="noopener noreferrer external">Офіційне джерело</a>.</>}</p>
      {e.is_demo && <p><strong>Навчальна вибірка: умовні препарати з вигаданими номерами. Не для застосування.</strong></p>}
    </Alert>
  );
}

export function RegistryPage() {
  const loc = useLocation();
  const editor = hasRole('teacher', 'agronomist', 'admin');
  const tabs = [{ id: 'search', label: 'Довідник реєстру' }, { id: 'journal', label: 'Журнал обробок' }, { id: 'ipm', label: 'IPM' }, ...(editor ? [{ id: 'editions', label: 'Редакції' }] : [])];
  const tab = tabs.some((t) => t.id === loc.query.get('tab')) ? loc.query.get('tab')! : 'search';
  return (
    <div>
      <PageHead title="Захист рослин">
        <p class="muted">{PESTICIDE_PROHIBITION}</p>
      </PageHead>
      <Tabs label="Розділи" tabs={tabs} active={tab} onChange={(t) => setQuery('tab', t === 'search' ? null : t)} />
      <TabPanel id={tab}>
        {tab === 'search' && <SearchTab />}
        {tab === 'journal' && <JournalTab />}
        {tab === 'ipm' && <IpmTab />}
        {tab === 'editions' && editor && <EditionsTab />}
      </TabPanel>
    </div>
  );
}

function SearchTab() {
  const [q, setQ] = useState('');
  const [crop, setCrop] = useState('');
  const [cls, setCls] = useState('');
  const crops = useApi<{ crops: any[] }>('/api/v1/reference/crops');
  const qs = new URLSearchParams();
  if (q.trim().length >= 2) qs.set('q', q.trim());
  if (crop) qs.set('crop_id', crop);
  if (cls) qs.set('class', cls);
  const res = useApi<{ edition: any; items: any[] }>(`/api/v1/registry/products?${qs}`);
  return (
    <div>
      {res.data && <EditionBanner e={res.data.edition} />}
      <StaleNote stale={res.stale} at={res.at} />
      <div class="inline-fields">
        <TextInput label="Назва, № реєстрації або діюча речовина" value={q} onInput={setQ} />
        <Select label="Культура" value={crop} onChange={setCrop} placeholder="Усі" options={(crops.data?.crops ?? []).filter((c) => c.id !== 'fallow').map((c) => ({ value: c.id, label: c.name }))} />
        <Select label="Клас" value={cls} onChange={setCls} placeholder="Усі" options={PRODUCT_CLASSES.map((c) => ({ value: c.id, label: c.title }))} />
      </div>
      {res.loading ? <Spinner /> : !res.data ? <ErrorBox error={res.error} onRetry={res.reload} /> : !res.data.items.length ? <Empty icon="shield">Нічого не знайдено в чинній редакції.</Empty> : (
        res.data.items.map((p) => <ProductCard p={p} crop={crop} />)
      )}
      <p class="small muted">Довідник показує записи реєстру як є. Рішення про обробку ухвалює агроном за етикеткою, регламентом і порогами шкодочинності; RODIVA не підбирає препарат під проблему.</p>
    </div>
  );
}

function ProductCard({ p, crop }: { p: any; crop?: string }) {
  const uses = crop ? p.uses.filter((u: any) => u.crop_id === crop) : p.uses;
  return (
    <Card title={p.name} id={`rp-${p.id}`} headingLevel={3}>
      <div class="row" style="gap:6px">
        <Badge>{p.class_text ?? productClassTitle(p.product_class)}</Badge>
        <Badge tone="info">№ {p.registration_number}</Badge>
        {p.validity.valid ? <Badge tone="ok">реєстрація чинна{p.valid_until ? ` до ${fmtDate(p.valid_until)}` : ''}</Badge> : <Badge tone="danger">{p.validity.reason}</Badge>}
      </div>
      <KV items={[
        ['Діючі речовини', (p.active_substances ?? []).join('; ') || '—'],
        ['Препаративна форма', p.formulation ?? '—'],
        ['Реєстрант', p.registrant ?? '—'],
        ['Клас небезпеки', p.hazard_class ?? '—'],
        ['Обмеження', p.restrictions ?? '—']
      ]} />
      {p.label_url && <p class="small"><a href={p.label_url} target="_blank" rel="noopener noreferrer external">Етикетка / офіційний документ</a></p>}
      {uses.length > 0 && (
        <div class="table-wrap">
          <table>
            <caption class="sr-only">Регламенти застосування {p.name}</caption>
            <thead><tr><th scope="col">Культура</th><th scope="col">Об’єкт</th><th scope="col">Норма</th><th scope="col">Кратність</th><th scope="col">Строк очікування</th><th scope="col">Строки, спосіб</th></tr></thead>
            <tbody>{uses.map((u: any) => <tr><td>{u.crop_text}</td><td>{u.target}</td><td>{rateText(u)}</td><td>{u.max_applications ?? '—'}</td><td>{u.phi_days !== null ? `${u.phi_days} дн.` : '—'}</td><td>{u.timing ?? '—'}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function JournalTab() {
  const { farmId, farms, setFarm } = useFarm();
  const [season, setSeason] = useState('');
  const url = farmId ? `/api/v1/farms/${farmId}/treatments${season ? `?season=${season}` : ''}` : null;
  const res = useApi<{ items: any[] }>(url);
  const years = [2025, 2026, 2027];
  return (
    <div>
      <div class="inline-fields">
        <FarmPicker farmId={farmId} farms={farms} onChange={setFarm} />
        <Select label="Сезон" value={season} onChange={setSeason} placeholder="Усі сезони" options={years.map((y) => ({ value: String(y), label: String(y) }))} />
      </div>
      {url && <div class="row end"><a class="btn small" href={`${url}${url.includes('?') ? '&' : '?'}format=csv`} download>CSV для Excel</a></div>}
      {res.loading ? <Spinner /> : !res.data ? <ErrorBox error={res.error} onRetry={res.reload} /> : !res.data.items.length ? <Empty icon="shield">Обробок не зафіксовано.</Empty> : (
        <ul class="list">
          {res.data.items.map((t) => (
            <li style="padding:10px 0;border-bottom:1px solid var(--border)">
              <div class="row between"><strong>{t.product_name}</strong><ComplianceBadge c={t.compliance} /></div>
              <div class="small">{fmtDateTime(t.performed_from)} · <a href={`/fields/${t.field_id}?tab=protection`}>{t.field_name}</a>{t.zone ? ` (${t.zone})` : ''} · {t.crop_name} · об’єкт: {t.target}{t.rate ? ` · ${fmtQty(t.rate)}` : ''}{t.area_ha ? ` · ${fmtNum(t.area_ha)} га` : ''}</div>
              <div class="small muted">{t.registration_number ? `№ ${t.registration_number} · ` : ''}{t.lots.length ? `партія ${t.lots.map((l: any) => l.lot_code).join(', ')} · ` : ''}{t.operator_name ?? ''}{t.machinery ? ` · ${t.machinery}` : ''} · {t.weather}</div>
              {t.compliance.status !== 'ok' && <ComplianceChecks c={{ ...t.compliance, checks: t.compliance.checks.filter((c: any) => c.status !== 'ok') }} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function IpmTab() {
  return (
    <div class="grid-2">
      <Card title="IPM: інтегрований захист рослин" id="ipm">
        <ol class="steps">{IPM_PRINCIPLES.map((p) => <li><strong>{p.title}.</strong> {p.text}</li>)}</ol>
        <p class="small">Джерела: {IPM_SOURCES.map((s, i) => <>{i > 0 && ' · '}<a href={s.url} target="_blank" rel="noopener noreferrer external">{s.title}</a></>)}</p>
      </Card>
      <Card title="Картка проблеми" id="problem-card">
        <ol class="steps">
          <li><strong>Спостереження</strong> — що, де, на якій фазі, фото.</li>
          <li><strong>Можлива причина</strong> — лише з контекстом, з позначкою «потребує перевірки».</li>
          <li><strong>Ступінь достовірності</strong> — підтвердження агрономом.</li>
          <li><strong>Профілактичні й агрономічні заходи</strong> — сівозміна, строки, механічні методи.</li>
          <li><strong>Коли звертатися до фахівця</strong> — перевищення порогу, швидке поширення, невідома причина.</li>
          <li><strong>Офіційне джерело</strong> — реєстр, етикетка, регламент.</li>
        </ol>
      </Card>
    </div>
  );
}

// ── Редакції реєстру ─────────────────────────────────────────────────────────
function EditionsTab() {
  const res = useApi<{ items: any[]; can_publish: boolean }>('/api/v1/registry/editions');
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<any | null>(null);
  if (res.loading) return <Spinner />;
  if (!res.data) return <ErrorBox error={res.error} onRetry={res.reload} />;
  return (
    <div>
      <Alert tone="info">Редактор (викладач/агроном) імпортує й перевіряє редакцію, адміністратор публікує (ТЗ §27.2). Опублікована редакція незмінна — на неї посилаються записи журналу.</Alert>
      <div class="row end"><Button variant="primary" icon="plus" onClick={() => setCreating(true)}>Нова редакція</Button></div>
      <ul class="list">
        {res.data.items.map((e) => (
          <li class="row between" style="padding:10px 0;border-bottom:1px solid var(--border)">
            <span class="grow">
              <strong>{e.title}</strong> <Badge tone={e.status === 'published' ? 'ok' : e.status === 'reviewed' ? 'info' : 'default'}>{EDITION_STATUS_TEXT[e.status as keyof typeof EDITION_STATUS_TEXT]}</Badge>{e.stale && <> <Badge tone="warn">давно не звіряли</Badge></>}
              <div class="small muted">записів: {e.products}{e.checked_at ? ` · звірено ${fmtDate(e.checked_at)}` : ''}{e.reviewed_by_name ? ` · перевірив(ла) ${e.reviewed_by_name}` : ''}{e.published_by_name ? ` · опублікував(ла) ${e.published_by_name}` : ''}</div>
            </span>
            <Button small onClick={() => setOpen(e)}>Відкрити</Button>
          </li>
        ))}
      </ul>
      {creating && <NewEdition onClose={() => setCreating(false)} onDone={() => { setCreating(false); res.reload(); }} />}
      {open && <EditionSheet e={open} canPublish={res.data.can_publish} onClose={() => setOpen(null)} onChanged={() => { setOpen(null); res.reload(); }} />}
    </div>
  );
}

function NewEdition({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState('');
  const [url, setUrl] = useState('https://www.me.gov.ua/');
  const [date, setDate] = useState('');
  const [copy, setCopy] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Sheet title="Нова редакція реєстру" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label="Назва редакції" value={title} onInput={setTitle} required hint="Напр.: «Реєстр станом на 01.11.2026»" />
      <TextInput label="Офіційне джерело (URL)" value={url} onInput={setUrl} required />
      <TextInput label="Дата редакції" type="date" value={date} onInput={setDate} />
      <Checkbox checked={copy} onChange={setCopy} label="Скопіювати записи чинної редакції" hint="Зручно для невеликих змін; далі можна імпортувати CSV" />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={title.trim().length < 5} onClick={async () => {
          setBusy(true);
          try {
            await post('/api/v1/registry/editions', { title, source_url: url || null, published_at: date || null, copy_current: copy });
            toast('Чернетку створено');
            onDone();
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}>Створити</Button>
      </div>
    </Sheet>
  );
}

function EditionSheet({ e, canPublish, onClose, onChanged }: { e: any; canPublish: boolean; onClose: () => void; onChanged: () => void }) {
  const diff = useApi<any>(`/api/v1/registry/editions/${e.id}/diff`);
  const [report, setReport] = useState<any | null>(null);
  const [checked, setChecked] = useState(dateInTz(new Date()));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const editable = e.status === 'draft' || e.status === 'reviewed';
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      toast(msg);
      onChanged();
    } catch (x) {
      setErr(errorMessage(x));
    } finally {
      setBusy(false);
    }
  };
  const upload = async (file: File | undefined, dry: boolean) => {
    if (!file) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(`/api/v1/registry/editions/${e.id}/import?mode=replace${dry ? '&dry_run=1' : ''}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'text/csv; charset=utf-8', 'X-Requested-With': 'RODIVA' }, body: await file.text()
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body?.error?.message ?? 'Помилка імпорту');
      setReport(body);
      if (body.written) { toast(`Імпортовано: ${body.products} препаратів, ${body.uses} регламентів`); diff.reload(); }
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const [file, setFile] = useState<File | undefined>();
  return (
    <Sheet title={e.title} onClose={onClose} wide>
      {err && <Alert tone="danger">{err}</Alert>}
      <p>Статус: <strong>{EDITION_STATUS_TEXT[e.status as keyof typeof EDITION_STATUS_TEXT]}</strong>{e.source_url && <> · <a href={e.source_url} target="_blank" rel="noopener noreferrer external">джерело</a></>}</p>
      {diff.data && (
        <Card title={diff.data.against ? `Порівняно з «${diff.data.against.title}»` : 'Зміст'} id="diff" headingLevel={3}>
          <p>Усього записів: {diff.data.total} · нових: {diff.data.added.length} · вилучених: {diff.data.removed.length} · змінених: {diff.data.changed.length}</p>
          {diff.data.added.length > 0 && <p class="small"><strong>Нові:</strong> {diff.data.added.map((x: any) => `${x.registration_number} ${x.name}`).join('; ')}</p>}
          {diff.data.removed.length > 0 && <p class="small warn-text"><strong>Вилучені:</strong> {diff.data.removed.map((x: any) => `${x.registration_number} ${x.name}`).join('; ')}</p>}
          {diff.data.changed.length > 0 && <ul class="small">{diff.data.changed.map((x: any) => <li>{x.registration_number} {x.name}: {x.changes.join(', ')}</li>)}</ul>}
        </Card>
      )}
      {editable && (
        <Card title="Імпорт CSV" id="import" headingLevel={3}>
          <p class="small muted">Один рядок — одне застосування (культура × об’єкт). Роздільник «;» або «,», кодування UTF-8. Колонки: <span class="mono">{REGISTRY_CSV_COLUMNS.join(', ')}</span>. Імпорт замінює зміст чернетки й повертає її на перевірку.</p>
          <p class="small"><Button small variant="ghost" icon="download" onClick={downloadRegistryTemplate}>Шаблон CSV з прикладом рядка</Button></p>
          <input type="file" accept=".csv,text/csv" aria-label="Файл CSV редакції" onChange={(ev) => setFile((ev.currentTarget as HTMLInputElement).files?.[0])} />
          <div class="row" style="margin-top:8px">
            <Button busy={busy} disabled={!file} onClick={() => upload(file, true)}>Перевірити файл</Button>
            <Button variant="primary" busy={busy} disabled={!file} onClick={() => upload(file, false)}>Імпортувати</Button>
          </div>
          {report && (
            <div role="status" aria-live="polite" style="margin-top:8px">
              <p>Рядків: {report.rows} · препаратів: {report.products} · регламентів: {report.uses} · {report.written ? 'записано' : report.errors_total ? 'НЕ записано — виправте помилки' : 'перевірка без запису'}</p>
              {report.errors.length > 0 && <ul class="small danger-text">{report.errors.map((x: any) => <li>Рядок {x.line}: {x.message}</li>)}</ul>}
              {report.warnings.length > 0 && <ul class="small warn-text">{report.warnings.map((x: any) => <li>Рядок {x.line}: {x.message}</li>)}</ul>}
            </div>
          )}
        </Card>
      )}
      <div class="row end">
        {e.status === 'draft' && <Button busy={busy} onClick={() => act(() => post(`/api/v1/registry/editions/${e.id}/review`, {}), 'Позначено як перевірене')}>Перевірено (редактор)</Button>}
        {editable && <Button variant="ghost" busy={busy} onClick={() => void askConfirm('Видалити чернетку редакції?', { ok: 'Видалити', danger: true }).then((ok) => { if (ok) void act(() => fetch(`/api/v1/registry/editions/${e.id}`, { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Requested-With': 'RODIVA' } }).then((r) => { if (!r.ok) throw new Error('Не вдалося видалити'); }), 'Чернетку видалено'); })}>Видалити</Button>}
      </div>
      {canPublish && (e.status === 'reviewed' || e.status === 'published') && (
        <div class="search-row">
          <TextInput label="Дата звірки з офіційним джерелом" type="date" value={checked} onInput={setChecked} />
          {e.status === 'reviewed' && <Button variant="primary" busy={busy} onClick={() => act(() => post(`/api/v1/registry/editions/${e.id}/publish`, { checked_at: checked }), 'Редакцію опубліковано')}>Опублікувати</Button>}
          {e.status === 'published' && <Button busy={busy} onClick={() => act(() => post(`/api/v1/registry/editions/${e.id}/checked`, { checked_at: checked }), 'Дату перевірки оновлено')}>Звірено, змін немає</Button>}
        </div>
      )}
    </Sheet>
  );
}

// ── Секція форми факту «Обробка» ─────────────────────────────────────────────
export function RegistryProtectionSection({ cycle, params, setParams, ext, setExt, errors, performedFrom }: FactSectionProps) {
  const res = useApi<{ edition: any; items: any[] }>(`/api/v1/registry/products?crop_id=${encodeURIComponent(cycle.crop_id)}`);
  // виправлення запису: ручний запис лишається ручним; запис із довідника — з тим самим препаратом, якщо він у чинній редакції
  const snap = params.registry_snapshot;
  const [manual, setManual] = useState<boolean>(Boolean(String(params.product_name ?? '').trim()) && !snap);
  useEffect(() => {
    if (snap && !ext.registry_product_id && res.data?.items.some((p) => p.id === snap.product_id)) setExt({ ...ext, registry_product_id: snap.product_id, registry_use_id: snap.use_id });
  }, [res.data]);
  const [q, setQ] = useState('');
  const set = (k: string, v: unknown) => setParams({ ...params, [k]: v });
  const product = res.data?.items.find((p) => p.id === ext.registry_product_id) ?? null;
  const uses = (product?.uses ?? []).filter((u: any) => u.crop_id === cycle.crop_id);
  const use = uses.find((u: any) => u.id === ext.registry_use_id) ?? null;
  const date = dateInTz(performedFrom ? new Date(performedFrom) : new Date());
  const preview = useMemo(() => {
    if (!product || !use) return null;
    const rate = params.product_rate?.value !== '' && params.product_rate?.value !== undefined ? { value: Number(String(params.product_rate.value).replace(',', '.')), unit: params.product_rate.unit } : null;
    return checkTreatment({ product, use, currentEditionId: res.data?.edition?.id ?? null, cropId: cycle.crop_id, date, rate: rate && Number.isFinite(rate.value) ? rate : null, previousApplications: 0, expectedHarvestFrom: cycle.harvest_from ?? null });
  }, [product, use, params.product_rate, date]);
  const choose = (p: any) => {
    const own = p.uses.filter((u: any) => u.crop_id === cycle.crop_id);
    const u = own.length === 1 ? own[0] : null;
    setExt({ ...ext, registry_product_id: p.id, registry_use_id: u?.id });
    setParams({ ...params, product_name: p.name, target: u ? u.target : params.target ?? '', product_rate: params.product_rate ?? { value: '', unit: u?.rate_unit ?? 'l_ha' } });
  };
  const list = (res.data?.items ?? []).filter((p) => !q.trim() || p.name.toLowerCase().includes(q.trim().toLowerCase()) || p.registration_number.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Card title="Обробка (захист рослин)" id="protection">
      <Alert tone="warn">RODIVA не призначає препарати й норми. Записуйте фактичну обробку препаратом із довідника реєстру за етикеткою та регламентом.</Alert>
      {res.data && <EditionBanner e={res.data.edition} />}
      {!manual && (
        <>
          {!product ? (
            <>
              {snap && <p class="small warn-text">Попередня версія запису: «{snap.name}» (№ {snap.registration_number}, {snap.edition_title}). Оберіть препарат із чинної редакції.</p>}
              <TextInput label="Препарат (назва або № реєстрації)" value={q} onInput={setQ} hint={`Показано записи реєстру для культури «${cycle.crop_name}»`} error={errors['ext.registry_product_id']} />
              {res.loading ? <Spinner /> : !list.length ? <p class="muted">Немає записів для цієї культури.</p> : (
                <ul class="list" aria-label="Препарати з реєстру">
                  {list.slice(0, 12).map((p) => (
                    <li class="row between" style="padding:6px 0;border-bottom:1px solid var(--border)">
                      <span class="grow">{p.name}<div class="small muted">№ {p.registration_number} · {p.class_text}{!p.validity.valid ? ` · ${p.validity.reason}` : ''}</div></span>
                      <Button small onClick={() => choose(p)}>Вибрати</Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              <div class="row between">
                <span><strong>{product.name}</strong> <span class="small muted">№ {product.registration_number}</span> {!product.validity.valid && <Badge tone="danger">{product.validity.reason}</Badge>}</span>
                <Button small variant="ghost" onClick={() => { const { registry_product_id: _a, registry_use_id: _b, ...rest } = ext; setExt(rest); }}>Інший препарат</Button>
              </div>
              <Select label="Регламент: об’єкт для цієї культури" value={ext.registry_use_id ?? ''} onChange={(v) => { const u = uses.find((x: any) => x.id === v); setExt({ ...ext, registry_use_id: v }); if (u) setParams({ ...params, target: u.target, product_rate: { value: params.product_rate?.value ?? '', unit: u.rate_unit } }); }} required error={errors['ext.registry_use_id']}
                placeholder="Оберіть" options={uses.map((u: any) => ({ value: u.id, label: `${u.target} · ${rateText(u)}` }))} />
              {use && <p class="small muted">За реєстром: {rateText(use)}; кратність {use.max_applications ?? '—'}; строк очікування {use.phi_days ?? '—'} дн.{use.timing ? `; ${use.timing}` : ''}. Перевірте етикетку.</p>}
            </>
          )}
        </>
      )}
      {manual && (
        <TextInput label="Препарат (як у документі)" value={params.product_name ?? ''} onInput={(v) => set('product_name', v)} required error={errors['params.product_name']} hint="Запис буде позначено «не перевірено за реєстром» і передано агроному" />
      )}
      <QuantityInput label="Фактична норма" value={params.product_rate ?? { value: '', unit: 'l_ha' }} onChange={(v) => set('product_rate', v)} units={PARAM_UNITS.productRate} />
      <TextInput label="Об’єкт (шкідник/хвороба/бур’ян)" value={params.target ?? ''} onInput={(v) => set('target', v)} required error={errors['params.target']} />
      <TextInput label="Зона поля" value={params.zone ?? ''} onInput={(v) => set('zone', v)} />
      <TextArea label="Буферні зони, чутливі об’єкти, локальні умови" value={params.buffer_notes ?? ''} onInput={(v) => set('buffer_notes', v)} />
      <BbchPicker value={params.bbch ?? null} onChange={(v) => set('bbch', v)} />
      {preview && (
        <div role="status" aria-live="polite">
          <p>Попередня звірка: <ComplianceBadge c={preview} /></p>
          <ComplianceChecks c={preview} />
          <p class="small muted">Кратність і погоду остаточно перевірить сервер під час збереження.</p>
        </div>
      )}
      <Checkbox checked={manual} onChange={(v) => { setManual(v); if (v) { const { registry_product_id: _a, registry_use_id: _b, ...rest } = ext; setExt(rest); } }} label="Препарату немає в довіднику" hint="Тоді обов’язкове посилання на офіційний документ нижче" />
    </Card>
  );
}

export function protectionValidator(type: string, params: Record<string, any>, ext: Record<string, any>): Record<string, string> {
  if (type !== 'protection') return {};
  const e: Record<string, string> = {};
  if (ext.registry_product_id && !ext.registry_use_id) e['ext.registry_use_id'] = 'Оберіть регламент (об’єкт) з реєстру';
  if (!String(params.product_name ?? '').trim()) e['ext.registry_product_id'] = 'Оберіть препарат з довідника або позначте, що його немає в довіднику';
  if (String(params.target ?? '').trim().length < 2) e['params.target'] = 'Вкажіть об’єкт обробки';
  return e;
}

/** Шаблон імпорту реєстру: заголовки й один навчальний рядок (умовний препарат), UTF-8 з BOM для Excel. */
function downloadRegistryTemplate() {
  const example = ['НАВЧ-0101', 'Гербіцид навчальний «Приклад» (умовний препарат)', 'pesticide', 'herbicide', 'умовна речовина А, 480 г/л', 'КЕ',
    'Навчальний реєстрант (вигаданий)', '2029-12-31', 'active', '3', '', 'Навчальний запис: не для застосування', 'winter_wheat', 'Пшениця озима',
    'Однорічні дводольні бур’яни', '0,8', '1,0', 'l_ha', '1', '60', 'Навесні у фазі кущення'];
  const text = `\uFEFF${REGISTRY_CSV_COLUMNS.join(';')}\r\n${example.join(';')}\r\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = 'RODIVA-registry-template.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
