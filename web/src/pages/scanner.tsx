// ШІ-сканер у режимі «підказка» (ТЗ §5.17, §30): напрям → фото з підказками щодо кадру → перевірка якості →
// до 3 гіпотез з упевненістю й еталонними зображеннями → вибір або «не впевнений» → спостереження на перевірку.
// Нижче порогу — чесне «не вдалося розпізнати» і довідник-визначник. ШІ не призначає препаратів і норм.
import { useEffect, useState } from 'preact/hooks';
import { api, errorMessage, post, useApi } from '../lib/api.js';
import { navigate, useLocation } from '../lib/router.js';
import { useStore } from '../lib/store.js';
import { onlineStore } from '../lib/online.js';
import { currentProfile, hasRole } from '../lib/session.js';
import { compressImage, getPosition, photoQuality, type QualityResult } from '../lib/media.js';
import { fmtDateTime, fromLocalInput, localDateTimeInput } from '../lib/format.js';
import { Alert, Badge, Button, Card, Empty, ErrorBox, KV, LinkButton, PageHead, Select, Sheet, Spinner, Tabs, TextArea, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { GuideImage, kindIcon, useGuide } from '../components/guide.js';
import { AI_TASKS, DETECTION_STATUS_TEXT, guideKindTitle, type AiTask, type GuideEntryPublic, type Hypothesis } from '../../../shared/src/guide.js';
import { DISTRIBUTION, SEVERITY } from '../../../shared/src/observations.js';
import { uuid } from '../../../shared/src/ids.js';

interface AiStatus { enabled: boolean; provider: string; demo: boolean; external_service: string | null; threshold: number; per_hour: number }
export interface Detection {
  id: string; task: AiTask; created_at: string; photo_id: string; field_id: string | null; field_name: string | null;
  model: { provider: string; name: string; version: string; status: string; demo: boolean };
  hypotheses: Hypothesis[]; recognized: boolean; confidence: number | null; threshold: number; status: string;
  user_choice: string | null; observation_id: string | null; error: string | null;
  verified_class: string | null; verified_name: string | null; verified_by_name: string | null; verified_at: string | null;
  quality: { hints?: string[] };
}

const pct = (x: number | null | undefined) => `${Math.round((x ?? 0) * 100)} %`;

const STATUS_TONE: Record<string, 'ok' | 'warn' | 'danger' | 'info' | 'default'> = { hint: 'info', failed: 'danger', needs_review: 'warn', confirmed: 'ok', corrected: 'warn', rejected: 'danger' };

export function ScannerPage() {
  const loc = useLocation();
  const staff = hasRole('agronomist', 'teacher', 'admin', 'manager');
  const tab = ['history', 'quality'].includes(loc.query.get('tab') ?? '') ? loc.query.get('tab')! : 'scan';
  const detId = loc.query.get('detection');
  return (
    <div>
      <PageHead title="ШІ-сканер">
        <p class="muted">ШІ пропонує — людина вирішує: результат завжди «підказка», доки його не підтвердить агроном.</p>
      </PageHead>
      <Tabs label="Розділи сканера" active={tab} onChange={(t) => navigate(t === 'scan' ? '/scanner' : `/scanner?tab=${t}`, { replace: true })}
        tabs={[{ id: 'scan', label: 'Розпізнати' }, { id: 'history', label: 'Історія' }, ...(staff ? [{ id: 'quality', label: 'Якість ШІ' }] : [])]} />
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'scan' && (detId ? <SavedDetection id={detId} /> : <ScanFlow initialTask={(AI_TASKS.find((t) => t.id === loc.query.get('task'))?.id ?? 'unknown') as AiTask} fieldId={loc.query.get('field_id') ?? ''} />)}
        {tab === 'history' && <History />}
        {tab === 'quality' && staff && <Quality />}
      </div>
    </div>
  );
}

function ScanFlow({ initialTask, fieldId: initialField }: { initialTask: AiTask; fieldId: string }) {
  const status = useApi<AiStatus>('/api/v1/ai/status');
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const guide = useGuide();
  const online = useStore(onlineStore);
  const [task, setTask] = useState<AiTask>(initialTask);
  const [fieldId, setFieldId] = useState(initialField);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [quality, setQuality] = useState<QualityResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [det, setDet] = useState<Detection | null>(null);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const pick = async (files: FileList | null) => {
    const f = files?.[0];
    if (!f) return;
    setErr(null);
    setDet(null);
    try {
      const b = await compressImage(f);
      setBlob(b);
      setPreview(URL.createObjectURL(b));
      setQuality(await photoQuality(b));
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const recognize = async () => {
    if (!blob || !quality) return;
    setBusy(true);
    setErr(null);
    try {
      const photoId = uuid();
      await api('POST', `/api/v1/photos?id=${photoId}${fieldId ? `&field_id=${fieldId}` : ''}`, undefined, { body: blob, headers: { 'Content-Type': 'image/jpeg' } });
      const r = await post<{ detection: Detection }>('/api/v1/ai/detections', {
        photo_id: photoId, task, field_id: fieldId || null, quality_hints: quality.hints,
        features: { hue: quality.hue, brightness: quality.brightness, sharpness: quality.sharpness, plant_share: quality.plant_share, width: quality.width, height: quality.height }
      });
      setDet(r.detection);
      setTimeout(() => document.getElementById('result')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setBlob(null);
    setPreview(null);
    setQuality(null);
    setDet(null);
    setErr(null);
  };
  const st = status.data;
  return (
    <div>
      {st && !st.enabled && <Alert tone="warn" title="Сканер вимкнено">Адміністратор вимкнув ШІ-розпізнавання. Скористайтеся <a href="/identifier">визначником</a>.</Alert>}
      {st?.demo && <Alert tone="warn" title="Демонстраційна модель">Зараз підключена навчальна заглушка: вона «розпізнає» лише за кольорами кадру й видів насправді не розрізняє. Процес (гіпотези, поріг, підтвердження агрономом) — справжній. Для реального розпізнавання адміністратор підключає сервіс або власну модель коледжу.</Alert>}
      {!online && <Alert tone="warn" title="Немає мережі">У веб-версії розпізнавання працює на сервері. Без мережі скористайтеся <a href="/identifier">визначником</a> (працює офлайн) або збережіть <a href="/observations/new">спостереження з фото</a> — агроном перевірить його після синхронізації.</Alert>}
      {err && <Alert tone="danger">{err}</Alert>}
      <div class="grid-2">
        <Card title="1. Що шукаємо" id="task">
          <div class="chip-row" role="group" aria-label="Напрям розпізнавання">
            {AI_TASKS.map((t) => <button type="button" class="chip" aria-pressed={task === t.id} onClick={() => setTask(t.id)} title={t.hint}>{t.id !== 'unknown' && <Icon name={kindIcon(t.id)} size={16} />} {t.title}</button>)}
          </div>
          <p class="small muted">{AI_TASKS.find((t) => t.id === task)?.hint}</p>
          <Select label="Поле (необов’язково)" value={fieldId} onChange={setFieldId} placeholder="Не вказано"
            options={(fields.data?.items ?? []).filter((f) => f.permissions?.can_record).map((f) => ({ value: f.id, label: f.name }))} />
        </Card>
        <Card title="2. Фото" id="photo">
          <ul class="small tips">
            <li>Ближче: об’єкт займає більшу частину кадру.</li>
            <li>Більше світла, без різких тіней і прямого сонця.</li>
            <li>У фокусі: торкніться екрана на об’єкті.</li>
            <li>Один об’єкт; для хвороб — уражений листок цілком.</li>
          </ul>
          {!preview ? (
            <div class="row">
              <label class="btn primary"><Icon name="camera" /> Сфотографувати<input type="file" accept="image/*" capture="environment" class="sr-only" onChange={(e) => pick((e.currentTarget as HTMLInputElement).files)} /></label>
              <label class="btn"><Icon name="upload" /> З галереї<input type="file" accept="image/*" class="sr-only" onChange={(e) => pick((e.currentTarget as HTMLInputElement).files)} /></label>
            </div>
          ) : (
            <div>
              <img class="scan-preview" src={preview} alt="Фото для розпізнавання" />
              {quality && (quality.hints.length ? (
                <Alert tone="warn" title="Якість кадру">
                  <ul>{quality.hints.map((h) => <li>{h}</li>)}</ul>
                  <p class="small">Можна зробити інше фото або продовжити — ШІ врахує це у впевненості.</p>
                </Alert>
              ) : <p class="ok-text small"><Icon name="check" size={16} /> Кадр придатний: достатньо світла й різкості.</p>)}
              <div class="row">
                <Button variant="primary" icon="scan" busy={busy} disabled={!online || !st?.enabled} onClick={recognize}>Розпізнати</Button>
                <Button variant="ghost" onClick={reset}>Інше фото</Button>
              </div>
              {st?.external_service && <p class="small muted">Фото (без геолокації й метаданих) буде передано сервісу {st.external_service} для розпізнавання — див. <a href="/privacy">політику конфіденційності</a>.</p>}
            </div>
          )}
        </Card>
      </div>
      {det && <Result det={det} guide={guide.data?.items ?? []} defaultField={fieldId} onReset={reset} />}
    </div>
  );
}

function SavedDetection({ id }: { id: string }) {
  const d = useApi<{ detection: Detection }>(`/api/v1/ai/detections/${id}`);
  const guide = useGuide();
  if (d.loading && !d.data) return <Spinner />;
  if (!d.data) return <ErrorBox error={d.error} onRetry={d.reload} />;
  return (
    <div>
      <img class="scan-preview" src={`/api/v1/photos/${d.data.detection.photo_id}`} alt="Фото розпізнавання" />
      <Result det={d.data.detection} guide={guide.data?.items ?? []} defaultField={d.data.detection.field_id ?? ''} onReset={() => navigate('/scanner')} />
    </div>
  );
}

function Result({ det, guide, defaultField, onReset }: { det: Detection; guide: GuideEntryPublic[]; defaultField: string; onReset: () => void }) {
  const [choice, setChoice] = useState<string | null>(null);
  const [weak, setWeak] = useState(false);
  const entryOf = (h: Hypothesis) => (h.guide_id ? guide.find((e) => e.id === h.guide_id) ?? null : null);
  const saved = Boolean(det.observation_id);
  const kindQs = det.task !== 'unknown' ? `?kind=${det.task}` : '';
  const showHyps = det.recognized || weak;
  return (
    <Card title="3. Результат" id="result">
      {det.status === 'failed' ? (
        <Alert tone="danger" title="Розпізнавання не вдалося">{det.error} <a href={`/identifier${kindQs}`}>Відкрити визначник</a></Alert>
      ) : !det.recognized ? (
        <Alert tone="warn" title="Не вдалося розпізнати впевнено">
          Найвища впевненість — {pct(det.confidence)}, поріг — {pct(det.threshold)}. Скористайтеся визначником за ознаками або надішліть фото агроному з позначкою «не впевнений».
        </Alert>
      ) : <p><Badge tone="info">підказка</Badge> <span class="small muted">До {det.hypotheses.length} можливих варіантів — оберіть, що збігається, або «Не впевнений».</span></p>}
      {!det.recognized && det.hypotheses.length > 0 && <p><Button small variant="ghost" aria-expanded={weak} onClick={() => setWeak(!weak)}>{weak ? 'Сховати слабкі гіпотези' : `Показати слабкі гіпотези (${det.hypotheses.length})`}</Button></p>}
      {showHyps && (
        <ol class="hypotheses">
          {det.hypotheses.map((h) => {
            const e = entryOf(h);
            const chosen = det.user_choice === h.guide_id;
            return (
              <li class={chosen ? 'chosen' : ''}>
                {e ? <GuideImage entry={e} size="sm" /> : <span class="guide-img sm placeholder" aria-hidden="true"><Icon name="search" /></span>}
                <div class="grow">
                  <div><strong>{h.name}</strong> {h.latin && <i class="small muted">{h.latin}</i>} {chosen && <Badge tone="ok">ваш вибір</Badge>}</div>
                  <div class="confidence" aria-label={`Упевненість ${pct(h.confidence)}`}>
                    <span class="progress" style="display:block" role="progressbar" aria-valuenow={Math.round(h.confidence * 100)} aria-valuemin={0} aria-valuemax={100}><span style={`width:${Math.round(h.confidence * 100)}%`} /></span>
                    <span class="small">{pct(h.confidence)}</span>
                  </div>
                  <div class="small">
                    {e ? <a href={`/identifier/${e.id}`}>{guideKindTitle(e.kind)}: ознаки й IPM у визначнику</a> : <span class="muted">Немає в довіднику коледжу — визначить агроном</span>}
                    {h.refs.length > 0 && <> · {h.refs.map((u, i) => <a href={u} target="_blank" rel="noopener noreferrer external">схоже фото {i + 1} ↗</a>)}</>}
                  </div>
                </div>
                {!saved && e && <Button small variant="primary" onClick={() => setChoice(e.id)}>Це воно</Button>}
              </li>
            );
          })}
        </ol>
      )}
      {saved ? (
        <Alert tone="ok">Збережено як спостереження — <a href={`/observations/${det.observation_id}`}>відкрити запис</a>. Статус: {DETECTION_STATUS_TEXT[det.status] ?? det.status}.</Alert>
      ) : det.status !== 'failed' && (
        <div class="row">
          <Button onClick={() => setChoice('unsure')}>Не впевнений — надіслати агроному</Button>
          <LinkButton variant="ghost" icon="book" href={`/identifier${kindQs}`}>Визначник</LinkButton>
          <Button variant="ghost" onClick={onReset}>Нове фото</Button>
        </div>
      )}
      <p class="small muted">Модель: {det.model.name} {det.model.version}{det.model.demo ? ' (демо)' : ''} · {fmtDateTime(det.created_at)}. ШІ не ставить діагноз і не призначає препаратів — це робить фахівець.</p>
      {choice && <SaveSheet det={det} choice={choice} entry={guide.find((e) => e.id === choice) ?? null} defaultField={defaultField} onClose={() => setChoice(null)} />}
    </Card>
  );
}

function SaveSheet({ det, choice, entry, defaultField, onClose }: { det: Detection; choice: string; entry: GuideEntryPublic | null; defaultField: string; onClose: () => void }) {
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const [fieldId, setFieldId] = useState(defaultField);
  const [note, setNote] = useState('');
  const [severity, setSeverity] = useState('');
  const [distribution, setDistribution] = useState('');
  const [at, setAt] = useState(localDateTimeInput());
  const [geo, setGeo] = useState<{ lat: number; lon: number; accuracy: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const usable = (fields.data?.items ?? []).filter((f) => f.permissions?.can_record);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ observation: { id: string } }>(`/api/v1/ai/detections/${det.id}/observation`, {
        id: uuid(), choice, field_id: fieldId, note: note || null, severity: severity ? Number(severity) : null, distribution: distribution || null,
        location: geo ? { type: 'Point', coordinates: [geo.lon, geo.lat] } : null, location_accuracy_m: geo?.accuracy ?? null, observed_at: fromLocalInput(at)
      });
      toast('Спостереження надіслано на перевірку агроному');
      navigate(`/observations/${r.observation.id}`);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={entry ? `Зберегти: ${entry.name}` : 'Надіслати агроному («не впевнений»)'} onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <p class="small">Запис отримає статус «потребує перевірки». Агроном підтвердить або виправить визначення — ви отримаєте сповіщення.</p>
      <Select label="Поле" value={fieldId} onChange={setFieldId} required placeholder="Оберіть поле" options={usable.map((f) => ({ value: f.id, label: f.name }))} />
      <div class="inline-fields">
        <Select label="Ступінь" value={severity} onChange={setSeverity} placeholder="Не оцінено" options={SEVERITY.map((s) => ({ value: String(s.id), label: `${s.id} — ${s.title}` }))} />
        <Select label="Розподіл" value={distribution} onChange={setDistribution} placeholder="Не оцінено" options={DISTRIBUTION.map((d) => ({ value: d.id, label: d.title }))} />
      </div>
      <TextArea label="Примітка" value={note} onInput={setNote} hint="Де саме, скільки рослин, що ще помітили" />
      <TextInput label="Час спостереження" type="datetime-local" value={at} onInput={setAt} />
      <p class="small">Геоточка — лише з вашого дозволу, для позначки на карті поля.</p>
      <Button small icon="flag" onClick={async () => { try { setGeo(await getPosition()); } catch (e) { toast((e as Error).message, 'error'); } }}>{geo ? `Точку додано (±${geo.accuracy} м)` : 'Додати геоточку'}</Button>
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={!fieldId} onClick={save}>Надіслати на перевірку</Button>
      </div>
    </Sheet>
  );
}

function History() {
  const d = useApi<{ items: Detection[] }>('/api/v1/ai/detections');
  if (d.loading && !d.data) return <Spinner />;
  if (!d.data) return <ErrorBox error={d.error} onRetry={d.reload} />;
  if (!d.data.items.length) return <Empty icon="scan">Розпізнавань ще не було. <a href="/scanner">Сфотографуйте</a> незнайомий об’єкт у полі.</Empty>;
  return (
    <Card title="Історія розпізнавань" id="history">
      <ul class="list">
        {d.data.items.map((x) => {
          const top = x.hypotheses[0];
          return (
            <li>
              <a class="row-link" href={x.observation_id ? `/observations/${x.observation_id}` : `/scanner?detection=${x.id}`}>
                <img class="history-thumb" src={`/api/v1/photos/${x.photo_id}`} alt="" loading="lazy" />
                <span class="grow">
                  <span class="title">{x.verified_name ? `${x.verified_name} (визначив агроном)` : top ? `${top.name} — ${pct(top.confidence)}` : 'Без гіпотез'}</span>
                  <br /><span class="small muted">{fmtDateTime(x.created_at)} · {AI_TASKS.find((t) => t.id === x.task)?.title}{x.field_name ? ` · ${x.field_name}` : ''} · {x.model.name} {x.model.version}</span>
                </span>
                <Badge tone={STATUS_TONE[x.status] ?? 'default'}>{x.status === 'hint' && !x.recognized ? 'не розпізнано' : DETECTION_STATUS_TEXT[x.status] ?? x.status}</Badge>
              </a>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function Quality() {
  const q = useApi<any>('/api/v1/ai/quality');
  if (q.loading && !q.data) return <Spinner />;
  if (!q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  const o = q.data.overall;
  const show = (v: number | null) => (v === null ? '—' : `${String(v).replace('.', ',')} %`);
  return (
    <div>
      <p class="muted">Метрики рахуються лише з записів, які перевірив агроном (ТЗ §24, §30.5). Поріг упевненості: {Math.round(q.data.threshold * 100)} %.</p>
      <div class="grid-3">
        <Card title="Підтверджено агрономом" id="kpi-confirmed"><p class="stat"><span class="value">{show(o.confirmed_share)}</span><span class="label">вибір користувача збігся · перевірено {o.verified}</span></p></Card>
        <Card title="Top-1 точність" id="kpi-top1"><p class="stat"><span class="value">{show(o.top1)}</span><span class="label">перша гіпотеза = висновок агронома</span></p></Card>
        <Card title="Top-3 точність" id="kpi-top3"><p class="stat"><span class="value">{show(o.top3)}</span><span class="label">висновок серед трьох гіпотез</span></p></Card>
      </div>
      <Card title="Моделі та версії" id="models">
        <div class="table-wrap">
          <table>
            <caption class="sr-only">Версії моделей і їх якість</caption>
            <thead><tr><th scope="col">Модель</th><th scope="col">Напрям</th><th scope="col">Стан</th><th scope="col">Запитів</th><th scope="col">Вище порогу</th><th scope="col">Помилки</th><th scope="col">Top-1 / Top-3</th></tr></thead>
            <tbody>
              {q.data.models.map((m: any) => (
                <tr>
                  <th scope="row">{m.name} {m.version}{m.provider === 'demo' ? ' (демо)' : ''}</th>
                  <td>{m.task === 'any' ? 'усі' : guideKindTitle(m.task)}</td>
                  <td>{m.status === 'active' ? 'робоча' : m.status === 'testing' ? 'випробування' : 'виведена'}</td>
                  <td>{m.detections}</td>
                  <td>{m.detections ? `${Math.round((m.recognized / m.detections) * 100)} %` : '—'}</td>
                  <td>{m.failed}</td>
                  <td>{show(m.quality.top1)} / {show(m.quality.top3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {q.data.models.some((m: any) => m.metrics_json?.note) && <p class="small muted">{q.data.models.find((m: any) => m.metrics_json?.note)?.metrics_json.note}</p>}
      </Card>
      {q.data.by_class.length > 0 && (
        <Card title="За об’єктами" id="classes">
          <KV items={q.data.by_class.map((c: any) => [<a href={`/identifier/${c.id}`}>{c.name}</a>, `перевірено ${c.verified}, перша гіпотеза правильна: ${c.top1}`])} />
        </Card>
      )}
      {currentProfile()?.user.role === 'admin' && (
        <p class="small">Набір для дотренування — лише перевірені фото авторів, які дали окрему згоду: <a href="/api/v1/ai/dataset" download>завантажити JSONL</a>.</p>
      )}
    </div>
  );
}
