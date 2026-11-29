// Агрокалендар, калькулятори, звіти, синхронізація, меню «Ще».
import { useEffect, useMemo, useState } from 'preact/hooks';
import { errorMessage, post, useApi } from '../lib/api.js';
import { currentProfile, isStaffRole, logout } from '../lib/session.js';
import { useStore } from '../lib/store.js';
import { discardItem, flush, listOutbox, retryItem, syncStore, type OutboxItem } from '../lib/sync.js';
import { fmtDate, fmtDateTime, fmtQty, fmtRange, fmtRelative } from '../lib/format.js';
import { Alert, askConfirm, Badge, Button, Card, Empty, ErrorBox, KV, PageHead, Select, SourceButton, Spinner, Tabs, TextInput, toast } from '../components/ui.js';
import { setQuery, useLocation } from '../lib/router.js';
import { Icon } from '../components/icons.js';
import { EVENT_TYPE_TEXT } from '../../../shared/src/agrocalendar.js';
import { todayIso } from '../../../shared/src/dates.js';
import { CalcInputError, runCalculator } from '../../../shared/src/calculators.js';
import { unitLabel } from '../../../shared/src/units.js';
import { NAV } from '../app.js';

export function CalendarPage() {
  const [days, setDays] = useState('30');
  const { data, loading, error, reload } = useApi<{ items: any[]; today: string }>(`/api/v1/calendar/upcoming?days=${days}`);
  const today = todayIso();
  const byDate = useMemo(() => {
    const m = new Map<string, any[]>();
    for (const e of data?.items ?? []) {
      const k = e.planned_from < today ? 'overdue' : e.planned_from;
      m.set(k, [...(m.get(k) ?? []), e]);
    }
    return [...m.entries()];
  }, [data]);
  return (
    <div>
      <PageHead title="Агрокалендар" actions={<a class="btn" href="/api/v1/me/calendar.ics" download rel="external"><Icon name="download" />Експорт .ics (Google / iCal)</a>} />
      <p class="muted">Календар формується після фактичного посіву: сходи, контроль сходів, огляди, вікно збору. Вимкнені сповіщення не видаляють подій.</p>
      <Select label="Період" value={days} onChange={setDays} options={[{ value: '7', label: '7 днів' }, { value: '30', label: '30 днів' }, { value: '90', label: '90 днів' }, { value: '120', label: '120 днів' }]} />
      <ErrorBox error={error} onRetry={reload} />
      {loading ? <Spinner /> : !byDate.length ? <Empty icon="calendar">Подій у цьому періоді немає.</Empty> : byDate.map(([date, items]) => (
        <Card title={date === 'overdue' ? 'Прострочені' : fmtDate(date)} id={`d-${date}`} headingLevel={2}>
          <ul class="list">
            {items.map((e) => (
              <li>
                <a class="row-link" href={`/fields/${e.field_id}?tab=calendar`}>
                  <Icon name="calendar" />
                  <span class="grow"><span class="title">{e.title}</span><br /><span class="small muted">{EVENT_TYPE_TEXT[e.type as keyof typeof EVENT_TYPE_TEXT]} · {e.field_name}{e.planned_from !== e.planned_to ? ` · ${fmtRange(e.planned_from, e.planned_to)}` : ''}</span></span>
                  {e.is_forecast && <Badge tone="forecast">прогноз</Badge>}
                </a>
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}

export function CalculatorsPage() {
  const defs = useApi<{ items: any[] }>('/api/v1/calculators');
  const saved = useApi<{ items: any[] }>('/api/v1/calculations?limit=20');
  const [active, setActive] = useState<string>('seeding_rate');
  const def = defs.data?.items.find((d) => d.id === active);
  const [values, setValues] = useState<Record<string, string>>({});
  useEffect(() => {
    if (def) setValues(Object.fromEntries(def.inputs.map((i: any) => [i.key, i.default !== undefined ? String(i.default) : ''])));
  }, [active, defs.data]);
  const result = useMemo(() => {
    if (!def) return null;
    const nums: Record<string, number> = {};
    for (const [k, v] of Object.entries(values)) if (v !== '') nums[k] = Number(v.replace(',', '.'));
    try {
      return { r: runCalculator(def.id, nums), e: null as string | null };
    } catch (e) {
      return { r: null, e: e instanceof CalcInputError ? e.message : (e as Error).message };
    }
  }, [values, def]);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await post('/api/v1/calculations', { calculator: active, inputs: values, save: true });
      toast('Розрахунок збережено — його можна відтворити');
      saved.reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <PageHead title="Калькулятори" />
      <p class="muted">Кожен розрахунок показує формулу, кроки, версію методики та джерело. Числа з інших регіонів не переносяться без перевірки.</p>
      {defs.loading ? <Spinner /> : (
        <div class="grid-2">
          <Card title="Оберіть калькулятор" id="pick">
            <div class="chip-row" role="group" aria-label="Калькулятори">
              {defs.data?.items.map((d) => <button type="button" class="chip" aria-pressed={active === d.id} onClick={() => setActive(d.id)}>{d.title}</button>)}
            </div>
            {def && (
              <div style="margin-top:12px">
                <p>{def.description}</p>
                <p class="small"><strong>Формула:</strong> <span class="mono">{def.formula}</span></p>
                {def.inputs.map((i: any) => (
                  <TextInput label={`${i.label}, ${unitLabel(i.unit)}`} value={values[i.key] ?? ''} inputMode="decimal" onInput={(v) => setValues({ ...values, [i.key]: v })} hint={[i.hint, `Діапазон ${i.min}–${i.max}`, i.optional ? 'необов’язково' : null].filter(Boolean).join(' · ')} />
                ))}
              </div>
            )}
          </Card>
          <Card title="Результат" id="result">
            {!result?.r ? <p class="muted" role="status">{result?.e ?? 'Заповніть вхідні дані'}</p> : (
              <div role="status" aria-live="polite">
                {Object.entries(result.r.outputs).map(([, qv]) => <p class="stat"><span class="value">{fmtQty(qv, 2)}</span></p>)}
                <ol class="steps">{result.r.steps.map((s) => <li>{s.label}: <span class="mono">{s.formula}</span> = <strong>{s.value}</strong></li>)}</ol>
                {result.r.warnings.map((w) => <Alert tone="warn">{w}</Alert>)}
                <p class="small muted">Методика {result.r.methodVersion}. {def?.limits}</p>
                <SourceButton title={result.r.source.title} url={result.r.source.url} note={result.r.source.note} />
                <div class="row" style="margin-top:8px"><Button icon="download" busy={busy} onClick={save}>Зберегти розрахунок</Button></div>
              </div>
            )}
          </Card>
        </div>
      )}
      <Card title="Збережені розрахунки" id="saved">
        {saved.loading ? <Spinner /> : !saved.data?.items.length ? <p class="muted">Ще немає.</p> : (
          <ul class="list">{saved.data.items.map((c) => <li style="padding:8px 0"><SavedCalc c={c} /></li>)}</ul>
        )}
      </Card>
    </div>
  );
}

function SavedCalc({ c }: { c: any }) {
  const [check, setCheck] = useState<any>(null);
  return (
    <div>
      <strong>{c.title ?? c.calculator}</strong> <span class="small muted">· {fmtDateTime(c.created_at)} · {c.method_version}{c.field_name ? ` · ${c.field_name}` : ''}</span>
      <div class="small">{Object.values(c.outputs).map((qv: any) => fmtQty(qv)).join(' · ')}</div>
      <Button small variant="ghost" onClick={async () => setCheck(await (await import('../lib/api.js')).get(`/api/v1/calculations/${c.id}`))}>Відтворити</Button>
      {check && <span class={check.reproducible ? 'ok-text' : 'warn-text'} role="status"> {check.note}</span>}
    </div>
  );
}

export function ReportsPage() {
  const loc = useLocation();
  const [season, setSeason] = useState('');
  const list = useApi<{ items: Array<{ id: string; title: string; description: string }> }>('/api/v1/reports');
  const reports = list.data?.items ?? [];
  const id = reports.some((r) => r.id === loc.query.get('report')) ? loc.query.get('report')! : reports[0]?.id ?? 'plan-vs-fact';
  const qs = season ? `season=${season}` : '';
  const { data, loading, error, reload } = useApi<{ title: string; description: string; items: any[]; columns: Array<{ key: string; title: string; type: string }> }>(`/api/v1/reports/${id}${qs ? `?${qs}` : ''}`);
  const years = useMemo(() => [...new Set((data?.items ?? []).map((r) => String(r.season_year ?? '')).filter(Boolean))], [data]);
  const link = (format: string) => `/api/v1/reports/${id}?format=${format}${qs ? `&${qs}` : ''}`;
  return (
    <div>
      <PageHead title="Звіти" actions={<div class="row no-print" style="gap:8px;flex-wrap:wrap">
        <a class="btn" href={link('xlsx')} download rel="external"><Icon name="download" />Excel (XLSX)</a>
        <a class="btn" href={link('csv')} download rel="external"><Icon name="download" />CSV для Excel</a>
        <Button icon="print" onClick={() => window.print()}>Друк / PDF</Button>
      </div>} />
      {reports.length > 1 && <Tabs label="Звіти" tabs={reports.map((r) => ({ id: r.id, label: r.title }))} active={id} onChange={(r) => { setSeason(''); setQuery('report', r); }} />}
      <h2 class="print-only">RODIVA — {data?.title ?? ''}</h2>
      <p class="muted">{data?.description} Експорт — без персональних даних.</p>
      <p class="print-only small">Сформовано {new Date().toLocaleString('uk-UA')}{season ? ` · сезон ${Number(season) - 1}/${season}` : ''}</p>
      {(years.length > 0 || season) && (
        <div class="no-print"><Select label="Сезон" value={season} onChange={setSeason} placeholder="Усі сезони" options={(years.length ? years : [season]).map((y) => ({ value: y, label: `${Number(y) - 1}/${y}` }))} /></div>
      )}
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Spinner /> : !data?.items.length ? <Empty icon="report">Даних для звіту немає.</Empty> : (
        <div class="table-wrap report-table" role="region" aria-label={`Таблиця: ${data.title}`} tabIndex={0}>
          <table>
            <caption class="sr-only">{data.title}</caption>
            <thead><tr>{data.columns.map((c) => <th scope="col">{c.title}</th>)}</tr></thead>
            <tbody>
              {data.items.map((r) => (
                <tr>{data.columns.map((c, i) => {
                  const v = (r as any)[c.key];
                  if (c.key === 'field_name' && r.field_id) return <th scope="row"><a href={`/fields/${r.field_id}`}>{v}</a></th>;
                  if (i === 0 && c.type !== 'date') return <th scope="row">{v ?? '—'}</th>;
                  if (c.key === 'rate_diff_pct' && v !== null) return <td class={Math.abs(v) > 10 ? 'warn-text' : ''}>{v > 0 ? '+' : ''}{v} %</td>;
                  if (c.type === 'date' && v) return <td>{fmtDate(v)}</td>;
                  if (c.type === 'number' && typeof v === 'number') return <td class="num">{v.toLocaleString('uk-UA')}</td>;
                  return <td>{v ?? '—'}</td>;
                })}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data?.items.length ? <p class="small muted">Рядків: {data.items.length}</p> : null}
    </div>
  );
}

const ENTITY_TEXT: Record<string, string> = {
  'observation.create': 'Спостереження', 'operation.fact': 'Факт операції', 'operation.plan': 'План', 'plan.update': 'Зміна плану', 'harvest.create': 'Урожай', 'zone.create': 'Проблемна зона'
};

export function SyncPage() {
  const s = useStore(syncStore);
  const [items, setItems] = useState<OutboxItem[]>([]);
  const refresh = () => void listOutbox().then(setItems);
  useEffect(refresh, [s.pending, s.conflict, s.failed, s.syncing]);
  return (
    <div>
      <PageHead title="Синхронізація" actions={<Button icon="sync" busy={s.syncing} disabled={!s.online} onClick={() => void flush().then(refresh)}>Синхронізувати зараз</Button>} />
      <Card title="Стан" id="state">
        <KV items={[
          ['Мережа', s.online ? <span class="ok-text">є з’єднання</span> : <span class="warn-text">офлайн</span>],
          ['У черзі', s.pending],
          ['Конфлікти', s.conflict],
          ['Відхилені', s.failed],
          ['Остання синхронізація', s.lastSyncAt ? `${fmtDateTime(s.lastSyncAt)} (${fmtRelative(s.lastSyncAt)})` : '—']
        ]} />
        {s.lastError && <Alert tone="warn">{s.lastError}</Alert>}
        <p class="small muted" style="margin-top:8px">Кожен запис має унікальний ідентифікатор події: повторна відправка не створює дублікатів. Фото стискаються й видаляються з пристрою після відправки.</p>
      </Card>
      <Card title="Черга на пристрої" id="queue">
        {!items.length ? <Empty icon="check">Усе надіслано.</Empty> : (
          <ul class="list">
            {items.map((i) => (
              <li style="padding:10px 0">
                <div class="row between">
                  <strong>{i.title}</strong>
                  <Badge tone={i.status === 'pending' ? 'warn' : 'danger'}>{i.status === 'pending' ? 'очікує' : i.status === 'conflict' ? 'конфлікт' : 'відхилено'}</Badge>
                </div>
                <div class="small muted">{ENTITY_TEXT[i.entity]} · створено {fmtDateTime(i.created_at)} · спроб: {i.attempts}{i.photo_ids?.length ? ` · фото: ${i.photo_ids.length}` : ''}</div>
                {i.error && <div class="small danger-text">{i.error}</div>}
                {i.status !== 'pending' && (
                  <div class="row" style="margin-top:6px">
                    {i.status === 'conflict' && i.entity === 'plan.update' && Boolean(i.server) && (
                      <Button small onClick={async () => { await retryItem(i.client_event_id, { version: (i.server as any).version }); refresh(); }}>Залишити мою версію</Button>
                    )}
                    {i.status === 'failed' && <Button small onClick={async () => { await retryItem(i.client_event_id); refresh(); }}>Спробувати ще раз</Button>}
                    <Button small variant="ghost" onClick={async () => { if (await askConfirm('Видалити запис з черги? Дані на цьому пристрої буде втрачено.', { ok: 'Видалити', danger: true })) { await discardItem(i.client_event_id); refresh(); } }}>{i.status === 'conflict' ? 'Взяти серверну (видалити мою)' : 'Видалити з черги'}</Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

export function MorePage() {
  const p = currentProfile()!;
  const items = NAV.filter((n) => !['/', '/fields', '/notifications'].includes(n.href) && (!n.roles || n.roles.includes(p.user.role)));
  return (
    <div>
      <PageHead title="Більше" />
      <Card title={p.user.display_name} id="me">
        <p class="muted">{p.user.role_text} · {p.user.email}</p>
      </Card>
      <Card title="Розділи" id="sections">
        <ul class="list">
          {items.map((i) => <li><a class="row-link" href={i.href}><Icon name={i.icon} /><span class="grow">{i.label}</span><Icon name="chevron" /></a></li>)}
          <li><a class="row-link" href="/sync"><Icon name="sync" /><span class="grow">Синхронізація</span><Icon name="chevron" /></a></li>
          <li><a class="row-link" href="/privacy"><Icon name="lock" /><span class="grow">Приватність</span><Icon name="chevron" /></a></li>
        </ul>
      </Card>
      <Button icon="logout" onClick={() => void logout()}>Вийти</Button>
      {isStaffRole() && <p class="small muted" style="margin-top:12px">Веб-версія — також кабінет викладача й адміністратора на комп’ютері.</p>}
    </div>
  );
}

