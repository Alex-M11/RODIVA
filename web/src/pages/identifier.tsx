// Довідник-визначник (ТЗ §30.2, §32.1): працює офлайн і без ШІ — відмітьте ознаки, записи впорядкуються за збігом.
// Опис, з чим можна сплутати, поріг шкодочинності з джерелом, IPM-заходи. Препаратів і норм тут немає —
// лише посилання на довідник державного реєстру (ТЗ §27.3, §30.6).
import { useMemo, useState } from 'preact/hooks';
import { api, errorMessage, post, put, useApi } from '../lib/api.js';
import { navigate, useLocation } from '../lib/router.js';
import { compressImage } from '../lib/media.js';
import { fmtDate } from '../lib/format.js';
import { Alert, askConfirm, Badge, Button, Card, Checkbox, Empty, ErrorBox, KV, LinkButton, PageHead, Select, Sheet, SourceButton, Spinner, StaleNote, TextArea, TextInput, toast } from '../components/ui.js';
import { SpeakButton } from '../components/speak.js';
import { Icon } from '../components/icons.js';
import { GuideImage, kindIcon, useCropNames, useGuide } from '../components/guide.js';
import { GUIDE_KINDS, GUIDE_TRAITS, guideKindTitle, rankGuide, traitTitle, type GuideEntryPublic, type GuideKind, type IllustrationType } from '../../../shared/src/guide.js';
import { uuid } from '../../../shared/src/ids.js';
import { Prose } from './learning.js';

function TraitChips({ kind, selected, onToggle }: { kind: GuideKind | ''; selected: string[]; onToggle: (id: string) => void }) {
  const groups: Array<{ title: string; items: typeof GUIDE_TRAITS }> = [
    { title: 'Де помітно', items: GUIDE_TRAITS.filter((t) => t.group === 'where') },
    ...(kind ? [{ title: 'Як виглядає', items: GUIDE_TRAITS.filter((t) => t.group === 'look' && t.kind === kind) }]
      : GUIDE_KINDS.map((k) => ({ title: `Як виглядає: ${k.plural.toLowerCase()}`, items: GUIDE_TRAITS.filter((t) => t.group === 'look' && t.kind === k.id) })))
  ];
  return (
    <>
      {groups.map((g) => (
        <div class="field" role="group" aria-label={g.title}>
          <span class="label">{g.title}</span>
          <div class="chip-row">
            {g.items.map((t) => <button type="button" class="chip" aria-pressed={selected.includes(t.id)} onClick={() => onToggle(t.id)}>{t.title}</button>)}
          </div>
        </div>
      ))}
    </>
  );
}

export function IdentifierPage() {
  const loc = useLocation();
  const guide = useGuide();
  const cropName = useCropNames();
  const kind = (GUIDE_KINDS.some((k) => k.id === loc.query.get('kind')) ? loc.query.get('kind') : '') as GuideKind | '';
  const [traits, setTraits] = useState<string[]>((loc.query.get('traits') ?? '').split(',').filter(Boolean));
  const [crop, setCrop] = useState(loc.query.get('crop') ?? '');
  const [q, setQ] = useState(loc.query.get('q') ?? '');
  const [creating, setCreating] = useState(false);
  const setKind = (k: string) => {
    const qs = new URLSearchParams(loc.query);
    if (k) qs.set('kind', k);
    else qs.delete('kind');
    // ознаки іншого типу знімаємо, щоб не ховали результати
    setTraits(traits.filter((t) => GUIDE_TRAITS.find((x) => x.id === t)?.kind === 'any' || GUIDE_TRAITS.find((x) => x.id === t)?.kind === k || !k));
    navigate(`/identifier${qs.toString() ? `?${qs}` : ''}`, { replace: true });
  };
  const items = guide.data?.items ?? [];
  const ranked = useMemo(() => rankGuide(items, { kind, crop, traits, q }), [items, kind, crop, traits.join(','), q]);
  const crops = [...new Set(items.flatMap((e) => e.crops))].sort((a, b) => cropName(a).localeCompare(cropName(b), 'uk'));
  const toggle = (id: string) => setTraits(traits.includes(id) ? traits.filter((t) => t !== id) : [...traits, id]);
  return (
    <div>
      <PageHead title="Визначник" actions={guide.data?.can_edit && <Button icon="plus" onClick={() => setCreating(true)}>Новий запис</Button>}>
        <p class="muted">Працює без інтернету й без ШІ: відмітьте ознаки, які бачите, — записи впорядкуються за збігом. Остаточне визначення робить агроном.</p>
      </PageHead>
      <StaleNote stale={guide.stale} at={guide.at} />
      <ErrorBox error={guide.data ? null : guide.error} onRetry={guide.reload} />
      <div class="chip-row" role="group" aria-label="Тип об’єкта" style="margin-bottom:12px">
        <button type="button" class="chip" aria-pressed={!kind} onClick={() => setKind('')}>Усі</button>
        {GUIDE_KINDS.map((k) => <button type="button" class="chip" aria-pressed={kind === k.id} onClick={() => setKind(k.id)}><Icon name={kindIcon(k.id)} size={16} /> {k.plural}</button>)}
      </div>
      <div class="grid-2 identifier-layout">
        <Card title="Ознаки" id="traits">
          <div class="inline-fields">
            <TextInput label="Пошук за назвою" value={q} onInput={setQ} placeholder="напр. осот, Septoria" />
            <Select label="Культура" value={crop} onChange={setCrop} placeholder="Будь-яка" options={crops.map((c) => ({ value: c, label: cropName(c) }))} />
          </div>
          <TraitChips kind={kind} selected={traits} onToggle={toggle} />
          {(traits.length > 0 || q || crop) && <Button small variant="ghost" icon="x" onClick={() => { setTraits([]); setQ(''); setCrop(''); }}>Скинути</Button>}
        </Card>
        <Card title={traits.length ? `Найбільш схожі (${ranked.length})` : `Записи (${ranked.length})`} id="results">
          {guide.loading && !guide.data ? <Spinner /> : !ranked.length ? (
            <Empty icon="search">Немає записів з такими ознаками. Зніміть частину ознак або надішліть фото агроному — <a href="/observations/new">нове спостереження</a>.</Empty>
          ) : (
            <ul class="list guide-list" aria-live="polite">
              {ranked.map((e) => (
                <li>
                  <a class="row-link" href={`/identifier/${e.id}`}>
                    <GuideImage entry={e} size="sm" />
                    <span class="grow">
                      <span class="title">{e.name}</span> {e.status === 'demo' && <Badge title="Опис ще не перевірив агроном коледжу">демо</Badge>} {e.regulated && <Badge tone="danger">регульований</Badge>}
                      <br /><span class="small muted"><i>{e.latin}</i> · {guideKindTitle(e.kind)}</span>
                      {traits.length > 0 && <><br /><span class="small">Збіг ознак: {e.matched.length} з {traits.length}{e.matched.length ? ` — ${e.matched.map(traitTitle).join(', ').toLowerCase()}` : ''}</span></>}
                    </span>
                    {traits.length > 0 && <Badge tone={e.score >= 0.75 ? 'ok' : e.score >= 0.4 ? 'info' : 'default'}>{Math.round(e.score * 100)} %</Badge>}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      {creating && <GuideEditSheet onClose={() => setCreating(false)} onSaved={(id) => navigate(`/identifier/${id}`)} />}
    </div>
  );
}

export function GuideEntryPage({ id }: { id: string }) {
  const guide = useGuide();
  const detail = useApi<{ entry: GuideEntryPublic; can_edit: boolean; can_review: boolean; stats: { confirmed: number; fields: number } }>(`/api/v1/guide/${id}`);
  const cropName = useCropNames();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const e = detail.data?.entry ?? guide.data?.items.find((x) => x.id === id) ?? null;
  if (!e && (guide.loading || detail.loading)) return <Spinner />;
  if (!e) return <ErrorBox error={detail.error ?? guide.error ?? { message: 'Запис довідника не знайдено' }} onRetry={detail.reload} />;
  const setStatus = async (status: 'reviewed' | 'retired' | 'demo') => {
    setBusy(true);
    try {
      await post(`/api/v1/guide/${id}/status`, { version: e.version, status });
      toast(status === 'reviewed' ? 'Запис позначено перевіреним' : status === 'retired' ? 'Запис виведено з ужитку' : 'Запис знову потребує перевірки');
      detail.reload();
      guide.reload();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  const obsHref = `/observations/new?category=${e.kind}&guide_id=${e.id}&description=${encodeURIComponent(`${e.name}: `)}`;
  return (
    <div>
      <PageHead title={e.name} back={{ href: `/identifier?kind=${e.kind}`, label: 'Визначник' }} actions={
        <>
          {detail.data?.can_edit && <Button icon="edit" onClick={() => setEditing(true)}>Редагувати</Button>}
          {detail.data?.can_review && e.status === 'demo' && <Button variant="primary" icon="check" busy={busy} onClick={() => setStatus('reviewed')}>Позначити перевіреним</Button>}
        </>
      }>
        <p class="muted"><i>{e.latin}</i>{e.aliases.length ? ` · також: ${e.aliases.join(', ')}` : ''}</p>
      </PageHead>
      <StaleNote stale={detail.stale || (!detail.data && guide.stale)} at={detail.at ?? guide.at} />
      {e.status === 'demo' && <Alert tone="warn" title="Навчальний демо-зміст">Опис ще не перевірив агроном коледжу; пороги шкодочинності — орієнтовні. Остаточне визначення — за фахівцем.</Alert>}
      {e.status === 'retired' && <Alert tone="danger">Запис виведено з ужитку — він не показується у визначнику й сканері.</Alert>}
      {e.regulated && <Alert tone="danger" title="Регульований (карантинний) організм">Про нові осередки повідомляйте агроному чи фахівцям фітосанітарного контролю.</Alert>}
      <div class="grid-2">
        <Card title="Як виглядає" id="look">
          <div class="guide-gallery">
            <GuideImage entry={{ ...e, photo_ids: [] }} size="lg" />
            {e.photo_ids.map((pid, i) => <a class="photo-thumb" href={`/api/v1/photos/${pid}`} target="_blank" rel="noopener external"><img src={`/api/v1/photos/${pid}`} alt={`Еталонне фото ${i + 1}: ${e.name}`} loading="lazy" /></a>)}
          </div>
          <p>{e.summary}</p>
          <KV items={[
            ['Тип', <><Icon name={kindIcon(e.kind)} size={16} /> {guideKindTitle(e.kind)}</>],
            ['Культури', e.crops.length ? e.crops.map(cropName).join(', ') : 'різні'],
            ['Коли шукати', e.timing ?? '—'],
            ['Стан запису', e.status === 'reviewed' ? <Badge tone="ok">перевірено{e.reviewer_name ? `: ${e.reviewer_name}` : ''}{e.reviewed_at ? `, ${fmtDate(e.reviewed_at)}` : ''}</Badge> : e.status === 'demo' ? <Badge>демо, на перевірці</Badge> : <Badge tone="danger">виведено</Badge>]
          ]} />
          {e.traits.length > 0 && <div class="chip-row" style="margin-top:8px" aria-label="Ознаки">{e.traits.map((t) => <span class="chip static">{traitTitle(t)}</span>)}</div>}
        </Card>
        <Card title="Як упізнати" id="features" actions={<SpeakButton text={[e.name, e.summary, e.features, e.confusions ? `З чим можна сплутати. ${e.confusions}` : ''].filter(Boolean).join('. ')} />}>
          <Prose text={e.features} />
          {e.confusions && <><h3>З чим можна сплутати</h3><Prose text={e.confusions} /></>}
          {e.harm && <><h3>Шкодочинність</h3><Prose text={e.harm} /></>}
        </Card>
      </div>
      {e.threshold && (
        <Card title="Поріг шкодочинності" id="threshold" actions={e.threshold_source && <SourceButton title={e.threshold_source.title} url={e.threshold_source.url} />}>
          <Prose text={e.threshold} />
        </Card>
      )}
      <Card title="Інтегрований захист (IPM)" id="ipm" actions={e.source && <SourceButton title={e.source.title} url={e.source.url} checkedAt={e.source.checked_at} version={e.version} />}>
        <Prose text={e.ipm} />
        <Alert tone="info">Препарати й норми — лише в <a href="/registry">довіднику державного реєстру</a> з регламентом для культури. Визначник і ШІ їх не призначають.</Alert>
      </Card>
      <div class="row">
        <LinkButton variant="primary" icon="eye" href={obsHref}>Записати спостереження</LinkButton>
        <LinkButton icon="scan" href={`/scanner?task=${e.kind}`}>Розпізнати за фото</LinkButton>
        {detail.data?.stats && detail.data.stats.confirmed > 0 && <span class="small muted">Підтверджено агрономом на полях господарства: {detail.data.stats.confirmed} (полів: {detail.data.stats.fields})</span>}
      </div>
      {detail.data?.can_review && e.status !== 'retired' && (
        <p class="small" style="margin-top:16px"><Button small variant="ghost" busy={busy} onClick={() => void askConfirm('Вивести запис з ужитку? Він зникне з визначника й сканера.', { ok: 'Вивести з ужитку', danger: true }).then((ok) => { if (ok) void setStatus('retired'); })}>Вивести з ужитку</Button></p>
      )}
      {detail.data?.can_edit && e.status === 'retired' && <p><Button small busy={busy} onClick={() => setStatus('demo')}>Повернути (на перевірку)</Button></p>}
      {editing && <GuideEditSheet entry={e} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); detail.reload(); guide.reload(); }} />}
    </div>
  );
}

const ILLUSTRATION_TYPES: Array<{ value: IllustrationType; label: string }> = [
  { value: 'beetle_striped', label: 'Жук смугастий' }, { value: 'beetle_small', label: 'Дрібний жук на бутонах' }, { value: 'beetle_hairy', label: 'Опушений жук на колосі' },
  { value: 'shield_bug', label: 'Клоп зі щитком' }, { value: 'stem_borer', label: 'Гусениця в стеблі' }, { value: 'leaf_spots', label: 'Плями на листку' },
  { value: 'leaf_pustules', label: 'Подушечки (іржа)' }, { value: 'leaf_coating', label: 'Наліт на листку' }, { value: 'ear_blight', label: 'Уражений колос' },
  { value: 'compound_leaf_blight', label: 'Складний листок з плямами' }, { value: 'weed_dissected', label: 'Бур’ян із розсіченими листками' },
  { value: 'weed_spiny', label: 'Бур’ян колючий' }, { value: 'weed_rhombic', label: 'Бур’ян з ромбічними листками' }, { value: 'weed_oval', label: 'Бур’ян з овальними листками' },
  { value: 'grass_rhizome', label: 'Злак з кореневищем' }, { value: 'grass_panicle', label: 'Злак із щетинистою волоттю' }
];

function GuideEditSheet({ entry, onClose, onSaved }: { entry?: GuideEntryPublic; onClose: () => void; onSaved: (id: string) => void }) {
  const crops = useApi<{ crops: Array<{ id: string; name: string }> }>('/api/v1/reference/crops');
  const [slug, setSlug] = useState('');
  const [kind, setKind] = useState<GuideKind>(entry?.kind ?? 'weed');
  const [name, setName] = useState(entry?.name ?? '');
  const [latin, setLatin] = useState(entry?.latin ?? '');
  const [aliases, setAliases] = useState((entry?.aliases ?? []).join(', '));
  const [cropIds, setCropIds] = useState<string[]>(entry?.crops ?? []);
  const [traits, setTraits] = useState<string[]>(entry?.traits ?? []);
  const [summary, setSummary] = useState(entry?.summary ?? '');
  const [features, setFeatures] = useState(entry?.features ?? '');
  const [confusions, setConfusions] = useState(entry?.confusions ?? '');
  const [harm, setHarm] = useState(entry?.harm ?? '');
  const [timing, setTiming] = useState(entry?.timing ?? '');
  const [threshold, setThreshold] = useState(entry?.threshold ?? '');
  const [ipm, setIpm] = useState(entry?.ipm ?? '');
  const [regulated, setRegulated] = useState(entry?.regulated ?? false);
  const [ill, setIll] = useState<IllustrationType>(entry?.illustration?.type ?? 'weed_oval');
  const [main, setMain] = useState(entry?.illustration?.main ?? '#6b8e4e');
  const [accent, setAccent] = useState(entry?.illustration?.accent ?? '#3d6b2a');
  const [photos, setPhotos] = useState<string[]>(entry?.photo_ids ?? []);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const cropOptions = [...(crops.data?.crops ?? []).filter((c) => c.id !== 'fallow'), { id: 'potato', name: 'Картопля' }];
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setErr(null);
    try {
      const ids = [...photos];
      for (const f of Array.from(files).slice(0, 8 - ids.length)) {
        const blob = await compressImage(f);
        const id = uuid();
        await api('POST', `/api/v1/photos?id=${id}`, undefined, { body: blob, headers: { 'Content-Type': 'image/jpeg' } });
        ids.push(id);
      }
      setPhotos(ids);
    } catch (e) {
      setErr(errorMessage(e));
    }
  };
  const save = async () => {
    setBusy(true);
    setErr(null);
    const body = {
      kind, name, latin, aliases: aliases.split(',').map((s) => s.trim()).filter(Boolean), crops: cropIds, traits,
      summary, features, confusions: confusions || null, harm: harm || null, timing: timing || null, threshold: threshold || null,
      threshold_source_id: entry?.threshold_source?.id ?? null, ipm, regulated, illustration: { type: ill, main, accent }, photo_ids: photos,
      source_id: entry?.source?.id ?? null
    };
    try {
      if (entry) {
        await put(`/api/v1/guide/${entry.id}`, { ...body, version: entry.version });
        toast('Збережено — запис знову чекає перевірки агрономом');
        onSaved(entry.id);
      } else {
        await post('/api/v1/guide', { ...body, id: slug });
        toast('Запис додано — він позначений як демо до перевірки агрономом');
        onSaved(slug);
      }
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={entry ? `Редагування: ${entry.name}` : 'Новий запис визначника'} onClose={onClose} wide>
      {err && <Alert tone="danger">{err}</Alert>}
      <Alert tone="info">Без назв препаратів і норм — лише ознаки, IPM-заходи й посилання на довідник реєстру. Після змін запис знову перевіряє агроном.</Alert>
      {!entry && <TextInput label="Ідентифікатор (латиницею)" value={slug} onInput={(v) => setSlug(v.toLowerCase())} hint="Напр. sonchus-arvensis — використовується в посиланнях" required />}
      <div class="inline-fields">
        <Select label="Тип" value={kind} onChange={(v) => setKind(v as GuideKind)} options={GUIDE_KINDS.map((k) => ({ value: k.id, label: k.title }))} />
        <TextInput label="Назва" value={name} onInput={setName} required />
        <TextInput label="Латинська назва" value={latin} onInput={setLatin} required />
      </div>
      <TextInput label="Синоніми й інші назви (через кому)" value={aliases} onInput={setAliases} hint="Латинські синоніми допомагають зіставити відповідь ШІ із записом" />
      <fieldset class="field"><legend><strong>Культури</strong></legend>
        <div class="chip-row">{cropOptions.map((c) => <button type="button" class="chip" aria-pressed={cropIds.includes(c.id)} onClick={() => setCropIds(cropIds.includes(c.id) ? cropIds.filter((x) => x !== c.id) : [...cropIds, c.id])}>{c.name}</button>)}</div>
      </fieldset>
      <TraitChips kind={kind} selected={traits} onToggle={(t) => setTraits(traits.includes(t) ? traits.filter((x) => x !== t) : [...traits, t])} />
      <TextInput label="Коротко" value={summary} onInput={setSummary} required />
      <TextArea label="Як упізнати" value={features} onInput={setFeatures} rows={4} required />
      <TextArea label="З чим можна сплутати" value={confusions} onInput={setConfusions} rows={2} />
      <TextArea label="Шкодочинність" value={harm} onInput={setHarm} rows={2} />
      <TextInput label="Коли шукати" value={timing} onInput={setTiming} />
      <TextArea label="Поріг шкодочинності (з посиланням на рекомендації)" value={threshold} onInput={setThreshold} rows={2} />
      <TextArea label="Інтегрований захист (IPM): список з «• »" value={ipm} onInput={setIpm} rows={5} required />
      <Checkbox checked={regulated} onChange={setRegulated} label="Регульований (карантинний) організм" />
      <fieldset class="field"><legend><strong>Схематичний малюнок</strong></legend>
        <div class="inline-fields">
          <Select label="Вигляд" value={ill} onChange={(v) => setIll(v as IllustrationType)} options={ILLUSTRATION_TYPES} />
          <label class="field"><span class="label">Основний колір</span><input type="color" value={main} onInput={(e) => setMain((e.currentTarget as HTMLInputElement).value)} /></label>
          <label class="field"><span class="label">Додатковий колір</span><input type="color" value={accent} onInput={(e) => setAccent((e.currentTarget as HTMLInputElement).value)} /></label>
          <GuideImage entry={{ name: name || 'Новий запис', illustration: { type: ill, main, accent }, photo_ids: [] }} size="sm" />
        </div>
      </fieldset>
      <fieldset class="field"><legend><strong>Еталонні фото коледжу ({photos.length}/8)</strong></legend>
        <p class="small muted">Фото стискаються на пристрої, метадані (EXIF, GPS) не передаються. Їх бачитимуть усі користувачі визначника.</p>
        <div class="photo-strip">{photos.map((pid) => <span class="photo-thumb"><img src={`/api/v1/photos/${pid}`} alt="Еталонне фото" /><button type="button" class="btn small ghost" onClick={() => setPhotos(photos.filter((x) => x !== pid))}>Прибрати</button></span>)}</div>
        {photos.length < 8 && <label class="btn" style="margin-top:8px"><Icon name="camera" /> Додати фото<input type="file" accept="image/*" multiple class="sr-only" onChange={(e) => upload((e.currentTarget as HTMLInputElement).files)} /></label>}
      </fieldset>
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={!name.trim() || !latin.trim() || summary.trim().length < 5 || features.trim().length < 10 || ipm.trim().length < 10 || (!entry && !/^[a-z0-9][a-z0-9-]{1,63}$/.test(slug))} onClick={save}>Зберегти</Button>
      </div>
    </Sheet>
  );
}
