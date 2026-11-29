// Супутниковий моніторинг у клієнті (ТЗ §5.12, §11.3): вкладка поля (динаміка NDVI, зони, історія знімків
// з метаданими, аномалії «потрібен огляд») і сторінка огляду всіх полів. Графік має таблицю-альтернативу.
import { useEffect, useRef, useState } from 'preact/hooks';
import { errorMessage, post, useApi } from '../lib/api.js';
import { fmtDate, fmtDateTime } from '../lib/format.js';
import { Alert, Badge, Button, Card, Empty, ErrorBox, LinkButton, PageHead, Sheet, Spinner, TextArea, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import type { FieldTabProps } from './field-detail.js';
import { QUALITY_TEXT, ZONES, fmtNdvi, ndviContext } from '../../../shared/src/satellite.js';

type Quality = 'good' | 'partial' | 'poor' | 'failed' | 'pending';

interface Scene {
  id: string;
  provider: string;
  scene_id: string;
  captured_at: string;
  cloud_pct: number | null;
  field_cloud_pct: number | null;
  valid_pct: number | null;
  quality: Quality;
  ndvi_mean: number | null;
  ndvi_median: number | null;
  ndvi_p10: number | null;
  ndvi_p90: number | null;
  pixels_total: number | null;
  pixels_valid: number | null;
  zones: Array<{ id: string; label: string; mean: number | null; count: number }> | null;
  meta: Record<string, any>;
  error: string | null;
}

interface Anomaly {
  id: string;
  kind: 'drop' | 'zone';
  zone: string | null;
  text: string;
  status: 'open' | 'reviewed' | 'dismissed';
  review_note: string | null;
  reviewed_at: string | null;
  reviewed_by_name: string | null;
  captured_at: string;
  created_at: string;
}

interface SatResp {
  enabled: boolean;
  has_boundary: boolean;
  source: { id: string; title: string; url: string | null; license: string; license_url: string | null };
  demo: boolean;
  method: { formula: string; bands: string; mask: string; aggregation: string; limitations: string[] };
  disclaimer: string;
  timezone: string;
  latest: Scene | null;
  context: string | null;
  trend: { delta: number; days: number; text: string } | null;
  series: Array<{ id: string; date: string; quality: Quality; mean: number | null; median: number | null; valid_pct: number | null }>;
  scenes: Scene[];
  anomalies: Anomaly[];
  last_refresh: { started_at: string; finished_at: string | null; result: any; error: string | null; source: string } | null;
  can_refresh: boolean;
  can_review: boolean;
}

const QUALITY_TONE: Record<Quality, 'ok' | 'warn' | 'danger' | 'default'> = { good: 'ok', partial: 'warn', poor: 'danger', failed: 'danger', pending: 'default' };
const usable = (q: Quality) => q === 'good' || q === 'partial';
const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(v)} %`);
const dm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
const PLATFORM: Record<string, string> = { 'sentinel-2a': 'Sentinel-2A', 'sentinel-2b': 'Sentinel-2B', 'sentinel-2c': 'Sentinel-2C' };

/** Колір клітинки зони: однотонна шкала (світліше — менше зеленої маси, темніше — більше). */
function zoneFill(v: number | null): string {
  if (v === null) return 'var(--surface-2)';
  const p = Math.round(Math.max(0, Math.min(1, v)) * 100);
  return `color-mix(in oklab, var(--ndvi-hi) ${p}%, var(--ndvi-lo))`;
}

// ── Графік динаміки NDVI ─────────────────────────────────────────────────────
export function NdviChart({ series }: { series: SatResp['series'] }) {
  const pts = series.filter((p) => usable(p.quality) && p.mean !== null);
  const skipped = series.filter((p) => !usable(p.quality));
  const [active, setActive] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const boxRef = useRef<HTMLElement>(null);
  // ширина в пікселях екрана: підписи лишаються 12 px і на телефоні, а не масштабуються разом з графіком
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setW(Math.max(280, Math.round(el.clientWidth))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = W < 480 ? 200 : 240, L = 36, R = 44, T = 16, B = 34;
  const all = series.map((p) => Date.parse(`${p.date}T00:00:00Z`));
  const t0 = Math.min(...all);
  const t1 = Math.max(...all, t0 + 86400000);
  const x = (d: string) => L + ((Date.parse(`${d}T00:00:00Z`) - t0) / (t1 - t0)) * (W - L - R);
  const y = (v: number) => T + (1 - Math.max(0, Math.min(1, v))) * (H - T - B);
  if (!pts.length) return <p class="muted">Ще немає придатних (безхмарних) знімків для графіка.</p>;
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.date).toFixed(1)},${y(p.mean as number).toFixed(1)}`).join(' ');
  const ticks = [0, 0.2, 0.4, 0.6, 0.8, 1];
  const maxTicks = Math.max(2, Math.floor((W - L - R) / 56));
  const xTicks = pts.length <= maxTicks ? pts : pts.filter((_, i) => i % Math.ceil(pts.length / maxTicks) === 0 || i === pts.length - 1);
  const last = pts[pts.length - 1];
  const pick = (clientX: number) => {
    const svg = svgRef.current;
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    const px = ((clientX - r.left) / r.width) * W;
    let best = 0;
    pts.forEach((p, i) => {
      if (Math.abs(x(p.date) - px) < Math.abs(x(pts[best].date) - px)) best = i;
    });
    setActive(best);
  };
  const a = active !== null ? pts[active] : null;
  return (
    <figure class="ndvi-chart" ref={boxRef}>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        width={W}
        height={H}
        role="img"
        tabIndex={0}
        aria-label={`Динаміка середнього NDVI поля: ${pts.length} придатних знімків, останній ${fmtDate(last.date)} — ${fmtNdvi(last.mean)}. Таблиця значень нижче.`}
        onPointerMove={(e) => pick(e.clientX)}
        onPointerLeave={() => setActive(null)}
        onFocus={() => setActive(pts.length - 1)}
        onBlur={() => setActive(null)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') { e.preventDefault(); setActive((i) => Math.max(0, (i ?? pts.length) - 1)); }
          if (e.key === 'ArrowRight') { e.preventDefault(); setActive((i) => Math.min(pts.length - 1, (i ?? -1) + 1)); }
        }}
      >
        {ticks.map((t) => (
          <g>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} class="grid" />
            <text x={L - 6} y={y(t) + 4} class="tick" text-anchor="end">{t === 0 || t === 1 ? String(t) : t.toFixed(1).replace('.', ',')}</text>
          </g>
        ))}
        {xTicks.map((p) => <text x={x(p.date)} y={H - 12} class="tick" text-anchor="middle">{dm(p.date)}</text>)}
        {skipped.map((p) => <line x1={x(p.date)} x2={x(p.date)} y1={H - B + 2} y2={H - B + 8} class="skip"><title>{`${fmtDate(p.date)}: ${QUALITY_TEXT[p.quality]}`}</title></line>)}
        <path d={line} class="series" />
        {pts.map((p) => <circle cx={x(p.date)} cy={y(p.mean as number)} r={4} class={p.quality === 'partial' ? 'pt partial' : 'pt'} />)}
        <text x={x(last.date) + 8} y={y(last.mean as number) + 4} class="end-label">{fmtNdvi(last.mean)}</text>
        {a && (
          <g aria-hidden="true">
            <line x1={x(a.date)} x2={x(a.date)} y1={T} y2={H - B} class="crosshair" />
            <circle cx={x(a.date)} cy={y(a.mean as number)} r={6} class="pt active" />
          </g>
        )}
      </svg>
      {a && (
        <div class="ndvi-tip" role="status" style={{ left: `${x(a.date)}px`, transform: x(a.date) > W * 0.6 ? 'translateX(-100%)' : x(a.date) < W * 0.25 ? 'none' : 'translateX(-50%)' }}>
          <strong>{fmtNdvi(a.mean)}</strong>
          <span>{fmtDate(a.date)} · {QUALITY_TEXT[a.quality]}{a.valid_pct !== null ? ` · чистих пікселів ${pct(a.valid_pct)}` : ''}</span>
        </div>
      )}
      <figcaption class="small muted">
        Середній NDVI поля на безхмарних знімках (кружечки; порожні — частково закриті хмарами). Риски внизу — знімки, непридатні через хмари.
      </figcaption>
      <details class="table-view">
        <summary>Таблиця значень</summary>
        <div class="table-wrap">
          <table>
            <thead><tr><th scope="col">Дата</th><th scope="col">Якість</th><th scope="col">NDVI середній</th><th scope="col">Медіана</th><th scope="col">Чисті пікселі</th></tr></thead>
            <tbody>
              {series.slice().reverse().map((p) => (
                <tr><td>{fmtDate(p.date)}</td><td>{QUALITY_TEXT[p.quality]}</td><td>{usable(p.quality) ? fmtNdvi(p.mean) : '—'}</td><td>{usable(p.quality) ? fmtNdvi(p.median) : '—'}</td><td>{pct(p.valid_pct)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

// ── Зони поля ────────────────────────────────────────────────────────────────
export function ZonesGrid({ scene }: { scene: Scene }) {
  const zones = scene.zones ?? [];
  const median = scene.ndvi_median;
  return (
    <div>
      <p class="small muted" aria-hidden="true">↑ Північ</p>
      <table class="zones-grid">
        <caption class="sr-only">NDVI частин поля за знімком {fmtDate(scene.captured_at)}: три рядки з півночі на південь, три стовпці із заходу на схід</caption>
        <tbody>
          {[0, 1, 2].map((r) => (
            <tr>
              {ZONES.slice(r * 3, r * 3 + 3).map((z) => {
                const v = zones.find((x) => x.id === z.id);
                const low = v && v.mean !== null && median !== null && median - v.mean >= 0.15;
                return (
                  <td style={{ background: zoneFill(v?.mean ?? null) }} class={low ? 'low' : ''}>
                    <span class="zone-val">
                      <span class="sr-only">{z.label}: </span>
                      {fmtNdvi(v?.mean ?? null)}
                      {low && <><Icon name="alert" /><span class="sr-only"> нижче за середину поля</span></>}
                    </span>
                    <span class="zone-name" aria-hidden="true">{z.label}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p class="small muted">Що насиченіший зелений — то більше зеленої маси. <Icon name="alert" /> — зона нижча за середину поля щонайменше на 0,15.</p>
    </div>
  );
}

function ReviewSheet({ a, onClose, onDone }: { a: Anomaly; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async (status: 'reviewed' | 'dismissed') => {
    setBusy(true);
    try {
      await post(`/api/v1/satellite/anomalies/${a.id}/review`, { status, note: note || undefined });
      toast(status === 'reviewed' ? 'Позначено: поле оглянуто' : 'Позначено як хибну тривогу');
      onDone();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="Результат огляду" onClose={onClose}>
      <p>{a.text}</p>
      <TextArea label="Що виявлено під час огляду" value={note} onInput={setNote} maxLength={1000} hint="Наприклад: перезволоження в пониженні, пошкодження шкідниками, нерівномірні сходи" />
      <div class="row" style="gap:8px">
        <Button variant="primary" busy={busy} onClick={() => send('reviewed')}>Поле оглянуто</Button>
        <Button busy={busy} onClick={() => send('dismissed')}>Хибна тривога</Button>
      </div>
    </Sheet>
  );
}

function sceneLabel(s: Scene, tz: string): string {
  return `${fmtDateTime(s.captured_at, tz)} · ${s.provider === 'demo' ? 'демо' : PLATFORM[s.meta?.platform] ?? s.meta?.platform ?? 'Sentinel-2'}`;
}

// ── Вкладка поля ─────────────────────────────────────────────────────────────
export function SatelliteTab({ field }: FieldTabProps) {
  const { data, loading, error, reload } = useApi<SatResp>(`/api/v1/fields/${field.id}/satellite`);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Anomaly | null>(null);
  if (loading && !data) return <Spinner label="Завантаження супутникових даних…" />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  if (!data.has_boundary) return <Empty icon="map">У поля немає меж — супутникові знімки неможливо прив’язати до місця. Намалюйте межі на вкладці «Огляд».</Empty>;
  const refresh = async () => {
    setBusy(true);
    try {
      const r = await post<{ result: { found: number; processed: number; skipped: number; failed: number; anomalies: number; errors: string[] } }>(`/api/v1/fields/${field.id}/satellite/refresh`);
      const x = r.result;
      toast(x.found ? `Знайдено знімків: ${x.found}, оброблено нових: ${x.processed}${x.failed ? `, з помилкою: ${x.failed}` : ''}${x.anomalies ? `, підказок «огляньте»: ${x.anomalies}` : ''}` : 'Нових знімків з прийнятною хмарністю немає');
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const open = data.anomalies.filter((a) => a.status === 'open');
  const closed = data.anomalies.filter((a) => a.status !== 'open');
  const latest = data.latest;
  return (
    <div>
      <div class="row between" style="flex-wrap:wrap;gap:8px">
        <p class="small muted" style="margin:0">
          Джерело: {data.source.title}
          {data.last_refresh && (data.last_refresh.error
            ? <> · остання спроба {fmtDateTime(data.last_refresh.started_at)} не вдалася{data.last_refresh.source === 'job' ? ' (автоматична, ймовірно без інтернету)' : ''}</>
            : <> · оновлено {fmtDateTime(data.last_refresh.started_at)}</>)}
        </p>
        {data.can_refresh && <Button small icon="refresh" busy={busy} onClick={refresh}>Оновити знімки</Button>}
      </div>
      {data.demo && (
        <Alert tone="info" title="Навчальний синтетичний ряд">
          Значення на цій вкладці — демонстраційні, не справжні знімки. Натисніть «Оновити знімки» (потрібен інтернет), щоб отримати сцени Sentinel-2 для меж цього поля — вони замінять демо-ряд.
        </Alert>
      )}
      <Alert tone="warn" title="Аномалія = потрібен огляд, а не діагноз">{data.disclaimer}</Alert>

      {open.length > 0 && (
        <Card title={`Огляньте поле (${open.length})`} id="sat-anomalies">
          <ul class="list">
            {open.map((a) => (
              <li style="padding:8px 0">
                <p style="margin:0 0 6px"><Icon name="alert" /> {a.text}</p>
                <div class="row" style="gap:8px;flex-wrap:wrap">
                  <LinkButton small href={`/observations/new?field_id=${field.id}`} icon="plus">Записати спостереження</LinkButton>
                  {data.can_review && <Button small onClick={() => setReview(a)}>Результат огляду</Button>}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {!latest ? (
        <Empty icon="satellite">
          {data.scenes.length ? 'Усі знайдені знімки закриті хмарами — дочекайтеся наступного проходу супутника (кожні 2–5 днів).' : 'Ще немає знімків цього поля.'}
          {data.can_refresh && !data.scenes.length && <> Натисніть «Оновити знімки».</>}
        </Empty>
      ) : (
        <div class="grid-2">
          <Card title="Останній придатний знімок" id="sat-latest">
            <p class="ndvi-hero"><span class="ndvi-swatch" style={{ background: zoneFill(latest.ndvi_mean) }} aria-hidden="true" /> <strong>{fmtNdvi(latest.ndvi_mean)}</strong> <span class="muted">NDVI, середній по полю</span></p>
            <p>{data.context ?? ndviContext(latest.ndvi_mean)}</p>
            <ul class="list small">
              <li>Знімок: {sceneLabel(latest, data.timezone)}</li>
              <li>Якість: <Badge tone={QUALITY_TONE[latest.quality]}>{QUALITY_TEXT[latest.quality]}</Badge> · чисті пікселі поля {pct(latest.valid_pct)}, хмари й тіні {pct(latest.field_cloud_pct)}</li>
              <li>Розкид по полю: 10 % пікселів нижче {fmtNdvi(latest.ndvi_p10)}, 10 % вище {fmtNdvi(latest.ndvi_p90)}</li>
              {data.trend && <li>Зміна від попереднього придатного знімка: <strong>{data.trend.text}</strong></li>}
            </ul>
          </Card>
          <Card title="Порівняння частин поля" id="sat-zones">
            <ZonesGrid scene={latest} />
          </Card>
        </div>
      )}

      {data.series.length > 0 && (
        <Card title="Динаміка NDVI" id="sat-series">
          <NdviChart series={data.series} />
        </Card>
      )}

      {data.scenes.length > 0 && (
        <Card title={`Історія знімків (${data.scenes.length})`} id="sat-scenes">
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th scope="col">Знімок</th><th scope="col">Хмарність сцени</th><th scope="col">Над полем: хмари / чисто</th><th scope="col">Якість</th><th scope="col">NDVI</th><th scope="col">Джерело</th></tr>
              </thead>
              <tbody>
                {data.scenes.map((s) => (
                  <tr>
                    <td>{sceneLabel(s, data.timezone)}</td>
                    <td>{pct(s.cloud_pct)}</td>
                    <td>{pct(s.field_cloud_pct)} / {pct(s.valid_pct)}</td>
                    <td><Badge tone={QUALITY_TONE[s.quality]}>{QUALITY_TEXT[s.quality]}</Badge>{s.error && <div class="small muted">{s.error}</div>}</td>
                    <td>{usable(s.quality) ? fmtNdvi(s.ndvi_mean) : '—'}</td>
                    <td class="small">
                      {s.meta?.item_url ? <a href={s.meta.item_url} target="_blank" rel="noopener noreferrer external">Метадані сцени ↗</a> : s.provider === 'demo' ? 'синтетичні дані' : '—'}
                      {s.meta?.processing_baseline && <div class="muted">обробка ESA {s.meta.processing_baseline}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {closed.length > 0 && (
        <Card title="Переглянуті підказки" id="sat-reviewed">
          <ul class="list small">
            {closed.map((a) => (
              <li style="padding:6px 0">
                <Badge tone={a.status === 'reviewed' ? 'ok' : 'default'}>{a.status === 'reviewed' ? 'оглянуто' : 'хибна тривога'}</Badge> {a.text}
                {a.review_note && <div>Висновок: {a.review_note}{a.reviewed_by_name ? ` (${a.reviewed_by_name}, ${fmtDateTime(a.reviewed_at)})` : ''}</div>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <details class="card method-box">
        <summary><strong>Метод, джерело й обмеження</strong></summary>
        <ul>
          <li><strong>Індекс:</strong> {data.method.formula}; канали — {data.method.bands}.</li>
          <li><strong>Маска:</strong> {data.method.mask}</li>
          <li><strong>Агрегація:</strong> {data.method.aggregation}</li>
          <li><strong>Джерело:</strong> {data.source.title}. {data.source.license}{data.source.license_url && <> (<a href={data.source.license_url} target="_blank" rel="noopener noreferrer external">умови використання</a>)</>}.</li>
        </ul>
        <p><strong>Обмеження:</strong></p>
        <ul>{data.method.limitations.map((l) => <li>{l}</li>)}</ul>
      </details>
      {review && <ReviewSheet a={review} onClose={() => setReview(null)} onDone={() => { setReview(null); reload(); }} />}
    </div>
  );
}

// ── Огляд усіх полів ────────────────────────────────────────────────────────
interface OverviewItem {
  id: string;
  name: string;
  area_ha: number;
  crop_name: string | null;
  has_boundary: boolean;
  scenes: number;
  latest: { date: string; mean: number | null; quality: Quality } | null;
  trend: { delta: number; text: string } | null;
  sparkline: Array<{ date: string; mean: number | null }>;
  open_anomalies: number;
  refreshed_at: string | null;
  demo: boolean;
}

function Sparkline({ pts }: { pts: OverviewItem['sparkline'] }) {
  const vals = pts.filter((p) => p.mean !== null) as Array<{ date: string; mean: number }>;
  if (vals.length < 2) return null;
  const W = 96, H = 28;
  const d = vals.map((p, i) => `${i ? 'L' : 'M'}${((i / (vals.length - 1)) * (W - 6) + 3).toFixed(1)},${(H - 3 - p.mean * (H - 6)).toFixed(1)}`).join(' ');
  const last = vals[vals.length - 1];
  return (
    <svg class="sparkline" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      <path d={d} />
      <circle cx={W - 3} cy={H - 3 - last.mean * (H - 6)} r={2.5} />
    </svg>
  );
}

export function SatellitePage() {
  const { data, loading, error, reload } = useApi<{ enabled: boolean; disclaimer: string; source: { title: string }; method: { formula: string }; items: OverviewItem[] }>('/api/v1/satellite');
  return (
    <div>
      <PageHead title="Супутниковий моніторинг" />
      <p class="muted">NDVI полів за знімками Sentinel-2 (10 м): динаміка, слабкі зони, підказки «потрібен огляд». {data?.method.formula}.</p>
      {loading && !data && <Spinner />}
      {!data && error && <ErrorBox error={error} onRetry={reload} />}
      {data && (
        <>
          <Alert tone="warn" title="Підказка, а не діагноз">{data.disclaimer}</Alert>
          {!data.enabled && <Alert tone="info">Отримання нових знімків вимкнено налаштуваннями сервера — доступні збережені дані.</Alert>}
          {data.items.length === 0 ? (
            <Empty icon="satellite">Немає доступних полів.</Empty>
          ) : (
            <div class="table-wrap">
              <table>
                <thead>
                  <tr><th scope="col">Поле</th><th scope="col">Останній придатний знімок</th><th scope="col">NDVI</th><th scope="col">Зміна</th><th scope="col">Динаміка</th><th scope="col">Огляньте</th></tr>
                </thead>
                <tbody>
                  {data.items.map((i) => (
                    <tr>
                      <td>
                        <a href={`/fields/${i.id}?tab=satellite`}>{i.name}</a>
                        <div class="small muted">{i.crop_name ?? 'без культури в сезоні'}{i.demo && ' · демо-ряд'}{!i.has_boundary && ' · немає меж'}</div>
                      </td>
                      <td>{i.latest ? fmtDate(i.latest.date) : '—'}</td>
                      <td>{i.latest ? <><span class="ndvi-swatch" style={{ background: zoneFill(i.latest.mean) }} aria-hidden="true" /> {fmtNdvi(i.latest.mean)}</> : '—'}</td>
                      <td>{i.trend?.text ?? '—'}</td>
                      <td><Sparkline pts={i.sparkline} /></td>
                      <td>{i.open_anomalies ? <Badge tone="warn">{i.open_anomalies}</Badge> : <span class="muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p class="small muted" style="margin-top:12px">Джерело: {data.source.title}. Оновлення — на вкладці «Супутник» поля або автоматично двічі на добу для полів з культурою в сезоні.</p>
        </>
      )}
    </div>
  );
}
