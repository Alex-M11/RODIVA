// Редактор довідників (ТЗ §27.2): пропозиція зміни з обґрунтуванням → перевірка іншою людиною →
// публікація адміністратором нової версії. Історія версій і де яка версія використовувалась.
import { useState } from 'preact/hooks';
import { errorMessage, get, post, useApi } from '../lib/api.js';
import { currentProfile } from '../lib/session.js';
import { fmtDate, fmtDateTime } from '../lib/format.js';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, PageHead, Select, Sheet, Spinner, TabPanel, Tabs, TextArea, TextInput, toast } from '../components/ui.js';
import { setQuery, useLocation } from '../lib/router.js';

type Entity = 'crop' | 'source';
type Kind = 'text' | 'int' | 'dec' | 'bool' | 'date' | 'mmdd' | 'source' | 'longtext';

interface FieldDef {
  key: string;
  label: string;
  kind: Kind;
  hint?: string;
  required?: boolean;
}

const CROP_FIELDS: FieldDef[] = [
  { key: 'name', label: 'Назва', kind: 'text', required: true },
  { key: 'name_genitive', label: 'Назва в родовому відмінку', kind: 'text', hint: 'Для текстів календаря: «посів озимої пшениці»' },
  { key: 'latin', label: 'Латинська назва', kind: 'text' },
  { key: 'is_winter', label: 'Озима культура', kind: 'bool' },
  { key: 'base_temp_c', label: 'Базова температура для GDD, °C', kind: 'dec' },
  { key: 'emergence_days_min', label: 'Сходи: від, днів після посіву', kind: 'int' },
  { key: 'emergence_days_max', label: 'Сходи: до, днів', kind: 'int' },
  { key: 'emergence_check_days', label: 'Контроль сходів через, днів', kind: 'int' },
  { key: 'scouting_interval_days', label: 'Інтервал планових оглядів, днів', kind: 'int' },
  { key: 'veg_days_min', label: 'Тривалість вегетації: від, днів', kind: 'int' },
  { key: 'veg_days_max', label: 'Тривалість вегетації: до, днів', kind: 'int' },
  { key: 'gdd_required', label: 'Потреба в сумі ефективних температур (GDD)', kind: 'dec' },
  { key: 'spring_resume', label: 'Відновлення весняної вегетації (ММ-ДД)', kind: 'mmdd', hint: 'Для озимих, наприклад 03-15' },
  { key: 'source_id', label: 'Джерело', kind: 'source' },
  { key: 'review_note', label: 'Примітка щодо меж застосування', kind: 'longtext' }
];

const SOURCE_FIELDS: FieldDef[] = [
  { key: 'title', label: 'Назва джерела', kind: 'text', required: true },
  { key: 'publisher', label: 'Видавець / власник документа', kind: 'text' },
  { key: 'url', label: 'Адреса (URL) або ідентифікатор документа', kind: 'text' },
  { key: 'document_date', label: 'Дата документа', kind: 'date' },
  { key: 'checked_at', label: 'Дата останньої перевірки', kind: 'date' },
  { key: 'owner', label: 'Відповідальний за зміст', kind: 'text' },
  { key: 'region', label: 'Регіон застосування', kind: 'text' },
  { key: 'applicability', label: 'Межі застосовності', kind: 'longtext' }
];

const FIELDS: Record<Entity, FieldDef[]> = { crop: CROP_FIELDS, source: SOURCE_FIELDS };
const LABEL: Record<string, string> = Object.fromEntries([...CROP_FIELDS, ...SOURCE_FIELDS].map((f) => [f.key, f.label]));
const STATUS_TEXT: Record<string, string> = { draft: 'чернетка', reviewed: 'перевірено', published: 'опубліковано', retired: 'виведено з ужитку', rejected: 'відхилено' };
const STATUS_TONE: Record<string, 'ok' | 'warn' | 'info' | 'default' | 'danger'> = { draft: 'warn', reviewed: 'info', published: 'ok', retired: 'default', rejected: 'danger' };

function show(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'так' : 'ні';
  if (typeof v === 'number') return v.toLocaleString('uk-UA');
  return String(v);
}

function ProposeSheet({ entity, item, onClose, onDone }: { entity: Entity; item: Record<string, any> | null; onClose: () => void; onDone: () => void }) {
  const fields = FIELDS[entity];
  const sources = useApi<{ items: any[] }>(entity === 'crop' ? '/api/v1/reference-editor/source' : null);
  const [id, setId] = useState<string>(item?.id ?? '');
  const [vals, setVals] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, f.kind === 'bool' ? Boolean(item?.[f.key]) : item?.[f.key] === null || item?.[f.key] === undefined ? '' : String(item[f.key])]))
  );
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: string, v: string | boolean) => setVals((s) => ({ ...s, [k]: v }));
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const data: Record<string, unknown> = {};
      for (const f of fields) {
        const raw = vals[f.key];
        if (f.kind === 'bool') data[f.key] = Boolean(raw);
        else if (raw === '' || raw === undefined) data[f.key] = null;
        else if (f.kind === 'int' || f.kind === 'dec') data[f.key] = Number(String(raw).replace(',', '.'));
        else data[f.key] = String(raw).trim();
      }
      await post('/api/v1/reference-editor/revisions', { entity, entity_id: id.trim(), data, note });
      toast('Пропозицію збережено. Її має перевірити інша людина, а опублікувати — адміністратор.');
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={item ? `Зміна: ${item.name ?? item.title}` : entity === 'crop' ? 'Нова культура' : 'Нове джерело'} onClose={onClose} wide>
      <form onSubmit={submit} noValidate>
        {error && <Alert tone="danger">{error}</Alert>}
        {item && <p class="small muted">Поточна версія {item.version}. Зміна набуде чинності лише після перевірки й публікації — як нова версія {item.version + 1}.</p>}
        {!item && <TextInput label="Ідентифікатор (латиницею)" value={id} onInput={setId} required hint={entity === 'crop' ? 'Наприклад winter_oats — змінити потім не можна' : 'Наприклад dstu-4138-2002'} />}
        <div class="grid-2">
          {fields.map((f) =>
            f.kind === 'bool' ? (
              <Checkbox label={f.label} checked={Boolean(vals[f.key])} onChange={(v) => set(f.key, v)} />
            ) : f.kind === 'source' ? (
              <Select label={f.label} value={String(vals[f.key] ?? '')} onChange={(v) => set(f.key, v)} placeholder="Без джерела"
                options={(sources.data?.items ?? []).map((s) => ({ value: s.id, label: s.title }))} />
            ) : f.kind === 'longtext' ? (
              <TextArea label={f.label} value={String(vals[f.key] ?? '')} onInput={(v) => set(f.key, v)} maxLength={1000} hint={f.hint} />
            ) : (
              <TextInput label={f.label} value={String(vals[f.key] ?? '')} onInput={(v) => set(f.key, v)} required={f.required} hint={f.hint}
                type={f.kind === 'date' ? 'date' : 'text'} inputMode={f.kind === 'int' ? 'numeric' : f.kind === 'dec' ? 'decimal' : undefined} />
            )
          )}
        </div>
        <TextArea label="Обґрунтування зміни (джерело, сторінка, чому)" value={note} onInput={setNote} required maxLength={1000} hint="Без обґрунтування зміну не приймуть: кожне правило має джерело й версію (ТЗ §27)." />
        <Button type="submit" variant="primary" busy={busy}>Запропонувати</Button>
      </form>
    </Sheet>
  );
}

function HistorySheet({ entity, id, onClose }: { entity: Entity; id: string; onClose: () => void }) {
  const { data, loading, error } = useApi<any>(`/api/v1/reference-editor/${entity}/${encodeURIComponent(id)}`);
  return (
    <Sheet title="Версії й використання" onClose={onClose} wide>
      {loading && <Spinner />}
      <ErrorBox error={error} />
      {data && (
        <>
          <p><strong>{data.item.name ?? data.item.title}</strong> · поточна версія {data.item.version}{data.item.status ? ` · ${STATUS_TEXT[data.item.status]}` : ''}</p>
          {data.usage.length > 0 && (
            <p class="small">Використовується в циклах: {data.usage.map((u: any) => `версія ${u.version ?? '—'} — ${u.n}`).join('; ')}. Старі цикли зберігають версію, за якою розраховано календар.</p>
          )}
          {data.history.length === 0 ? <p class="muted">Попередніх опублікованих версій ще немає.</p> : (
            <ol class="timeline">
              {data.history.map((h: any) => (
                <li class="done">
                  <strong>Версія {h.version}</strong> <Badge tone={STATUS_TONE[h.status] ?? 'default'}>{STATUS_TEXT[h.status] ?? h.status}</Badge>
                  <div class="small muted">{fmtDateTime(h.published_at)}{h.published_by_name ? ` · ${h.published_by_name}` : ' · початкові дані'}</div>
                  {h.note && <div class="small">Обґрунтування: {h.note}</div>}
                  <details class="small"><summary>Значення</summary>
                    <table class="changes"><tbody>{Object.entries(h.data).map(([k, v]) => <tr><th scope="row">{LABEL[k] ?? k}</th><td>{show(v)}</td></tr>)}</tbody></table>
                  </details>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </Sheet>
  );
}

function Revisions({ status, reloadKey, onChange }: { status: string; reloadKey: number; onChange: () => void }) {
  const me = currentProfile()!.user;
  const { data, loading, error, reload } = useApi<{ items: any[] }>(`/api/v1/reference-editor/revisions?status=${status}`, [reloadKey]);
  const [rejecting, setRejecting] = useState<any | null>(null);
  const [note, setNote] = useState('');
  const act = async (url: string, body: unknown, msg: string) => {
    try {
      await post(url, body);
      toast(msg);
      reload();
      onChange();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  if (!data.items.length) return <Empty icon="book">{status === 'open' ? 'Немає пропозицій, що чекають рішення.' : 'Немає пропозицій.'}</Empty>;
  return (
    <div>
      {data.items.map((r) => (
        <Card title={<>{r.entity === 'crop' ? 'Культура' : 'Джерело'} <code>{r.entity_id}</code> <Badge tone={STATUS_TONE[r.status]}>{STATUS_TEXT[r.status]}</Badge></>}>
          <p class="small muted">
            {r.is_new ? 'Новий запис' : `Зміна версії ${r.base_version}${r.current_version !== r.base_version ? ` (зараз ${r.current_version} — пропозиція застаріла)` : ''}`} · автор {r.author_name}, {fmtDateTime(r.created_at)}
            {r.reviewer_name && ` · перевірив(-ла) ${r.reviewer_name}`}{r.publisher_name && ` · опублікував(-ла) ${r.publisher_name} як версію ${r.published_version}`}
          </p>
          <p><strong>Обґрунтування:</strong> {r.note}</p>
          {r.reject_note && <Alert tone="danger">Причина відхилення: {r.reject_note}</Alert>}
          {r.changes.length > 0 && (
            <div class="table-wrap">
              <table class="changes">
                <thead><tr><th scope="col">Параметр</th><th scope="col">Зараз</th><th scope="col">Пропонується</th></tr></thead>
                <tbody>{r.changes.map((c: any) => <tr><th scope="row">{LABEL[c.key] ?? c.key}</th><td>{show(c.before)}</td><td><strong>{show(c.after)}</strong></td></tr>)}</tbody>
              </table>
            </div>
          )}
          <div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap">
            {r.status === 'draft' && r.author_id !== me.id && <Button small onClick={() => act(`/api/v1/reference-editor/revisions/${r.id}/review`, {}, 'Позначено як перевірене')}>Перевірено</Button>}
            {r.status === 'draft' && r.author_id === me.id && <span class="small muted">Перевірити має інша людина (принцип чотирьох очей).</span>}
            {r.status === 'reviewed' && me.role === 'admin' && <Button small variant="primary" onClick={() => act(`/api/v1/reference-editor/revisions/${r.id}/publish`, {}, 'Нову версію опубліковано')}>Опублікувати</Button>}
            {['draft', 'reviewed'].includes(r.status) && <Button small variant="ghost" onClick={() => { setRejecting(r); setNote(''); }}>Відхилити</Button>}
          </div>
        </Card>
      ))}
      {rejecting && (
        <Sheet title="Відхилити пропозицію" onClose={() => setRejecting(null)}>
          <TextArea label="Причина" value={note} onInput={setNote} required maxLength={1000} />
          <Button variant="danger" onClick={() => { const r = rejecting; setRejecting(null); void act(`/api/v1/reference-editor/revisions/${r.id}/reject`, { note }, 'Пропозицію відхилено'); }}>Відхилити</Button>
        </Sheet>
      )}
    </div>
  );
}

/** Параметри культури з джерелом кожного числа (param_sources). */
const PARAMS: Array<{ key: string; label: string; value: (c: any) => string | null }> = [
  { key: 'base_temp_c', label: 'Базова температура GDD', value: (c) => (c.base_temp_c != null ? `${show(Number(c.base_temp_c))} °C` : null) },
  { key: 'emergence_days', label: 'Сходи після посіву', value: (c) => (c.emergence_days_min != null ? `${c.emergence_days_min}–${c.emergence_days_max} днів` : null) },
  { key: 'emergence_check_days', label: 'Контроль сходів', value: (c) => (c.emergence_check_days != null ? `через ${c.emergence_check_days} днів` : null) },
  { key: 'scouting_interval_days', label: 'Планові огляди', value: (c) => (c.scouting_interval_days != null ? `кожні ${c.scouting_interval_days} днів` : null) },
  { key: 'veg_days', label: 'Від посіву до збору', value: (c) => (c.veg_days_min != null ? (c.veg_days_min === c.veg_days_max ? `≈ ${c.veg_days_min} днів` : `${c.veg_days_min}–${c.veg_days_max} днів`) : null) },
  { key: 'gdd_required', label: 'Сума ефективних температур', value: (c) => (c.gdd_required != null ? `${show(Number(c.gdd_required))} °C·діб` : null) },
  { key: 'spring_resume', label: 'Відновлення весняної вегетації', value: (c) => (c.spring_resume ? c.spring_resume.split('-').reverse().join('.') : null) }
];

function CropSourcesSheet({ crop, sources, onClose }: { crop: any; sources: any[]; onClose: () => void }) {
  const ps = (crop.param_sources ?? {}) as Record<string, { source_id?: string; quote?: string; note?: string; rule?: string; revision_id?: string }>;
  const byId = new Map(sources.map((x) => [x.id, x]));
  return (
    <Sheet title={`Звідки ці числа: ${crop.name}`} onClose={onClose}>
      <p class="small muted">
        Статус: <Badge tone={STATUS_TONE[crop.status]}>{STATUS_TEXT[crop.status]}</Badge> v{crop.version}.
        {crop.status === 'draft' ? ' Значення ще не затверджені агрономом коледжу — перевірте цитати за посиланнями.' : ''}
      </p>
      {crop.review_note && <Alert tone="info">{crop.review_note}</Alert>}
      <dl class="param-sources">
        {PARAMS.filter((p) => p.value(crop) !== null).map((p) => {
          const src = ps[p.key];
          const s = src?.source_id ? byId.get(src.source_id) : null;
          return (
            <div class="param-source">
              <dt><strong>{p.label}:</strong> {p.value(crop)}</dt>
              <dd>
                {!src && <span class="muted">джерело не вказано</span>}
                {src?.rule && <span>{src.rule}</span>}
                {src?.quote && <blockquote lang={/[а-яіїєґ]/i.test(src.quote) ? 'uk' : 'en'}>«{src.quote}»</blockquote>}
                {s && <div class="small">{s.url ? <a href={s.url} target="_blank" rel="noopener noreferrer external">{s.title} ↗</a> : s.title}{s.publisher ? ` — ${s.publisher}` : ''}{s.region ? ` · ${s.region}` : ''}</div>}
                {src?.note && <div class="small muted">{src.note}</div>}
              </dd>
            </div>
          );
        })}
      </dl>
    </Sheet>
  );
}

function ApproveSheet({ crop, onClose, onDone }: { crop: any; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const { item } = await get<{ item: Record<string, unknown> }>(`/api/v1/reference-editor/crop/${encodeURIComponent(crop.id)}`);
      const data = Object.fromEntries(CROP_FIELDS.map((f) => [f.key, item[f.key] ?? null]));
      await post('/api/v1/reference-editor/revisions', { entity: 'crop', entity_id: crop.id, data, note: note.trim() });
      toast('Затвердження запропоновано: його перевірить інша людина, а опублікує адміністратор');
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={`Затвердити як є: ${crop.name}`} onClose={onClose}>
      <p>Значення не змінюються — стануть затвердженими після перевірки іншою людиною й публікації адміністратором. Якщо щось треба виправити, натомість «Запропонувати зміну».</p>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextArea label="Що перевірено" value={note} onInput={setNote} required maxLength={1000} placeholder="Наприклад: звірено цитати за посиланнями; значення відповідають умовам нашого господарства" />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={note.trim().length < 3} onClick={submit}>Запропонувати затвердження</Button>
      </div>
    </Sheet>
  );
}

export function ReferencePage() {
  const loc = useLocation();
  const tab = ['crops', 'sources', 'revisions'].includes(loc.query.get('tab') ?? '') ? loc.query.get('tab')! : 'crops';
  const [reloadKey, setReloadKey] = useState(0);
  const crops = useApi<{ items: any[] }>('/api/v1/reference-editor/crop', [reloadKey]);
  const sources = useApi<{ items: any[] }>('/api/v1/reference-editor/source', [reloadKey]);
  const open = useApi<{ items: any[] }>('/api/v1/reference-editor/revisions?status=open', [reloadKey]);
  const [propose, setPropose] = useState<{ entity: Entity; item: any | null } | null>(null);
  const [hist, setHist] = useState<{ entity: Entity; id: string } | null>(null);
  const [retiring, setRetiring] = useState<any | null>(null);
  const [why, setWhy] = useState<any | null>(null);
  const [approving, setApproving] = useState<any | null>(null);
  const [retireNote, setRetireNote] = useState('');
  const isAdmin = currentProfile()!.user.role === 'admin';
  const bump = () => setReloadKey((k) => k + 1);
  const itemFor = async (entity: Entity, id: string) => {
    try {
      const r = await get<{ item: any }>(`/api/v1/reference-editor/${entity}/${encodeURIComponent(id)}`);
      setPropose({ entity, item: r.item });
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  return (
    <div>
      <PageHead title="Довідники" />
      <p class="muted">
        Кожне агрономічне правило має джерело й версію. Зміни пропонують викладачі й агрономи з обґрунтуванням, перевіряє інша людина,
        публікує адміністратор — і тоді з’являється нова версія. Попередні версії не змінюються й не видаляються: старі записи зберігають версію, за якою їх розраховано.
      </p>
      <Tabs label="Розділи довідників" active={tab} onChange={(t) => setQuery('tab', t)} tabs={[
        { id: 'crops', label: 'Культури' },
        { id: 'sources', label: 'Джерела' },
        { id: 'revisions', label: `Пропозиції${open.data?.items.length ? ` (${open.data.items.length})` : ''}` }
      ]} />
      <TabPanel id={tab}>
        {tab === 'crops' && (
          <>
            <div class="row" style="justify-content:flex-end;margin-bottom:8px"><Button icon="plus" onClick={() => setPropose({ entity: 'crop', item: null })}>Нова культура</Button></div>
            {!crops.data ? <Spinner /> : (
              <div class="table-wrap">
                <table>
                  <thead><tr><th scope="col">Культура</th><th scope="col">Статус</th><th scope="col">Вегетація, днів</th><th scope="col">GDD</th><th scope="col">Джерело</th><th scope="col">Дії</th></tr></thead>
                  <tbody>
                    {crops.data.items.map((c) => (
                      <tr>
                        <th scope="row">{c.name}<div class="small muted"><code>{c.id}</code> · у циклах: {c.cycles_count}</div></th>
                        <td><Badge tone={STATUS_TONE[c.status]}>{STATUS_TEXT[c.status]}</Badge> <span class="small">v{c.version}</span>{c.open_revisions > 0 && <div class="small">пропозицій: {c.open_revisions}</div>}</td>
                        <td>{c.veg_days_min ? (c.veg_days_min === c.veg_days_max ? `≈ ${c.veg_days_min}` : `${c.veg_days_min}–${c.veg_days_max}`) : '—'}</td>
                        <td>{show(c.gdd_required)}</td>
                        <td class="small">{c.source_url ? <a href={c.source_url} target="_blank" rel="noopener noreferrer external">{c.source_title} ↗</a> : c.source_title ?? '—'}{c.param_sources && <div><Button small variant="ghost" onClick={() => setWhy(c)} aria-label={`Звідки числа для культури ${c.name}`}>Звідки числа</Button></div>}</td>
                        <td>
                          <div class="row" style="gap:6px;flex-wrap:wrap">
                            {c.status === 'draft' && c.id !== 'fallow' && <Button small variant="primary" onClick={() => setApproving(c)}>Затвердити як є</Button>}
                            {c.status !== 'retired' && <Button small onClick={() => void itemFor('crop', c.id)}>Запропонувати зміну</Button>}
                            <Button small variant="ghost" onClick={() => setHist({ entity: 'crop', id: c.id })}>Версії</Button>
                            {isAdmin && c.status !== 'retired' && <Button small variant="ghost" onClick={() => { setRetiring(c); setRetireNote(''); }}>Вивести з ужитку</Button>}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        {tab === 'sources' && (
          <>
            <div class="row" style="justify-content:flex-end;margin-bottom:8px"><Button icon="plus" onClick={() => setPropose({ entity: 'source', item: null })}>Нове джерело</Button></div>
            {!sources.data ? <Spinner /> : (
              <div class="table-wrap">
                <table>
                  <thead><tr><th scope="col">Джерело</th><th scope="col">Перевірено</th><th scope="col">Версія</th><th scope="col">Дії</th></tr></thead>
                  <tbody>
                    {sources.data.items.map((s) => (
                      <tr>
                        <th scope="row">{s.title}<div class="small muted">{s.publisher ?? ''}{s.url ? <> · <a href={s.url} target="_blank" rel="noopener noreferrer external">посилання ↗</a></> : ''} · правил: {s.crops_count}</div></th>
                        <td>{fmtDate(s.checked_at)}</td>
                        <td>v{s.version}{s.open_revisions > 0 && <div class="small">пропозицій: {s.open_revisions}</div>}</td>
                        <td><div class="row" style="gap:6px;flex-wrap:wrap"><Button small onClick={() => void itemFor('source', s.id)}>Запропонувати зміну</Button><Button small variant="ghost" onClick={() => setHist({ entity: 'source', id: s.id })}>Версії</Button></div></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        {tab === 'revisions' && <Revisions status="open" reloadKey={reloadKey} onChange={bump} />}
      </TabPanel>
      {propose && <ProposeSheet entity={propose.entity} item={propose.item} onClose={() => setPropose(null)} onDone={() => { setPropose(null); bump(); setQuery('tab', 'revisions'); }} />}
      {hist && <HistorySheet entity={hist.entity} id={hist.id} onClose={() => setHist(null)} />}
      {why && <CropSourcesSheet crop={why} sources={sources.data?.items ?? []} onClose={() => setWhy(null)} />}
      {approving && <ApproveSheet crop={approving} onClose={() => setApproving(null)} onDone={() => { setApproving(null); bump(); setQuery('tab', 'revisions'); }} />}
      {retiring && (
        <Sheet title={`Вивести з ужитку: ${retiring.name}`} onClose={() => setRetiring(null)}>
          <p>Культура зникне з вибору для нових посівів. Наявні записи, які на неї посилаються, збережуться разом зі своєю версією.</p>
          <TextArea label="Причина" value={retireNote} onInput={setRetireNote} required maxLength={1000} />
          <Button variant="danger" onClick={async () => {
            try {
              await post(`/api/v1/reference-editor/crop/${retiring.id}/retire`, { note: retireNote });
              toast('Культуру виведено з ужитку');
              setRetiring(null);
              bump();
            } catch (e) {
              toast(errorMessage(e), 'error');
            }
          }}>Вивести з ужитку</Button>
        </Sheet>
      )}
    </div>
  );
}
