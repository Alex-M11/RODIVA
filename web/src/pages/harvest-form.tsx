// Збір урожаю (ТЗ §6 Harvest): кількість, вологість, якість, зберігання, джерело вимірювання.
import { useState } from 'preact/hooks';
import { useApi } from '../lib/api.js';
import { navigate } from '../lib/router.js';
import { discardItem, enqueue, flush, listOutbox } from '../lib/sync.js';
import { localDateInput } from '../lib/format.js';
import { Alert, Button, Card, ErrorBox, LinkButton, PageHead, QuantityInput, Select, Spinner, TextArea, TextInput, qtyOrNull, toast, type QtyValue } from '../components/ui.js';
import { uuid } from '../../../shared/src/ids.js';
import { convert, round } from '../../../shared/src/units.js';

export function HarvestFormPage({ cycleId }: { cycleId: string }) {
  const cyc = useApi<{ cycle: any; field: any }>(`/api/v1/cycles/${cycleId}`);
  const [date, setDate] = useState(localDateInput());
  const [qty, setQty] = useState<QtyValue>({ value: '', unit: 't' });
  const [moisture, setMoisture] = useState('');
  const [protein, setProtein] = useState('');
  const [grade, setGrade] = useState('');
  const [storage, setStorage] = useState('');
  const [source, setSource] = useState<'weighbridge' | 'combine_monitor' | 'estimate' | 'other'>('weighbridge');
  const [area, setArea] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (cyc.loading) return <Spinner />;
  if (!cyc.data) return <ErrorBox error={cyc.error} onRetry={cyc.reload} />;
  const { cycle, field } = cyc.data;
  const areaHa = area ? Number(area.replace(',', '.')) : Number(field.area_ha);
  const qv = qtyOrNull(qty);
  const yieldPreview = qv && Number.isFinite(qv.value) && areaHa > 0 ? round(convert(qv, 't').value / areaHa, 2) : null;
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!qv || !(qv.value > 0)) {
      setErr('Вкажіть кількість зібраного врожаю');
      return;
    }
    setBusy(true);
    setErr(null);
    const n = (s: string) => (s.trim() ? Number(s.replace(',', '.')) : null);
    const item = await enqueue('harvest.create', {
      id: uuid(), crop_cycle_id: cycle.id, harvested_on: date, quantity: qv, moisture_pct: n(moisture),
      quality: { protein_pct: n(protein), grade: grade || null }, storage: storage || null, measurement_source: source, area_ha: area ? areaHa : null, notes: notes || null
    }, `Урожай — ${field.name}`, { fieldId: field.id });
    await flush();
    const left = (await listOutbox()).find((i) => i.client_event_id === item.client_event_id);
    setBusy(false);
    if (left && left.status !== 'pending') {
      await discardItem(left.client_event_id);
      setErr(left.error ?? 'Сервер відхилив запис');
      return;
    }
    toast(left ? 'Збережено на пристрої — надішлеться при з’єднанні' : 'Урожай зафіксовано');
    navigate(`/fields/${field.id}?tab=harvest`);
  };
  return (
    <div class="narrow">
      <PageHead title="Збір урожаю" back={{ href: `/fields/${field.id}?tab=harvest`, label: field.name }}>
        <p class="muted">{cycle.crop_name} · посів {cycle.sowing_date}</p>
      </PageHead>
      <form onSubmit={submit} noValidate>
        {err && <Alert tone="danger">{err}</Alert>}
        <Card title="Дані збору" id="h">
          <TextInput label="Дата збору" type="date" value={date} onInput={setDate} required />
          <QuantityInput label="Зібрано (бункерна маса)" value={qty} onChange={setQty} units={['t', 'kg']} required />
          <TextInput label="Площа збору, га" value={area} onInput={setArea} inputMode="decimal" hint={`Якщо не вказано — уся площа поля (${field.area_ha} га)`} />
          {yieldPreview !== null && <p aria-live="polite">Урожайність: <strong>{yieldPreview} т/га</strong></p>}
          <Select label="Джерело вимірювання" value={source} onChange={setSource} options={[
            { value: 'weighbridge', label: 'Автомобільні ваги' }, { value: 'combine_monitor', label: 'Монітор урожайності комбайна' },
            { value: 'estimate', label: 'Оцінка (не зважено)' }, { value: 'other', label: 'Інше' }
          ]} hint="Оцінка позначається як менш достовірні дані" />
          <div class="inline-fields">
            <TextInput label="Вологість, %" value={moisture} onInput={setMoisture} inputMode="decimal" />
            <TextInput label="Білок, %" value={protein} onInput={setProtein} inputMode="decimal" />
            <TextInput label="Клас / якість" value={grade} onInput={setGrade} />
          </div>
          <TextInput label="Місце зберігання" value={storage} onInput={setStorage} />
          <TextArea label="Примітки" value={notes} onInput={setNotes} />
        </Card>
        <div class="row end">
          <LinkButton href={`/fields/${field.id}?tab=harvest`}>Скасувати</LinkButton>
          <Button type="submit" variant="primary" busy={busy}>Зберегти</Button>
        </div>
      </form>
    </div>
  );
}
