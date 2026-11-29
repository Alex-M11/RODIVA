// Склад (ТЗ §5.10, §10.2–10.3): залишки за номенклатурою, партії з чергою FIFO, журнал руху,
// надходження/списання/коригування/сторно, розбіжності, трасування партії до поля й урожаю.
import { useState } from 'preact/hooks';
import { errorMessage, fieldErrors, patch, post, useApi } from '../lib/api.js';
import { navigate, setQuery, useLocation } from '../lib/router.js';
import { fmtDate, fmtDateTime, fmtNum, localDateInput } from '../lib/format.js';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, KV, LinkButton, PageHead, QuantityInput, Select, Sheet, Spinner, StaleNote, TabPanel, Tabs, TextArea, TextInput, qtyOrNull, toast, type QtyValue } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { FarmPicker, useFarm } from '../components/farm.js';
import { LOT_CATEGORIES, MOVEMENT_TEXT, STOCK_STATUS_TEXT, WRITEOFF_REASONS, categoryTitleInv, type LotCategory, type StockStatus } from '../../../shared/src/inventory.js';
import { OPERATION_TYPE_TEXT } from '../../../shared/src/domain.js';
import { unitLabel, type Unit } from '../../../shared/src/units.js';
import { QrSheet } from '../components/qr.js';
import { HistoryPanel } from '../components/history.js';

const qty = (v: number, unit: string) => `${fmtNum(v, 3)} ${unitLabel(unit as Unit)}`;
const statusTone = (s: StockStatus) => (s === 'out' ? 'danger' : s === 'low' ? 'warn' : 'ok');
const expiryBadge = (e: string | null, date?: string | null) =>
  e === 'expired' ? <Badge tone="danger">прострочено{date ? ` ${fmtDate(date)}` : ''}</Badge> : e === 'soon' ? <Badge tone="warn">строк до {fmtDate(date ?? null)}</Badge> : null;

// ── Сторінка складу ──────────────────────────────────────────────────────────
export function InventoryPage() {
  const loc = useLocation();
  const { farmId, farms, setFarm } = useFarm();
  const tab = ['lots', 'movements', 'shortfalls'].includes(loc.query.get('tab') ?? '') ? loc.query.get('tab')! : 'stock';
  const products = useApi<{ items: any[]; can_manage: boolean; today: string }>(farmId ? `/api/v1/farms/${farmId}/products` : null);
  const shortfalls = useApi<{ items: any[] }>(farmId ? `/api/v1/farms/${farmId}/shortfalls` : null);
  const [newProduct, setNewProduct] = useState(false);
  if (!farmId) return <Empty icon="box">Ви ще не належите до жодного господарства.</Empty>;
  const canManage = Boolean(products.data?.can_manage);
  const open = shortfalls.data?.items.length ?? 0;
  return (
    <div>
      <PageHead title="Склад" actions={canManage && (
        <div class="row">
          <LinkButton href={`/inventory/receipt?farm=${farmId}`} variant="primary" icon="plus">Надходження</LinkButton>
          <Button icon="box" onClick={() => setNewProduct(true)}>Новий матеріал</Button>
        </div>
      )}>
        <p class="muted">Партійний облік: кожна витрата прив’язана до операції на полі. Списання — за FIFO (першою витрачається партія, що надійшла раніше).</p>
      </PageHead>
      <FarmPicker farmId={farmId} farms={farms} onChange={setFarm} />
      <Tabs label="Розділи складу" active={tab} onChange={(t) => setQuery('tab', t === 'stock' ? null : t)}
        tabs={[{ id: 'stock', label: 'Залишки' }, { id: 'lots', label: 'Партії' }, { id: 'movements', label: 'Рух запасів' }, { id: 'shortfalls', label: open ? `Розбіжності (${open})` : 'Розбіжності' }]} />
      <TabPanel id={tab}>
        {tab === 'stock' && <StockTab state={products} />}
        {tab === 'lots' && <LotsTab farmId={farmId} />}
        {tab === 'movements' && <MovementsTab farmId={farmId} products={products.data?.items ?? []} />}
        {tab === 'shortfalls' && <ShortfallsTab state={shortfalls} canManage={canManage} onChanged={() => { shortfalls.reload(); products.reload(); }} />}
      </TabPanel>
      {newProduct && <ProductSheet farmId={farmId} onClose={() => setNewProduct(false)} onDone={(id) => navigate(`/inventory/products/${id}`)} />}
    </div>
  );
}

function StockTab({ state }: { state: ReturnType<typeof useApi<{ items: any[]; can_manage: boolean; today: string }>> }) {
  const [cat, setCat] = useState<string>('all');
  if (state.loading) return <Spinner />;
  if (!state.data) return <ErrorBox error={state.error} onRetry={state.reload} />;
  const items = state.data.items.filter((p) => cat === 'all' || p.category === cat);
  const attention = state.data.items.filter((p) => p.status !== 'ok' || p.expired_lots || p.expiring_lots || p.open_shortfalls);
  return (
    <div>
      <StaleNote stale={state.stale} at={state.at} />
      {attention.length > 0 && cat === 'all' && (
        <Alert tone="warn" title={`Потребують уваги: ${attention.length}`}>
          <ul>{attention.slice(0, 6).map((p) => (
            <li><a href={`/inventory/products/${p.id}`}>{p.name}</a>: {[
              p.status !== 'ok' ? STOCK_STATUS_TEXT[p.status as StockStatus] : null,
              p.expired_lots ? `прострочених партій: ${p.expired_lots}` : null,
              p.expiring_lots ? `строк спливає: ${p.expiring_lots}` : null,
              p.open_shortfalls ? `розбіжностей: ${p.open_shortfalls}` : null
            ].filter(Boolean).join(', ')}</li>
          ))}</ul>
        </Alert>
      )}
      <div class="chip-row" role="group" aria-label="Категорія" style="margin-bottom:12px">
        {[{ id: 'all', title: 'Усі' }, ...LOT_CATEGORIES].map((c) => (
          <button type="button" class="chip" aria-pressed={cat === c.id ? 'true' : 'false'} onClick={() => setCat(c.id)}>{c.title}</button>
        ))}
      </div>
      {!items.length ? <Empty icon="box">Матеріалів у цій категорії немає.</Empty> : LOT_CATEGORIES.filter((c) => items.some((p) => p.category === c.id)).map((c) => (
        <Card title={c.title} id={`cat-${c.id}`}>
          <ul class="list">
            {items.filter((p) => p.category === c.id).map((p) => (
              <li>
                <a class="row-link" href={`/inventory/products/${p.id}`}>
                  <Icon name={c.id === 'fuel' ? 'drop' : c.id === 'seed' ? 'sprout' : c.id === 'pesticide' ? 'shield' : 'box'} />
                  <span class="grow">
                    <span class="title">{p.name}</span>
                    <br />
                    <span class="small muted">
                      партій із залишком: {p.lots_active}{p.fifo_next ? ` · далі за FIFO: ${p.fifo_next}` : ''}{p.min_stock_value !== null ? ` · мінімум ${qty(p.min_stock_value, p.unit)}` : ''}
                    </span>
                  </span>
                  <span class="stack" style="align-items:flex-end;gap:4px">
                    <strong>{qty(p.balance, p.unit)}</strong>
                    <span class="row" style="gap:4px;justify-content:flex-end">
                      {p.status !== 'ok' && <Badge tone={statusTone(p.status)}>{STOCK_STATUS_TEXT[p.status as StockStatus]}</Badge>}
                      {p.expired_lots > 0 && <Badge tone="danger">прострочено: {p.expired_lots}</Badge>}
                      {p.expiring_lots > 0 && <Badge tone="warn">строк спливає: {p.expiring_lots}</Badge>}
                    </span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}

function LotsTab({ farmId }: { farmId: string }) {
  const [cat, setCat] = useState<string>('');
  const [onlyActive, setOnlyActive] = useState(true);
  const lots = useApi<{ items: any[] }>(`/api/v1/farms/${farmId}/lots${cat ? `?category=${cat}` : ''}`);
  if (lots.loading) return <Spinner />;
  if (!lots.data) return <ErrorBox error={lots.error} onRetry={lots.reload} />;
  const items = lots.data.items.filter((l) => !onlyActive || l.balance_value > 0.0005);
  return (
    <div>
      <div class="inline-fields">
        <Select label="Категорія" value={cat} onChange={setCat} placeholder="Усі категорії" options={LOT_CATEGORIES.map((c) => ({ value: c.id, label: c.title }))} />
        <div class="field"><span class="label" aria-hidden="true">&nbsp;</span><Checkbox checked={onlyActive} onChange={setOnlyActive} label="Лише із залишком" /></div>
      </div>
      {!items.length ? <Empty icon="box">Партій немає.</Empty> : (
        <div class="table-wrap">
          <table>
            <caption class="sr-only">Партії складу</caption>
            <thead><tr><th scope="col">Партія</th><th scope="col">Матеріал</th><th scope="col">Залишок</th><th scope="col">Надійшла</th><th scope="col">Строк</th><th scope="col">Місце</th></tr></thead>
            <tbody>
              {items.map((l) => (
                <tr>
                  <td><a href={`/inventory/lots/${l.id}`} class="mono">{l.lot_code}</a></td>
                  <td>{l.product_name}<div class="small muted">{categoryTitleInv(l.category)}</div></td>
                  <td>{qty(l.balance_value, l.quantity_unit)}<div class="small muted">з {qty(l.quantity_value, l.quantity_unit)}</div></td>
                  <td>{fmtDate(l.received_at)}</td>
                  <td>{l.expires_at ? <>{fmtDate(l.expires_at)} {expiryBadge(l.expiry)}</> : '—'}</td>
                  <td>{l.storage_location ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function MovementsTab({ farmId, products }: { farmId: string; products: any[] }) {
  const [kind, setKind] = useState('');
  const [product, setProduct] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const qs = new URLSearchParams();
  if (kind) qs.set('kind', kind);
  if (product) qs.set('product_id', product);
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  const url = `/api/v1/farms/${farmId}/movements?${qs}`;
  const mv = useApi<{ items: any[] }>(url);
  return (
    <div>
      <div class="inline-fields">
        <Select label="Вид руху" value={kind} onChange={setKind} placeholder="Усі" options={Object.entries(MOVEMENT_TEXT).map(([value, label]) => ({ value, label }))} />
        <Select label="Матеріал" value={product} onChange={setProduct} placeholder="Усі" options={products.map((p) => ({ value: p.id, label: p.name }))} />
        <TextInput label="З дати" type="date" value={from} onInput={setFrom} />
        <TextInput label="По дату" type="date" value={to} onInput={setTo} />
      </div>
      <div class="row end"><a class="btn small" href={`${url}&format=csv`} download><Icon name="download" /> CSV для Excel</a></div>
      {mv.loading ? <Spinner /> : !mv.data ? <ErrorBox error={mv.error} onRetry={mv.reload} /> : !mv.data.items.length ? <Empty icon="box">Рухів за вибраними умовами немає.</Empty> : (
        <div class="table-wrap">
          <table>
            <caption class="sr-only">Журнал руху запасів</caption>
            <thead><tr><th scope="col">Дата</th><th scope="col">Вид</th><th scope="col">Матеріал / партія</th><th scope="col">Кількість</th><th scope="col">Куди / підстава</th></tr></thead>
            <tbody>
              {mv.data.items.map((m) => (
                <tr>
                  <td>{m.kind === 'receipt' ? fmtDate(m.occurred_at) : fmtDateTime(m.occurred_at)}</td>
                  <td>{m.kind_text}</td>
                  <td>{m.product_name}<div class="small"><a class="mono" href={`/inventory/lots/${m.lot_id}`}>{m.lot_code}</a></div></td>
                  <td class={m.delta_value < 0 ? '' : 'ok-text'}>{m.delta_value > 0 ? '+' : '−'}{qty(Math.abs(m.delta_value), m.unit)}</td>
                  <td>
                    {m.field_id ? <a href={`/fields/${m.field_id}?tab=trace`}>{m.field_name}</a> : null}
                    {m.machine_model ? <span>{m.machine_model} ({m.machine_code})</span> : null}
                    {m.reason && m.kind !== 'fuel' && <div class="small muted">{m.reason}</div>}
                    {m.document_ref && <div class="small muted">Документ: {m.document_ref}</div>}
                    {!m.field_id && m.operation_id && <div class="small muted">операція на полі без вашого доступу</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ShortfallsTab({ state, canManage, onChanged }: { state: ReturnType<typeof useApi<{ items: any[] }>>; canManage: boolean; onChanged: () => void }) {
  const [resolving, setResolving] = useState<any | null>(null);
  if (state.loading) return <Spinner />;
  if (!state.data) return <ErrorBox error={state.error} onRetry={state.reload} />;
  return (
    <div>
      <Alert tone="info">Розбіжність виникає, коли з поля записали витрату більшу, ніж є на залишках. Запис операції зберігається; комірник оформлює надходження чи коригування і розподіляє витрату по партіях.</Alert>
      {!state.data.items.length ? <Empty icon="check">Відкритих розбіжностей немає.</Empty> : (
        <Card title="Відкриті розбіжності" id="shortfalls">
          <ul class="list">
            {state.data.items.map((s) => (
              <li class="row between" style="padding:10px 0;border-bottom:1px solid var(--border)">
                <span class="grow">
                  <strong>{s.product_name}</strong>: не покрито {qty(s.quantity_value, s.unit)}
                  <div class="small muted">{OPERATION_TYPE_TEXT[s.operation_type as keyof typeof OPERATION_TYPE_TEXT] ?? s.operation_type} · <a href={`/fields/${s.field_id}?tab=operations`}>{s.field_name}</a> · {fmtDateTime(s.performed_from)}</div>
                </span>
                {canManage && <Button small onClick={() => setResolving(s)}>Розібрати</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {resolving && <ResolveSheet s={resolving} onClose={() => setResolving(null)} onDone={() => { setResolving(null); onChanged(); }} />}
    </div>
  );
}

function ResolveSheet({ s, onClose, onDone }: { s: any; onClose: () => void; onDone: () => void }) {
  const [action, setAction] = useState<'allocate' | 'dismiss'>('allocate');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await post(`/api/v1/shortfalls/${s.id}/resolve`, { action, note });
      toast(action === 'allocate' ? 'Витрату розподілено по партіях (FIFO)' : 'Розбіжність закрито');
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={`Розбіжність: ${s.product_name}`} onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <p>Не покрито залишками: <strong>{qty(s.quantity_value, s.unit)}</strong>.</p>
      <Select label="Що зробити" value={action} onChange={(v) => setAction(v as 'allocate' | 'dismiss')} options={[
        { value: 'allocate', label: 'Розподілити по партіях за FIFO (після надходження)' },
        { value: 'dismiss', label: 'Закрити без розподілу (облік не підтверджено)' }
      ]} />
      <TextArea label="Пояснення" value={note} onInput={setNote} required hint="Напр.: «надійшла партія ДБ-2026-003 за накладною №…»" />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={note.trim().length < 3} onClick={submit}>Підтвердити</Button>
      </div>
    </Sheet>
  );
}

// ── Номенклатура ─────────────────────────────────────────────────────────────
function ProductSheet({ farmId, onClose, onDone }: { farmId: string; onClose: () => void; onDone: (id: string) => void }) {
  const [category, setCategory] = useState<LotCategory>('fertilizer');
  const [name, setName] = useState('');
  const [unit, setUnit] = useState<'kg' | 'l' | 'pcs'>('kg');
  const [min, setMin] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ id: string }>(`/api/v1/farms/${farmId}/products`, { category, name, unit, min_stock: min ? Number(min.replace(',', '.')) : null });
      toast('Матеріал додано до номенклатури');
      onDone(r.id);
    } catch (e) {
      setErr(errorMessage(e));
      setErrors(fieldErrors(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="Новий матеріал" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <Select label="Категорія" value={category} onChange={(v) => { setCategory(v as LotCategory); if (v === 'fuel' || v === 'pesticide') setUnit('l'); }} options={LOT_CATEGORIES.map((c) => ({ value: c.id, label: c.title }))} />
      <TextInput label="Назва" value={name} onInput={setName} required error={errors.name} hint="Партії одного матеріалу обліковуються разом і витрачаються за FIFO." />
      <div class="inline-fields">
        <Select label="Одиниця обліку" value={unit} onChange={(v) => setUnit(v as 'kg' | 'l' | 'pcs')} options={[{ value: 'kg', label: 'кілограми (партії можна вносити в тоннах)' }, { value: 'l', label: 'літри' }, { value: 'pcs', label: 'штуки' }]} />
        <TextInput label={`Мінімальний запас, ${unitLabel(unit)}`} value={min} onInput={setMin} inputMode="decimal" hint="Нижче — нагадування комірнику" />
      </div>
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={name.trim().length < 2} onClick={submit}>Додати</Button>
      </div>
    </Sheet>
  );
}

export function ProductPage({ id }: { id: string }) {
  const { data, loading, error, reload, stale, at } = useApi<any>(`/api/v1/products/${id}`);
  const [editing, setEditing] = useState(false);
  const [qr, setQr] = useState(false);
  if (loading) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const p = data.product;
  return (
    <div>
      <PageHead title={p.name} back={{ href: `/inventory?farm=${p.farm_id}`, label: 'Склад' }} actions={data.can_manage && (
        <div class="row">
          <LinkButton href={`/inventory/receipt?farm=${p.farm_id}&product_id=${p.id}`} variant="primary" icon="plus">Надходження</LinkButton>
          <Button icon="edit" onClick={() => setEditing(true)}>Змінити</Button>
          <Button icon="qr" onClick={() => setQr(true)}>QR</Button>
        </div>
      )}>
        <p class="muted">{categoryTitleInv(p.category)}{p.crop_name ? ` · ${p.crop_name}` : ''}{p.variety_name ? ` · ${p.variety_name}` : ''}{p.archived_at ? ' · в архіві' : ''}</p>
      </PageHead>
      <StaleNote stale={stale} at={at} />
      <div class="grid-2">
        <Card title="Залишок" id="balance">
          <p style="font-size:1.6em;margin:0"><strong>{qty(data.balance, p.unit)}</strong> <Badge tone={statusTone(data.status)}>{STOCK_STATUS_TEXT[data.status as StockStatus]}</Badge></p>
          <KV items={[['Мінімальний запас', p.min_stock_value !== null ? qty(p.min_stock_value, p.unit) : 'не задано'], ['Одиниця обліку', unitLabel(p.unit)], ['Примітки', p.notes ?? '—']]} />
        </Card>
        <FifoPreview product={p} />
      </div>
      <Card title="Партії в черзі FIFO" id="lots">
        <p class="small muted">Номер — черговість витрати. Прострочені й порожні партії в розподіл не потрапляють.</p>
        {!data.lots.length ? <Empty icon="box">Партій ще не було.</Empty> : (
          <ol class="list">
            {data.lots.map((l: any) => (
              <li>
                <a class="row-link" href={`/inventory/lots/${l.id}`}>
                  <span class="badge" aria-label={l.fifo_rank ? `черга ${l.fifo_rank}` : 'поза чергою'} style="min-width:2.2em;justify-content:center">{l.fifo_rank ?? '—'}</span>
                  <span class="grow"><span class="mono">{l.lot_code}</span><br /><span class="small muted">надійшла {fmtDate(l.received_at ?? l.created_at)}{l.storage_location ? ` · ${l.storage_location}` : ''}</span></span>
                  <span class="stack" style="align-items:flex-end;gap:4px"><strong>{qty(l.balance, l.unit)}</strong>{expiryBadge(l.expiry, l.expires_at)}</span>
                </a>
              </li>
            ))}
          </ol>
        )}
      </Card>
      <Card title="Останній рух" id="movements">
        <MovementList items={data.movements} showLot />
      </Card>
      <HistoryPanel type="product" id={p.id} />
      {qr && <QrSheet title={p.name} subtitle="Склад: залишок, партії, рух" path={`/inventory/products/${p.id}`} onClose={() => setQr(false)} />}
      {editing && <ProductEdit p={p} balance={data.balance} onClose={() => setEditing(false)} onDone={() => { setEditing(false); reload(); }} />}
    </div>
  );
}

function FifoPreview({ product }: { product: any }) {
  const [q, setQ] = useState<QtyValue>({ value: '', unit: product.unit === 'kg' ? 'kg' : product.unit });
  const [res, setRes] = useState<any | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    const v = qtyOrNull(q);
    if (!v) return;
    setBusy(true);
    try {
      setRes(await post(`/api/v1/products/${product.id}/allocation-preview`, { quantity: v }));
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const units: Unit[] = product.unit === 'kg' ? ['kg', 't'] : [product.unit];
  return (
    <Card title="Перевірити розподіл FIFO" id="fifo">
      <p class="small muted">Навчальний інструмент: з яких партій спишеться потрібна кількість. Нічого не змінює.</p>
      <div class="search-row">
        <QuantityInput label="Кількість" value={q} onChange={setQ} units={units} />
        <Button busy={busy} onClick={run} disabled={!qtyOrNull(q)}>Показати</Button>
      </div>
      {res && (
        <div role="status" aria-live="polite">
          {res.allocations.length ? <ol>{res.allocations.map((a: any) => <li><span class="mono">{a.lot_code}</span> — {qty(a.quantity.value, a.quantity.unit)}</li>)}</ol> : <p>Жодна партія не підходить.</p>}
          {res.shortfall && <p class="warn-text">Не вистачить: {qty(res.shortfall.value, res.shortfall.unit)}</p>}
          {res.skipped.filter((s: any) => s.reason === 'expired').length > 0 && <p class="small muted">Пропущено прострочені: {res.skipped.filter((s: any) => s.reason === 'expired').map((s: any) => s.lot_code).join(', ')}</p>}
        </div>
      )}
    </Card>
  );
}

function ProductEdit({ p, balance, onClose, onDone }: { p: any; balance: number; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(p.name);
  const [min, setMin] = useState(p.min_stock_value !== null ? String(p.min_stock_value) : '');
  const [notes, setNotes] = useState(p.notes ?? '');
  const [regNo, setRegNo] = useState(p.registry_number ?? '');
  const reg = useApi<any>(p.category === 'pesticide' && regNo.trim().length >= 3 ? `/api/v1/registry/by-number/${encodeURIComponent(regNo.trim())}` : null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async (archived?: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      await patch(`/api/v1/products/${p.id}`, { version: p.version, name, min_stock: min ? Number(min.replace(',', '.')) : null, notes: notes || null, ...(p.category === 'pesticide' ? { registry_number: regNo.trim() || null } : {}), ...(archived === undefined ? {} : { archived }) });
      toast('Збережено');
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="Картка матеріалу" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label="Назва" value={name} onInput={setName} required />
      <TextInput label={`Мінімальний запас, ${unitLabel(p.unit)}`} value={min} onInput={setMin} inputMode="decimal" />
      <TextArea label="Примітки" value={notes} onInput={setNotes} />
      {p.category === 'pesticide' && (
        <>
          <TextInput label="№ у державному реєстрі" value={regNo} onInput={setRegNo} hint="Склад звірятиме чинність реєстрації й нагадає, якщо її скасують або не продовжать" />
          {reg.data && <p class="small ok-text">У чинній редакції: {reg.data.product.name}{reg.data.product.validity.valid ? '' : ` — ${reg.data.product.validity.reason}`}</p>}
          {reg.error && regNo.trim().length >= 3 && <p class="small warn-text">{reg.error.message}</p>}
        </>
      )}
      <div class="row between">
        {p.archived_at ? <Button onClick={() => save(false)} busy={busy}>Повернути з архіву</Button>
          : <Button variant="ghost" disabled={balance > 0.0005} onClick={() => save(true)} busy={busy} title={balance > 0.0005 ? 'Спершу спишіть залишок' : undefined}>В архів</Button>}
        <div class="row">
          <Button onClick={onClose}>Скасувати</Button>
          <Button variant="primary" busy={busy} onClick={() => save()}>Зберегти</Button>
        </div>
      </div>
    </Sheet>
  );
}

function MovementList({ items, showLot, canManage, onReverse }: { items: any[]; showLot?: boolean; canManage?: boolean; onReverse?: (m: any) => void }) {
  if (!items.length) return <Empty icon="box">Руху ще не було.</Empty>;
  return (
    <ul class="list">
      {items.map((m) => (
        <li style="padding:8px 0;border-bottom:1px solid var(--border)">
          <div class="row between">
            <span><strong>{m.kind_text ?? MOVEMENT_TEXT[m.kind as keyof typeof MOVEMENT_TEXT]}</strong>{showLot && <> · <a class="mono" href={`/inventory/lots/${m.lot_id}`}>{m.lot_code}</a></>}</span>
            <strong class={m.delta_value > 0 ? 'ok-text' : ''}>{m.delta_value > 0 ? '+' : '−'}{qty(Math.abs(m.delta_value), m.unit)}</strong>
          </div>
          <div class="small muted">
            {m.kind === 'receipt' ? fmtDate(m.occurred_at) : fmtDateTime(m.occurred_at)}{m.author_name ? ` · ${m.author_name}` : ''}
            {m.field_name ? <> · <a href={`/fields/${m.field_id}?tab=trace`}>{m.field_name}</a></> : null}
            {m.machine_model ? <> · <a href={`/machinery/${m.machinery_id}`}>{m.machine_model} ({m.machine_code})</a></> : null}
          </div>
          {m.reason && !(m.kind === 'fuel' && m.machine_model) && <div class="small">{m.reason}</div>}
          {m.document_ref && <div class="small muted">Документ: {m.document_ref}</div>}
          {m.reversed_by && <Badge>сторновано</Badge>}
          {canManage && onReverse && !m.reversed_by && ['receipt', 'writeoff', 'adjustment'].includes(m.kind) && (
            <Button small variant="ghost" onClick={() => onReverse(m)}>Сторнувати</Button>
          )}
        </li>
      ))}
    </ul>
  );
}

// ── Партія ──────────────────────────────────────────────────────────────────
export function LotPage({ id }: { id: string }) {
  const { data, loading, error, reload, stale, at } = useApi<any>(`/api/v1/lots/${id}`);
  const [move, setMove] = useState<'writeoff' | 'adjustment' | null>(null);
  const [reversing, setReversing] = useState<any | null>(null);
  const [qr, setQr] = useState(false);
  if (loading) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const l = data.lot;
  const certSource: Record<string, string> = { registry: 'державний реєстр', paper: 'паперовий документ', none: 'немає' };
  const usages = data.usages.filter((u: any) => !u.reversed_at);
  return (
    <div>
      <PageHead title={`Партія ${l.lot_code}`} back={{ href: `/inventory/products/${l.product_id}`, label: l.product_name }} actions={(
        <div class="row">
          {data.can_manage && data.balance?.value > 0.0005 && <Button onClick={() => setMove('writeoff')}>Списати</Button>}
          {data.can_manage && data.balance?.value > 0.0005 && <Button variant="ghost" onClick={() => setMove('adjustment')}>Коригування</Button>}
          <Button icon="qr" onClick={() => setQr(true)}>QR</Button>
        </div>
      )}>
        <p class="muted">{l.product_name} · {categoryTitleInv(l.category)}</p>
      </PageHead>
      <StaleNote stale={stale} at={at} />
      {l.expiry === 'expired' && <Alert tone="danger" title="Строк придатності минув">Партія не використовується в розподілі FIFO. Оформіть списання з причиною «Минув строк придатності».</Alert>}
      <div class="grid-2">
        <Card title="Залишок і документи" id="lot">
          <p style="font-size:1.6em;margin:0"><strong>{data.balance ? qty(data.balance.value, data.balance.unit) : '—'}</strong> <span class="small muted">з {qty(l.quantity_value, l.quantity_unit)}</span></p>
          <KV items={[
            ['Надійшла', fmtDate(l.received_at)],
            ['Строк придатності', l.expires_at ? <>{fmtDate(l.expires_at)} {expiryBadge(l.expiry)}</> : '—'],
            ['Місце зберігання', l.storage_location ?? '—'],
            ['Документ надходження', l.document_ref ?? '—'],
            ...(l.category === 'seed' ? [
              ['Сертифікат', l.certificate_number ?? '—'],
              ['Джерело сертифіката', `${certSource[l.certificate_source] ?? l.certificate_source}${l.certificate_checked_at ? `, перевірено ${fmtDate(l.certificate_checked_at)}` : ''}`],
              ['Запис у реєстрі', l.certificate_ref ?? '—'],
              ['Схожість (заявлена)', l.declared_germination_pct !== null ? `${fmtNum(l.declared_germination_pct)} %` : '—'],
              ['Маса 1000 насінин', l.tsw_g !== null ? `${fmtNum(l.tsw_g)} г` : '—']
            ] as Array<[string, string]> : [])
          ]} />
        </Card>
        <Card title="Де використано" id="trace">
          {!usages.length && !data.hidden_usages ? <p class="muted">Партію ще не витрачали на операції.</p> : (
            <ul class="list">
              {usages.map((u: any) => (
                <li style="padding:6px 0">
                  <a href={`/fields/${u.field_id}?tab=trace`}>{u.field_name}</a> · {OPERATION_TYPE_TEXT[u.type as keyof typeof OPERATION_TYPE_TEXT] ?? u.type} · {fmtDate(u.performed_from)}
                  <div class="small muted">{u.crop_name}, {u.season_title ?? `сезон ${u.season_year}`} · {qty(u.quantity_value, u.quantity_unit)}{u.allocation === 'fifo' ? ' (FIFO)' : ''}{u.machinery_snapshot?.model ? ` · ${u.machinery_snapshot.model}` : ''}{u.operator_name ? ` · ${u.operator_name}` : ''}</div>
                </li>
              ))}
            </ul>
          )}
          {data.hidden_usages && <p class="small muted">Ще {data.hidden_usages.count} витрат(и) на полях без вашого доступу: {qty(data.hidden_usages.quantity, data.hidden_usages.unit)}.</p>}
          {data.harvests.length > 0 && (
            <>
              <h3 style="margin-top:12px">Отриманий урожай</h3>
              <ul class="list">{data.harvests.map((h: any) => <li style="padding:4px 0">{h.field_name}: {qty(h.quantity_value, h.quantity_unit)}, {fmtNum(h.yield_t_ha)} т/га{h.moisture_pct !== null ? `, вологість ${fmtNum(h.moisture_pct)} %` : ''} · {fmtDate(h.harvested_on)}</li>)}</ul>
            </>
          )}
        </Card>
      </div>
      <Card title="Рух партії" id="movements">
        <MovementList items={[...data.movements].reverse()} canManage={data.can_manage} onReverse={setReversing} />
      </Card>
      <HistoryPanel type="input_lot" id={l.id} />
      {qr && <QrSheet title={`Партія ${l.lot_code}`} subtitle={`${l.product_name} · склад`} path={`/inventory/lots/${l.id}`} onClose={() => setQr(false)} />}
      {move && <MovementSheet lot={l} kind={move} onClose={() => setMove(null)} onDone={() => { setMove(null); reload(); }} />}
      {reversing && <ReverseSheet m={reversing} onClose={() => setReversing(null)} onDone={() => { setReversing(null); reload(); }} />}
    </div>
  );
}

function MovementSheet({ lot, kind, onClose, onDone }: { lot: any; kind: 'writeoff' | 'adjustment'; onClose: () => void; onDone: () => void }) {
  const units: Unit[] = lot.quantity_unit === 't' || lot.quantity_unit === 'kg' ? ['kg', 't'] : [lot.quantity_unit];
  const [q, setQ] = useState<QtyValue>({ value: '', unit: lot.quantity_unit });
  const [direction, setDirection] = useState<'plus' | 'minus'>('minus');
  const [code, setCode] = useState<string>(lot.expiry === 'expired' ? 'expired' : '');
  const [reason, setReason] = useState('');
  const [doc, setDoc] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await post(`/api/v1/lots/${lot.id}/movements`, { kind, quantity: qtyOrNull(q), direction: kind === 'adjustment' ? direction : undefined, reason_code: kind === 'writeoff' ? code : undefined, reason, document_ref: doc || null });
      toast(kind === 'writeoff' ? 'Списання оформлено' : 'Коригування оформлено');
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={kind === 'writeoff' ? `Списання: ${lot.lot_code}` : `Коригування: ${lot.lot_code}`} onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      {kind === 'adjustment' && <Select label="Напрям" value={direction} onChange={(v) => setDirection(v as 'plus' | 'minus')} options={[{ value: 'minus', label: 'Зменшити (фактично менше, ніж в обліку)' }, { value: 'plus', label: 'Збільшити (фактично більше)' }]} />}
      {kind === 'writeoff' && <Select label="Причина" value={code} onChange={setCode} required placeholder="Оберіть причину" options={WRITEOFF_REASONS.map((r) => ({ value: r.id, label: r.title }))} />}
      <QuantityInput label="Кількість" value={q} onChange={setQ} units={units} required />
      <TextArea label={kind === 'writeoff' ? 'Пояснення (акт, обставини)' : 'Підстава (інвентаризація)'} value={reason} onInput={setReason} required />
      <TextInput label="Документ" value={doc} onInput={setDoc} hint="Номер акта чи накладної — для аудиту" />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={!qtyOrNull(q) || reason.trim().length < 3 || (kind === 'writeoff' && !code)} onClick={submit}>Оформити</Button>
      </div>
    </Sheet>
  );
}

function ReverseSheet({ m, onClose, onDone }: { m: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Sheet title="Сторнувати запис" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <p>{m.kind_text}: {m.delta_value > 0 ? '+' : '−'}{qty(Math.abs(m.delta_value), m.unit)} від {fmtDateTime(m.occurred_at)}. Запис не видаляється — додається протилежний рух.</p>
      <TextArea label="Причина сторно" value={reason} onInput={setReason} required />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={reason.trim().length < 3} onClick={async () => {
          setBusy(true);
          try {
            await post(`/api/v1/movements/${m.id}/reverse`, { reason });
            toast('Сторно оформлено');
            onDone();
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}>Сторнувати</Button>
      </div>
    </Sheet>
  );
}

// ── Надходження (нова партія) ────────────────────────────────────────────────
export function ReceiptPage() {
  const loc = useLocation();
  const { farmId } = useFarm();
  const products = useApi<{ items: any[] }>(farmId ? `/api/v1/farms/${farmId}/products` : null);
  const crops = useApi<{ crops: any[]; varieties: any[] }>('/api/v1/reference/crops');
  const [productId, setProductId] = useState(loc.query.get('product_id') ?? '');
  const [category, setCategory] = useState<LotCategory>('fertilizer');
  const [name, setName] = useState('');
  const [cropId, setCropId] = useState('');
  const [varietyId, setVarietyId] = useState('');
  const [code, setCode] = useState('');
  const [q, setQ] = useState<QtyValue>({ value: '', unit: 'kg' });
  const [received, setReceived] = useState(localDateInput());
  const [expires, setExpires] = useState('');
  const [storage, setStorage] = useState('');
  const [doc, setDoc] = useState('');
  const [certSource, setCertSource] = useState<'none' | 'paper' | 'registry'>('none');
  const [certNumber, setCertNumber] = useState('');
  const [certRef, setCertRef] = useState('');
  const [certChecked, setCertChecked] = useState('');
  const [germ, setGerm] = useState('');
  const [tsw, setTsw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  if (products.loading) return <Spinner />;
  const product = products.data?.items.find((p) => p.id === productId) ?? null;
  const cat: string = product?.category ?? category;
  const unit: string = product?.unit ?? (cat === 'fuel' || cat === 'pesticide' ? 'l' : 'kg');
  const units: Unit[] = unit === 'kg' ? ['kg', 't'] : [unit as Unit];
  const num = (s: string) => (s.trim() ? Number(s.replace(',', '.')) : null);
  const qv: QtyValue = units.includes(q.unit as Unit) ? q : { ...q, unit: units[0] };
  const submit = async (ev: Event) => {
    ev.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ id: string }>(`/api/v1/farms/${farmId}/lots`, {
        product_id: productId || null,
        category: productId ? undefined : category,
        name: productId ? undefined : name,
        crop_id: cat === 'seed' ? cropId || null : null,
        variety_id: cat === 'seed' ? varietyId || null : null,
        lot_code: code,
        quantity: qtyOrNull(qv),
        received_at: received || null,
        expires_at: expires || null,
        storage_location: storage || null,
        document_ref: doc || null,
        certificate_source: cat === 'seed' ? certSource : 'none',
        certificate_number: certNumber || null,
        certificate_ref: certRef || null,
        certificate_checked_at: certSource !== 'none' ? certChecked || null : null,
        declared_germination_pct: num(germ),
        tsw_g: num(tsw)
      });
      toast(`Партію ${code} прийнято на склад`);
      navigate(`/inventory/lots/${r.id}`);
    } catch (e) {
      setErr(errorMessage(e));
      setErrors(fieldErrors(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="narrow">
      <PageHead title="Надходження на склад" back={{ href: `/inventory?farm=${farmId}`, label: 'Склад' }} />
      <form onSubmit={submit} noValidate>
        {err && <Alert tone="danger" title="Не збережено">{err}</Alert>}
        <Card title="Що надійшло" id="what">
          <Select label="Матеріал" value={productId} onChange={setProductId} placeholder="Новий матеріал (вказати нижче)" options={(products.data?.items ?? []).map((p) => ({ value: p.id, label: `${p.name} · ${categoryTitleInv(p.category)}` }))} />
          {!productId && (
            <div class="inline-fields">
              <Select label="Категорія" value={category} onChange={(v) => setCategory(v as LotCategory)} options={LOT_CATEGORIES.map((c) => ({ value: c.id, label: c.title }))} />
              <TextInput label="Назва матеріалу" value={name} onInput={setName} required error={errors.name} />
            </div>
          )}
          {cat === 'seed' && !productId && (
            <div class="inline-fields">
              <Select label="Культура" value={cropId} onChange={(v) => { setCropId(v); setVarietyId(''); }} placeholder="—" options={(crops.data?.crops ?? []).map((c) => ({ value: c.id, label: c.name }))} />
              <Select label="Сорт / гібрид" value={varietyId} onChange={setVarietyId} placeholder="—" options={(crops.data?.varieties ?? []).filter((v) => v.crop_id === cropId).map((v) => ({ value: v.id, label: v.name }))} />
            </div>
          )}
          <div class="inline-fields">
            <TextInput label="Код партії" value={code} onInput={setCode} required error={errors.lot_code} hint="Як на етикетці або внутрішній" />
            <QuantityInput label="Кількість" value={qv} onChange={setQ} units={units} required error={errors.quantity} />
          </div>
        </Card>
        <Card title="Документи й зберігання" id="docs">
          <div class="inline-fields">
            <TextInput label="Дата надходження" type="date" value={received} onInput={setReceived} error={errors.received_at} />
            <TextInput label="Строк придатності" type="date" value={expires} onInput={setExpires} error={errors.expires_at} hint="Прострочені партії не витрачаються за FIFO" />
          </div>
          <TextInput label="Місце зберігання" value={storage} onInput={setStorage} />
          <TextInput label="Документ надходження" value={doc} onInput={setDoc} hint="Накладна, ТТН, акт" />
        </Card>
        {cat === 'seed' && (
          <Card title="Посівні якості й сертифікат" id="cert">
            <Select label="Джерело сертифіката" value={certSource} onChange={(v) => setCertSource(v as 'none' | 'paper' | 'registry')} options={[{ value: 'none', label: 'Немає документа' }, { value: 'paper', label: 'Паперовий документ / протокол лабораторії' }, { value: 'registry', label: 'Запис у державному реєстрі' }]} hint="Номер як звичайний текст недостатній — фіксується джерело й дата перевірки (ТЗ §7.2)" />
            {certSource !== 'none' && (
              <div class="inline-fields">
                <TextInput label="Номер сертифіката" value={certNumber} onInput={setCertNumber} />
                <TextInput label="Дата перевірки" type="date" value={certChecked} onInput={setCertChecked} required error={errors.certificate_checked_at} />
              </div>
            )}
            {certSource === 'registry' && <TextInput label="Посилання на запис реєстру" value={certRef} onInput={setCertRef} required error={errors.certificate_ref} />}
            <div class="inline-fields">
              <TextInput label="Схожість, %" value={germ} onInput={setGerm} inputMode="decimal" />
              <TextInput label="Маса 1000 насінин, г" value={tsw} onInput={setTsw} inputMode="decimal" />
            </div>
          </Card>
        )}
        <div class="row end">
          <LinkButton href={`/inventory?farm=${farmId}`}>Скасувати</LinkButton>
          <Button type="submit" variant="primary" busy={busy} disabled={!code.trim() || !qtyOrNull(qv) || (!productId && name.trim().length < 2)}>Прийняти на склад</Button>
        </div>
      </form>
    </div>
  );
}
