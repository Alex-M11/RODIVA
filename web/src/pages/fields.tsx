// Поля: карта і список (ТЗ §4 «Поля»), створення й редагування меж з площею наживо.
import { useMemo, useState, useRef } from 'preact/hooks';
import { errorMessage, fieldErrors, patch, post, useApi } from '../lib/api.js';
import { navigate, setQuery, useLocation } from '../lib/router.js';
import { currentProfile, isStaffRole } from '../lib/session.js';
import { fmtDate, fmtHa, fmtRange } from '../lib/format.js';
import { FieldsMap, DrawMap, MAP_COLORS, type DrawResult, type MapFeature } from '../components/map.js';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, LinkButton, PageHead, revealFirstError, Select, Spinner, StaleNote, Tabs, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { CADASTRAL_RE, normalizeCadastral, PRIVACY_TEXT, type PrivacyLevel } from '../../../shared/src/domain.js';
import { BoundaryExportLinks } from './boundaries.js';

export function FieldsPage() {
  const loc = useLocation();
  const archived = loc.query.get('archived') === '1';
  const view = loc.query.get('view') ?? 'map';
  const { data, error, loading, stale, at, reload } = useApi<{ items: any[]; group_fields: any[] }>(`/api/v1/fields${archived ? '?archived=1' : ''}`);
  const [q, setQ] = useState('');
  const items = (data?.items ?? []).filter((f) => !q || f.name.toLowerCase().includes(q.toLowerCase()) || (f.current_cycle?.crop_name ?? '').toLowerCase().includes(q.toLowerCase()));
  const features = useMemo<MapFeature[]>(() => [
    ...items.map((f) => ({
      id: f.id,
      name: f.name,
      boundary: f.boundary,
      color: MAP_COLORS.field,
      href: `/fields/${f.id}`,
      label: `${fmtHa(f.area_ha)}${f.current_cycle ? ` · ${f.current_cycle.crop_name}` : ''}`
    })),
    ...(data?.group_fields ?? []).map((g) => ({ id: g.id, name: `${g.name} (одногрупники)`, point: g.approx_point, color: MAP_COLORS.approx, dashed: true, label: `${g.crop_name ?? 'культура не вказана'} · ~${g.area_ha} га · розташування приблизне` }))
  ], [data, q]);

  return (
    <div>
      <PageHead title={archived ? 'Архів полів' : 'Поля'} actions={<>
        <LinkButton href="/fields/new" variant="primary" icon="plus">Нове поле</LinkButton>
        <LinkButton href="/fields/import" icon="upload">Імпорт меж</LinkButton>
        <LinkButton href={archived ? '/fields' : '/fields?archived=1'} small>{archived ? 'Активні поля' : 'Архів сезонів'}</LinkButton>
      </>} />
      <ErrorBox error={error} onRetry={reload} />
      <StaleNote stale={stale} at={at} />
      {!archived && items.some((f) => f.boundary) && <p class="small muted" style="margin:0 0 8px">Експорт меж усіх ваших полів: <BoundaryExportLinks /></p>}
      <div class="search-row" style="margin-bottom:12px">
        <TextInput label="Пошук за назвою або культурою" value={q} onInput={setQ} />
      </div>
      <Tabs label="Подання полів" tabs={[{ id: 'map', label: 'Карта' }, { id: 'list', label: 'Список' }]} active={view} onChange={(v) => setQuery('view', v)} />
      {loading ? <Spinner /> : !items.length && !(data?.group_fields?.length) ? (
        <Empty icon="map">{archived ? 'Архів порожній.' : <>Полів ще немає. <a href="/fields/new">Додайте перше поле</a> — намалюйте межі на карті.</>}</Empty>
      ) : view === 'map' ? (
        <div role="tabpanel" id="panel-map" aria-labelledby="tab-map">
          <FieldsMap features={features} height="tall" label="Карта полів" />
          <p class="small muted" style="margin-top:8px">Точні межі бачать лише користувачі з доступом до поля. Поля одногрупників показано приблизно (~1 км) — якщо їхні автори дозволили.</p>
          <FieldList items={items} />
        </div>
      ) : (
        <div role="tabpanel" id="panel-list" aria-labelledby="tab-list">
          <FieldList items={items} />
        </div>
      )}
    </div>
  );
}

function FieldList({ items }: { items: any[] }) {
  return (
    <Card title={`Поля (${items.length})`} id="fields-list">
      <ul class="list">
        {items.map((f) => (
          <li>
            <a class="row-link" href={`/fields/${f.id}`}>
              <Icon name="leaf" />
              <span class="grow">
                <span class="title">{f.name}</span> <span class="muted">· {fmtHa(f.area_ha)}{f.area_source === 'manual' ? ' (вручну)' : ''}</span>
                <br />
                <span class="small muted">
                  {f.current_cycle ? `${f.current_cycle.crop_name}${f.current_cycle.variety_name ? ` «${f.current_cycle.variety_name}»` : ''} · сезон ${f.current_cycle.season_year}` : 'Культуру не вказано'}
                  {f.current_cycle?.sowing_date ? ` · посів ${fmtDate(f.current_cycle.sowing_date)}` : ''}
                  {f.current_cycle?.harvest_from ? ` · збір ${fmtRange(f.current_cycle.harvest_from, f.current_cycle.harvest_to)} (прогноз)` : ''}
                </span>
              </span>
              {f.open_observations > 0 && <Badge tone="info">{f.open_observations} на перевірці</Badge>}
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function FieldFormPage({ id }: { id?: string }) {
  const profile = currentProfile()!;
  const existing = useApi<{ field: any }>(id ? `/api/v1/fields/${id}` : null);
  const all = useApi<{ items: any[] }>('/api/v1/fields');
  if (id && existing.loading) return <Spinner />;
  if (id && existing.error) return <ErrorBox error={existing.error} onRetry={existing.reload} />;
  return <FieldForm key={id ?? 'new'} field={existing.data?.field ?? null} context={(all.data?.items ?? []).filter((f) => f.id !== id && f.boundary).map((f) => ({ id: f.id, name: f.name, boundary: f.boundary }))} farms={profile.farms} />;
}

function FieldForm({ field, context, farms }: { field: any | null; context: MapFeature[]; farms: Array<{ id: string; name: string; type: string }> }) {
  const [name, setName] = useState<string>(field?.name ?? '');
  const [farmId, setFarmId] = useState<string>(field?.farm_id ?? farms.find((f) => f.type !== 'real')?.id ?? farms[0]?.id ?? '');
  const [draw, setDraw] = useState<DrawResult>({ polygon: field?.boundary ?? null, areaHa: field?.geometry_area_ha ?? null, selfIntersects: false, source: 'drawn', accuracy: null });
  const [manual, setManual] = useState<boolean>(field?.area_source === 'manual');
  const [manualArea, setManualArea] = useState<string>(field?.area_source === 'manual' ? String(field.area_ha) : '');
  const [reason, setReason] = useState<string>(field?.area_manual_reason ?? '');
  const [soilType, setSoilType] = useState<string>(field?.soil_type ?? '');
  const [privacy, setPrivacy] = useState<PrivacyLevel>(field?.privacy_level ?? 'private');
  const staff = isStaffRole();
  const [cadastral, setCadastral] = useState<string>(field?.cadastral_number ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState<any>(null);
  const boundaryChanged = !field || JSON.stringify(draw.polygon) !== JSON.stringify(field.boundary);

  const formRef = useRef<HTMLFormElement>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    const local: Record<string, string> = {};
    if (!name.trim()) local.name = 'Вкажіть назву поля';
    if (draw.selfIntersects) local.boundary = 'Межа перетинає сама себе — виправте точки';
    if (!manual && !draw.polygon) local.boundary = 'Намалюйте межі (щонайменше 3 точки) або вкажіть площу вручну';
    if (manual) {
      const a = Number(manualArea.replace(',', '.'));
      if (!(a > 0)) local.area = 'Вкажіть площу більше 0 га';
      if (reason.trim().length < 5) local.reason = 'Поясніть, чому площа вводиться вручну (щонайменше 5 символів)';
    }
    if (staff && cadastral.trim() && !CADASTRAL_RE.test(normalizeCadastral(cadastral))) local.cadastral_number = 'Формат: 1234567890:12:345:6789';
    setErrs(local);
    if (Object.keys(local).length) {
      setError('Перевірте позначені поля');
      revealFirstError(formRef.current);
      return;
    }
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = {
      name: name.trim(),
      soil_type: soilType.trim() || undefined,
      privacy_level: privacy,
      area_manual: manual ? { value: Number(manualArea.replace(',', '.')), unit: 'ha', reason: reason.trim() } : undefined
    };
    if (staff && (cadastral.trim() || field?.cadastral_number)) body.cadastral_number = cadastral.trim() ? normalizeCadastral(cadastral) : null;
    if (boundaryChanged && draw.polygon) {
      body.boundary = draw.polygon;
      body.geometry_source = draw.source;
      if (draw.accuracy) body.geometry_accuracy_m = draw.accuracy;
    }
    try {
      if (field) {
        if (!manual && field.area_source === 'manual') body.area_manual = null;
        const r = await patch<{ field: any }>(`/api/v1/fields/${field.id}`, { ...body, version: conflict?.version ?? field.version });
        toast('Поле збережено');
        navigate(`/fields/${r.field.id}`);
      } else {
        const r = await post<{ field: any }>('/api/v1/fields', { ...body, farm_id: farmId || undefined });
        toast('Поле створено');
        navigate(`/fields/${r.field.id}`);
      }
    } catch (err) {
      const ae = err as { code?: string; details?: any };
      if (ae.code === 'conflict' && ae.details?.server) {
        setConflict(ae.details.server);
        setError('Поле вже змінив інший користувач. Перевірте актуальні дані нижче й збережіть ще раз, якщо ваші зміни правильні.');
      } else setError(errorMessage(err));
      setErrs(fieldErrors(err));
      revealFirstError(formRef.current);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <PageHead title={field ? `Межі й паспорт: ${field.name}` : 'Нове поле'} back={field ? { href: `/fields/${field.id}`, label: field.name } : { href: '/fields', label: 'Поля' }} />
      <form ref={formRef} onSubmit={submit} noValidate>
        {error && <Alert tone="danger">{error}</Alert>}
        {conflict && (
          <Alert tone="warn" title="Актуальна версія на сервері">
            <p>Назва: {conflict.name}; площа: {fmtHa(conflict.area_ha)}; версія {conflict.version}.</p>
          </Alert>
        )}
        <div class="grid-2">
          <div>
            <TextInput label="Назва поля" value={name} onInput={setName} required error={errs.name} hint="Наприклад: №3 Біля ставу" />
            {!field && farms.length > 1 && (
              <Select label="Господарство" value={farmId} onChange={setFarmId} options={farms.map((f) => ({ value: f.id, label: f.name }))} />
            )}
            <TextInput label="Тип ґрунту" value={soilType} onInput={setSoilType} hint="Якщо невідомо — залиште порожнім. Аналізи ґрунту додаються окремо з датою й джерелом." />
            {staff && (
              <TextInput label="Кадастровий номер (за наявності)" value={cadastral} onInput={setCadastral} error={errs.cadastral_number} placeholder="1234567890:12:345:6789" maxLength={40}
                hint="Бачить лише персонал: за номером у публічній кадастровій карті видно власника ділянки." />
            )}
            <Select<PrivacyLevel> label="Приватність геоданих" value={privacy} onChange={setPrivacy}
              options={(Object.keys(PRIVACY_TEXT) as PrivacyLevel[]).map((k) => ({ value: k, label: PRIVACY_TEXT[k] }))}
              hint="Точні координати ніколи не публікуються відкрито." />
          </div>
          <div>
            <Card title="Площа" id="area" headingLevel={3}>
              <p class="stat"><span class="value" aria-live="polite">{draw.areaHa ? fmtHa(Math.round(draw.areaHa * 100) / 100) : '—'}</span><span class="label">за межами (геодезично, WGS 84)</span></p>
              {draw.selfIntersects && <p class="error-text" role="alert">Межа перетинає сама себе — перемістіть точки.</p>}
              {errs.boundary && <p class="error-text" role="alert">{errs.boundary}</p>}
              <Checkbox checked={manual} onChange={setManual} label="Вказати площу вручну" hint="Лише з поясненням причини — зміна фіксується в журналі." />
              {manual && (
                <>
                  <TextInput label="Площа, га" value={manualArea} onInput={setManualArea} inputMode="decimal" required error={errs.area} />
                  <TextInput label="Причина ручного введення" value={reason} onInput={setReason} required error={errs.reason} hint="Наприклад: площа за державним актом, межі ще не обміряні" />
                </>
              )}
            </Card>
          </div>
        </div>
        <Card title="Межі поля" id="draw">
          <DrawMap initial={field?.boundary ?? null} onChange={setDraw} context={context} />
        </Card>
        <div class="row end">
          <LinkButton href={field ? `/fields/${field.id}` : '/fields'}>Скасувати</LinkButton>
          <Button type="submit" variant="primary" busy={busy}>{field ? 'Зберегти зміни' : 'Створити поле'}</Button>
        </div>
      </form>
    </div>
  );
}

