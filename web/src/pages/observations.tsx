// Спостереження (ТЗ §5.6, §8): швидкий запис ≤ 3–5 кроків, фото, фаза BBCH, геоточка за дозволом;
// «одна ознака ≠ один діагноз» — довідковий список причин після контексту; перевірка агрономом.
import { useEffect, useRef, useState } from 'preact/hooks';
import { useApi } from '../lib/api.js';
import { navigate, setNavigationGuard, useLocation } from '../lib/router.js';
import { currentProfile, isStaffRole } from '../lib/session.js';
import { discardItem, enqueue, flush, listOutbox } from '../lib/sync.js';
import { getPosition } from '../lib/media.js';
import { fmtDateTime, fromLocalInput, localDateTimeInput } from '../lib/format.js';
import { Alert, askConfirm, Badge, Button, Card, Checkbox, Empty, ErrorBox, KV, LinkButton, PageHead, revealFirstError, Select, Spinner, TextArea, TextInput, toast } from '../components/ui.js';
import { PhotoInput, ServerPhotos } from '../components/photos.js';
import { BbchPicker } from '../components/bbch.js';
import { Icon } from '../components/icons.js';
import { CONTEXT_QUESTIONS, DISTRIBUTION, OBS_CATEGORIES, SEVERITY, SYMPTOMS, VERIFICATION_STATUS_TEXT, possibleCauses, type Distribution, type ObsCategory, type SymptomId } from '../../../shared/src/observations.js';
import { bbchTitle } from '../../../shared/src/bbch.js';
import { uuid } from '../../../shared/src/ids.js';
import { distanceM, pointInPolygon } from '../../../shared/src/geo.js';
import { VerifySheet } from './field-detail.js';
import { observationAfterSubmit, observationExtras, observationDetailExtras } from './observation-extras.js';
import { useGuide } from '../components/guide.js';
import { GUIDE_KINDS } from '../../../shared/src/guide.js';
import { ServerVoiceNotes, VoiceRecorder } from '../components/voice.js';

export function ObservationNewPage() {
  const loc = useLocation();
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const [fieldId, setFieldId] = useState<string>(loc.query.get('field_id') ?? '');
  const [category, setCategory] = useState<ObsCategory | ''>((loc.query.get('category') as ObsCategory) ?? '');
  const [symptom, setSymptom] = useState<SymptomId | ''>('');
  const [description, setDescription] = useState(loc.query.get('description') ?? '');
  const [bbch, setBbch] = useState<number | null>(null);
  const [severity, setSeverity] = useState('');
  const [distribution, setDistribution] = useState<Distribution | ''>('');
  const [rain, setRain] = useState(false);
  const [drought, setDrought] = useState(false);
  const [lowSpot, setLowSpot] = useState(false);
  const [recentOp, setRecentOp] = useState('');
  const [observedAt, setObservedAt] = useState(localDateTimeInput());
  const [photos, setPhotos] = useState<string[]>([]);
  const [voices, setVoices] = useState<string[]>([]);
  const [geo, setGeo] = useState<{ lat: number; lon: number; accuracy: number } | null>(null);
  const [geoMsg, setGeoMsg] = useState<string | null>(null);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [ext, setExt] = useState<Record<string, any>>({});

  useEffect(() => {
    const dirty = Boolean(description || photos.length || voices.length || category);
    setNavigationGuard(dirty ? () => askConfirm('Спостереження не збережено. Вийти?', { ok: 'Вийти без збереження', danger: true }) : null);
    return () => setNavigationGuard(null);
  }, [description, photos, voices, category]);

  const usable = (fields.data?.items ?? []).filter((f) => f.permissions.can_record);
  const field = usable.find((f) => f.id === fieldId);
  const blocked = (fields.data?.items ?? []).find((f) => f.id === fieldId && !f.permissions.can_record);
  const ctx = { bbch, distribution: distribution || null, heavyRainLast7d: rain, droughtLast14d: drought, lowSpot, recentOperation: (recentOp || null) as any, hasPhoto: photos.length > 0 };
  const causes = symptom ? possibleCauses(symptom, ctx) : null;

  // одне доступне поле — обираємо його одразу
  useEffect(() => {
    if (!fieldId && usable.length === 1) setFieldId(usable[0].id);
  }, [fields.data]);

  const [locating, setLocating] = useState(false);
  const [whereMsg, setWhereMsg] = useState<string | null>(null);
  /** «Я на полі»: GPS визначає поле, на якому стоїть людина, і одразу додає геоточку. */
  const fieldHere = async () => {
    setLocating(true);
    setWhereMsg(null);
    try {
      const fix = await getPosition();
      const pt: [number, number] = [fix.lon, fix.lat];
      const inside = usable.find((f) => f.boundary && pointInPolygon(pt, f.boundary));
      if (inside) {
        setFieldId(inside.id);
        setGeo(fix);
        setGeoMsg(`Точку додано (±${fix.accuracy} м)`);
        setWhereMsg(`Ви на полі «${inside.name}» — його обрано, геоточку додано (±${fix.accuracy} м).`);
      } else {
        const near = usable
          .filter((f) => f.centroid)
          .map((f) => ({ f, d: distanceM(pt, [f.centroid.lon, f.centroid.lat]) }))
          .sort((a, b) => a.d - b.d)[0];
        setWhereMsg(near ? `Ви не на жодному з ваших полів. Найближче — «${near.f.name}», ≈ ${near.d < 1000 ? `${Math.round(near.d / 10) * 10} м` : `${(near.d / 1000).toFixed(1).replace('.', ',')} км`}. Оберіть поле вручну.` : 'Ви не на жодному з ваших полів — оберіть поле вручну.');
      }
    } catch (e) {
      setWhereMsg((e as Error).message);
    } finally {
      setLocating(false);
    }
  };

  const askGeo = async () => {
    setGeoMsg(null);
    try {
      const fix = await getPosition();
      setGeo(fix);
      setGeoMsg(`Точку додано (±${fix.accuracy} м)`);
    } catch (e) {
      setGeoMsg((e as Error).message);
    }
  };

  const formRef = useRef<HTMLFormElement>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    const form = formRef.current;
    const local: Record<string, string> = {};
    if (!fieldId) local.field_id = 'Оберіть поле';
    if (!category) local.category = 'Оберіть категорію';
    if (description.trim().length < 3) local.description = 'Опишіть, що ви бачите (щонайменше 3 символи)';
    setErrs(local);
    if (Object.keys(local).length) {
      setErr('Перевірте позначені поля');
      revealFirstError(form);
      return;
    }
    setBusy(true);
    setErr(null);
    const payload = {
      id: uuid(),
      field_id: fieldId,
      category,
      symptom: symptom || null,
      description: description.trim(),
      bbch,
      severity: severity ? Number(severity) : null,
      distribution: distribution || null,
      context: { heavyRainLast7d: rain, droughtLast14d: drought, lowSpot, recentOperation: recentOp || null },
      location: geo ? { type: 'Point', coordinates: [geo.lon, geo.lat] } : null,
      location_accuracy_m: geo?.accuracy ?? null,
      photo_ids: photos,
      voice_note_ids: voices,
      observed_at: fromLocalInput(observedAt),
      status: draft ? 'draft' : 'needs_review',
      ...ext
    };
    const item = await enqueue('observation.create', payload, `Спостереження — ${field?.name ?? 'поле'}`, { photoIds: [...photos, ...voices], fieldId });
    await flush();
    const left = (await listOutbox()).find((i) => i.client_event_id === item.client_event_id);
    setBusy(false);
    if (left && left.status !== 'pending') {
      await discardItem(left.client_event_id);
      setErr(left.error ?? 'Сервер відхилив запис');
      revealFirstError(form);
      return;
    }
    setNavigationGuard(null);
    toast(left ? 'Немає мережі — спостереження збережено на пристрої й буде надіслано.' : draft ? 'Чернетку збережено' : 'Спостереження надіслано на перевірку агроному');
    for (const h of observationAfterSubmit) {
      const to = await h(payload, loc.query);
      if (to) return navigate(to);
    }
    navigate(fieldId ? `/fields/${fieldId}?tab=observations` : '/');
  };

  return (
    <div>
      <PageHead title="Нове спостереження" back={field ? { href: `/fields/${field.id}?tab=observations`, label: field.name } : { href: '/fields', label: 'Поля' }} />
      <form ref={formRef} onSubmit={submit} noValidate>
        {err && <Alert tone="danger">{err}</Alert>}
        {blocked && <Alert tone="danger" title="Поле в архіві">Нові записи на архівному полі не приймаються — оберіть інше поле.</Alert>}
        <Card title="1. Що і де" id="what">
          {fields.loading ? <Spinner /> : (
            <Select label="Поле" value={fieldId} onChange={setFieldId} required placeholder="Оберіть поле" error={errs.field_id}
              options={(fields.data?.items ?? []).map((f) => ({ value: f.id, label: f.name, disabled: !f.permissions.can_record }))} />
          )}
          {usable.some((f) => f.boundary) && (
            <Button small icon="location" busy={locating} onClick={fieldHere}>Я на полі — визначити за GPS</Button>
          )}
          {whereMsg && <p class="small" aria-live="polite">{whereMsg}</p>}
          <div class="field">
            <span class="label" id="cat-label">Категорія *</span>
            <div class="chip-row" role="group" aria-labelledby="cat-label">
              {OBS_CATEGORIES.map((c) => (
                <button type="button" class="chip" aria-pressed={category === c.id} onClick={() => { setCategory(c.id); setSymptom(''); }}>{c.title}</button>
              ))}
            </div>
            {errs.category && <div class="error-text" role="alert">{errs.category}</div>}
          </div>
          {category && SYMPTOMS.some((s) => s.category === category) && (
            <Select label="Ознака" value={symptom} onChange={(v) => setSymptom(v as SymptomId)} placeholder="Інше / не зі списку"
              options={SYMPTOMS.filter((s) => s.category === category).map((s) => ({ value: s.id, label: s.title }))} />
          )}
          <TextArea label="Опис (що бачите)" value={description} onInput={setDescription} required error={errs.description} hint="Симптоми, на якій частині рослини, скільки рослин" />
          <VoiceRecorder ids={voices} onChange={setVoices} fieldId={fieldId || null} />
          {observationExtras.map((X) => <X fieldId={fieldId} category={category} ext={ext} setExt={setExt} setDescription={setDescription} />)}
        </Card>
        <Card title="2. Фото" id="photos">
          <PhotoInput fieldId={fieldId || null} value={photos} onChange={setPhotos} />
        </Card>
        <Card title="3. Фаза, ступінь, розподіл" id="phase">
          <BbchPicker value={bbch} onChange={setBbch} />
          <div class="inline-fields">
            <Select label="Ступінь" value={severity} onChange={setSeverity} placeholder="Не оцінено" options={SEVERITY.map((s) => ({ value: String(s.id), label: `${s.id} — ${s.title}` }))} />
            <Select label="Розподіл по полю" value={distribution} onChange={(v) => setDistribution(v as Distribution)} placeholder="Не оцінено" options={DISTRIBUTION.map((d) => ({ value: d.id, label: d.title }))} />
          </div>
        </Card>
        <Card title="4. Контекст і можливі причини" id="context">
          <p class="hint muted">Одна ознака ≠ один діагноз. Контекст допомагає звузити перелік — остаточний висновок робить фахівець.</p>
          <div class="inline-fields">
            <Checkbox checked={rain} onChange={setRain} label="Сильні опади за тиждень" />
            <Checkbox checked={drought} onChange={setDrought} label="Посуха / спека 2 тижні" />
            <Checkbox checked={lowSpot} onChange={setLowSpot} label="Зниження рельєфу" />
          </div>
          <Select label="Остання операція на полі" value={recentOp} onChange={setRecentOp} placeholder="Невідомо" options={[{ value: 'none', label: 'Нічого' }, { value: 'sowing', label: 'Посів' }, { value: 'fertilizing', label: 'Підживлення' }, { value: 'protection', label: 'Обробка ЗЗР' }, { value: 'tillage', label: 'Обробіток ґрунту' }]} />
          {causes && (causes.missingContext.length ? (
            <Alert tone="info" title="Щоб показати можливі причини, дайте відповідь:">
              <ul>{causes.missingContext.map((q) => <li>{q}</li>)}</ul>
            </Alert>
          ) : (
            <div aria-live="polite">
              <h3>Можливі причини <Badge tone="warn">потребує перевірки</Badge></h3>
              <ol>
                {causes.causes.map((c) => <li><strong>{c.title}</strong> — {c.why} <span class="small muted">Як перевірити: {c.howToCheck}</span></li>)}
              </ol>
              <p class="small muted">Довідковий перелік, не діагноз. Ознайомтеся з IPM-заходами в розділі «Захист рослин» поля.</p>
            </div>
          ))}
          <p class="small muted">Питання для контексту: {CONTEXT_QUESTIONS.length} — що повніше, то корисніший перелік.</p>
        </Card>
        <Card title="5. Час і місце" id="where">
          <TextInput label="Час спостереження" type="datetime-local" value={observedAt} onInput={setObservedAt} required />
          <p class="small">Геоточка додається лише з вашого дозволу — для позначення на карті поля.</p>
          <Button small icon="flag" onClick={askGeo}>{geo ? 'Оновити геоточку' : 'Додати геоточку (GPS)'}</Button>
          {geo && <Button small variant="ghost" onClick={() => { setGeo(null); setGeoMsg('Геоточку прибрано'); }}>Прибрати</Button>}
          {geoMsg && <p class="small" aria-live="polite">{geoMsg}</p>}
        </Card>
        <Checkbox checked={draft} onChange={setDraft} label="Зберегти як чернетку (не надсилати на перевірку)" />
        <div class="row end">
          <Button type="submit" variant="primary" busy={busy} disabled={Boolean(blocked)}>{draft ? 'Зберегти чернетку' : 'Зберегти й надіслати на перевірку'}</Button>
        </div>
      </form>
    </div>
  );
}

export function ObservationDetailPage({ id }: { id: string }) {
  const { data, loading, error, reload } = useApi<{ observation: any; can_review: boolean }>(`/api/v1/observations/${id}`);
  const [review, setReview] = useState(false);
  const [guideSel, setGuideSel] = useState<string | null>(null);
  const guide = useGuide();
  const me = currentProfile();
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const o = data.observation;
  return (
    <div>
      <PageHead title={`Спостереження: ${OBS_CATEGORIES.find((c) => c.id === o.category)?.title ?? o.category}`} back={{ href: `/fields/${o.field_id}?tab=observations`, label: o.field_name }}
        actions={data.can_review && o.status === 'needs_review' ? <Button variant="primary" icon="check" onClick={() => setReview(true)}>Перевірити</Button> : undefined} />
      <div class="grid-2">
        <Card title="Запис" id="rec">
          <KV items={[
            ['Статус', <Badge tone={o.status === 'confirmed' ? 'ok' : o.status === 'rejected' ? 'danger' : 'warn'}>{VERIFICATION_STATUS_TEXT[o.status]}</Badge>],
            ['Поле', <a href={`/fields/${o.field_id}`}>{o.field_name}</a>],
            ['Час', fmtDateTime(o.observed_at)],
            ['Автор', o.author_name],
            ['Ознака', SYMPTOMS.find((s) => s.id === o.symptom)?.title ?? '—'],
            ...(o.guide_id ? [['Об’єкт', <><a href={`/identifier/${o.guide_id}`}>{o.guide_name ?? o.guide_id}</a>{o.status !== 'confirmed' && <span class="small muted"> (припущення)</span>}</>] as [string, any]] : []),
            ['Фаза', bbchTitle(o.bbch)],
            ['Ступінь', o.severity ? SEVERITY.find((s) => s.id === o.severity)?.title : '—'],
            ['Розподіл', DISTRIBUTION.find((d) => d.id === o.distribution)?.title ?? '—'],
            ['Геоточка', o.location ? `${o.location.coordinates[1].toFixed(5)}, ${o.location.coordinates[0].toFixed(5)}${o.location_accuracy_m ? ` (±${o.location_accuracy_m} м)` : ''}` : 'не додано'],
            ...(o.reviewer_name ? [['Перевірив', `${o.reviewer_name}, ${fmtDateTime(o.reviewed_at)}`] as [string, string]] : [])
          ]} />
          <p class="pre-line" style="margin-top:12px">{o.description}</p>
          {o.context?.location_note && <Alert tone="warn">{o.context.location_note}</Alert>}
          {o.review_note && <Alert tone={o.status === 'rejected' ? 'danger' : 'ok'} title="Коментар перевірки"><p>{o.review_note}</p></Alert>}
          <ServerPhotos ids={o.photo_ids} alt="Фото спостереження" />
          <ServerVoiceNotes ids={o.voice_note_ids} />
        </Card>
        <Card title="Можливі причини (довідка)" id="causes">
          {o.possible_causes?.length ? (
            <>
              <Badge tone="warn">потребує перевірки</Badge>
              <ol>{o.possible_causes.map((c: any) => <li><strong>{c.title}</strong> — {c.why}<br /><span class="small muted">Як перевірити: {c.howToCheck}</span></li>)}</ol>
            </>
          ) : <p class="muted">Перелік не формувався (ознаку не обрано або бракувало контексту).</p>}
        </Card>
      </div>
      {observationDetailExtras.map((X) => <X observation={o} canReview={data.can_review} reload={reload} me={me} />)}
      {review && (
        <VerifySheet title="Перевірка спостереження" url={`/api/v1/observations/${o.id}/review`} onClose={() => setReview(false)} onDone={reload}
          extra={GUIDE_KINDS.some((k) => k.id === o.category) ? { guide_id: (guideSel ?? o.guide_id) || null } : undefined}>
          {GUIDE_KINDS.some((k) => k.id === o.category) && (
            <Select label="Об’єкт (з визначника)" value={guideSel ?? o.guide_id ?? ''} onChange={(v) => setGuideSel(v)} placeholder="Не визначено"
              options={(guide.data?.items ?? []).filter((e) => e.kind === o.category).map((e) => ({ value: e.id, label: `${e.name}${e.id === o.guide_id ? ' — припущення автора' : ''}` }))}
              hint="Підтвердіть припущення автора чи ШІ або виберіть правильний об’єкт — це рахується в якості ШІ" />
          )}
        </VerifySheet>
      )}
    </div>
  );
}

export function ReviewQueuePage() {
  const { data, loading, error, reload } = useApi<{ items: any[] }>('/api/v1/observations/review-queue');
  return (
    <div>
      <PageHead title="Перевірка записів" />
      <p class="muted">Записи стають підтвердженим фактом лише після дії фахівця. Власні записи підтверджує інший фахівець.</p>
      <ErrorBox error={error} onRetry={reload} />
      {loading ? <Spinner /> : !data?.items.length ? <Empty icon="check">Черга порожня.</Empty> : (
        <Card title={`На перевірці: ${data.items.length}`} id="queue">
          <ul class="list">
            {data.items.map((o) => (
              <li>
                <a class="row-link" href={`/observations/${o.id}`}>
                  <Icon name="eye" />
                  <span class="grow">
                    <span class="title">{o.field_name}: {OBS_CATEGORIES.find((c) => c.id === o.category)?.title}</span>
                    <br /><span class="small muted">{fmtDateTime(o.observed_at)} · {o.author_name} · {o.description.slice(0, 80)}</span>
                    <span class="badges">
                      {o.info_requested_at && <Badge tone="warn" title="Агроном попросив автора уточнити">чекає уточнення</Badge>}
                      {o.has_ai && <Badge tone="info">ШІ</Badge>}
                      {o.guide_name && <Badge>{o.guide_name}</Badge>}
                      {o.comments > 0 && <Badge>коментарі: {o.comments}</Badge>}
                      {o.photo_ids?.length > 0 && <Badge>фото: {o.photo_ids.length}</Badge>}
                      {o.voice_note_ids?.length > 0 && <Badge>голос: {o.voice_note_ids.length}</Badge>}
                    </span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {isStaffRole() && <p class="small"><LinkButton small href="/fields">До полів</LinkButton></p>}
    </div>
  );
}

