// Імпорт меж полів із GeoJSON / KML (QGIS, Google Earth, геопортали) та експорт (ТЗ §11.2).
// Файл розбирається на пристрої; кожен полігон перевіряється тими самими правилами, що й намальований.
import { useMemo, useState } from 'preact/hooks';
import { errorMessage, post } from '../lib/api.js';
import { currentProfile } from '../lib/session.js';
import { navigate } from '../lib/router.js';
import { fmtHa } from '../lib/format.js';
import { Alert, Badge, Button, Card, Checkbox, PageHead, Select, TextInput, toast } from '../components/ui.js';
import { FieldsMap, MAP_COLORS, type MapFeature } from '../components/map.js';
import { MAX_IMPORT_BYTES, parseBoundaryFile, type ImportResult } from '../../../shared/src/geoimport.js';
import { uuid } from '../../../shared/src/ids.js';

interface Row {
  key: number;
  name: string;
  selected: boolean;
  status: 'ready' | 'invalid' | 'done' | 'error';
  message?: string;
  fieldId?: string;
}

export function BoundaryImportPage() {
  const profile = currentProfile()!;
  const farms = profile.farms;
  const [farmId, setFarmId] = useState<string>(farms.find((f) => f.type !== 'real')?.id ?? farms[0]?.id ?? '');
  const [file, setFile] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ImportResult | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);

  const onFile = async (f: File | null) => {
    setParsed(null);
    setRows([]);
    if (!f) return;
    if (f.size > MAX_IMPORT_BYTES) {
      toast(`Файл завеликий (понад ${MAX_IMPORT_BYTES / 1024 / 1024} МБ)`, 'error');
      return;
    }
    if (/\.kmz$/i.test(f.name)) {
      toast('KMZ — це архів: розпакуйте його (усередині doc.kml) або збережіть як KML у Google Earth', 'error');
      return;
    }
    setFile(f.name);
    const res = parseBoundaryFile(await f.text());
    setParsed(res);
    setRows(res.shapes.map((s) => ({ key: s.index, name: s.name, selected: s.problems.length === 0, status: s.problems.length ? 'invalid' : 'ready', message: s.problems.join('; ') })));
  };

  const features: MapFeature[] = useMemo(
    () => (parsed?.shapes ?? []).filter((s) => s.polygon).map((s) => ({ id: String(s.index), name: rows.find((r) => r.key === s.index)?.name ?? s.name, boundary: s.polygon!, color: s.problems.length ? MAP_COLORS.problem : MAP_COLORS.field })),
    [parsed, rows]
  );

  const doImport = async () => {
    if (!parsed) return;
    setBusy(true);
    const next = [...rows];
    for (const r of next) {
      if (!r.selected || r.status !== 'ready') continue;
      const shape = parsed.shapes.find((s) => s.index === r.key)!;
      try {
        const id = uuid();
        const res = await post<{ field: { id: string } }>('/api/v1/fields', { id, client_event_id: id, farm_id: farmId || undefined, name: r.name.trim() || shape.name, boundary: shape.polygon, geometry_source: 'import' });
        r.status = 'done';
        r.fieldId = res.field.id;
        r.message = undefined;
      } catch (e) {
        r.status = 'error';
        r.message = errorMessage(e);
      }
      setRows([...next]);
    }
    setBusy(false);
    const done = next.filter((r) => r.status === 'done').length;
    toast(done ? `Додано полів: ${done}` : 'Жодного поля не додано', done ? 'info' : 'error');
  };

  const ready = rows.filter((r) => r.selected && r.status === 'ready').length;
  return (
    <div>
      <PageHead title="Імпорт меж полів" back={{ href: '/fields', label: 'Поля' }} />
      <Card title="1. Файл" id="file">
        <p>GeoJSON (.geojson, .json) у системі координат WGS 84 або KML (.kml) з Google Earth, QGIS, геопорталів. Кожен полігон стане окремим полем; мультиполігон — кількома.</p>
        <label class="btn" style="display:inline-flex">
          Обрати файл…
          <input type="file" accept=".geojson,.json,.kml,.kmz,application/geo+json,application/vnd.google-earth.kml+xml" class="sr-only" onChange={(e) => void onFile((e.currentTarget as HTMLInputElement).files?.[0] ?? null)} />
        </label>
        {file && <span class="small muted" style="margin-left:8px">{file}</span>}
        {parsed?.errors.map((e) => <Alert tone="danger">{e}</Alert>)}
        {parsed?.warnings.map((w) => <Alert tone="warn">{w}</Alert>)}
        {parsed?.shapes.some((s) => s.had_z) && <p class="small muted">Висоту точок (Z) відкинуто — для меж поля вона не потрібна.</p>}
      </Card>
      {rows.length > 0 && (
        <>
          <Card title="2. Перегляд" id="preview">
            {features.length > 0 && <FieldsMap features={features} label="Межі з файлу" />}
          </Card>
          <Card title="3. Що імпортувати" id="rows">
            {farms.length > 1 && <Select label="Господарство" value={farmId} onChange={setFarmId} options={farms.map((f) => ({ value: f.id, label: f.name }))} />}
            <ul class="list">
              {rows.map((r) => {
                const s = parsed!.shapes.find((x) => x.index === r.key)!;
                return (
                  <li style="padding:8px 0">
                    <div class="row" style="gap:8px;align-items:flex-start;flex-wrap:wrap">
                      <Checkbox label={`№${r.key}`} checked={r.selected} disabled={r.status !== 'ready'} onChange={(v) => setRows(rows.map((x) => (x.key === r.key ? { ...x, selected: v } : x)))} />
                      <div style="flex:1;min-width:220px">
                        <TextInput label="Назва поля" value={r.name} onInput={(v) => setRows(rows.map((x) => (x.key === r.key ? { ...x, name: v } : x)))} maxLength={80} disabled={r.status === 'done'} />
                        <p class="small" style="margin:0">
                          {s.area_ha !== null ? fmtHa(s.area_ha) : '—'}{' '}
                          {r.status === 'invalid' && <Badge tone="danger">не можна імпортувати</Badge>}
                          {r.status === 'done' && <><Badge tone="ok">додано</Badge> <a href={`/fields/${r.fieldId}`}>відкрити</a></>}
                          {r.status === 'error' && <Badge tone="danger">помилка</Badge>}
                        </p>
                        {r.message && <p class="small" style="margin:4px 0 0;color:var(--danger)">{r.message}</p>}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div class="row" style="gap:8px;margin-top:12px">
              <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void doImport()}>Імпортувати ({ready})</Button>
              {rows.some((r) => r.status === 'done') && <Button onClick={() => navigate('/fields')}>До списку полів</Button>}
            </div>
            <p class="small muted">Джерело геометрії позначається як «імпорт» — це видно в паспорті поля. Площа рахується за межами; змінити межі можна вручну.</p>
          </Card>
        </>
      )}
    </div>
  );
}

/** Посилання на експорт меж (усі доступні поля або одне). */
export function BoundaryExportLinks({ fieldId }: { fieldId?: string }) {
  const q = fieldId ? `&ids=${fieldId}` : '';
  return (
    <span class="row" style="gap:6px;display:inline-flex">
      <a class="btn small" href={`/api/v1/boundaries/export?format=geojson${q}`} download rel="external">GeoJSON</a>
      <a class="btn small" href={`/api/v1/boundaries/export?format=kml${q}`} download rel="external">KML</a>
    </span>
  );
}
