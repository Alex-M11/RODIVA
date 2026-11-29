// Вибір господарства для сторінок рівня господарства (склад, техніка). Вибір зберігається в адресі (?farm=).
import { currentProfile } from '../lib/session.js';
import { setQuery, useLocation } from '../lib/router.js';
import { Select } from './ui.js';

export function useFarm(): { farmId: string; farm: { id: string; name: string; type: string; timezone: string } | null; farms: Array<{ id: string; name: string; type: string; timezone: string }>; setFarm: (id: string) => void } {
  const loc = useLocation();
  const farms = currentProfile()?.farms ?? [];
  const fromQuery = loc.query.get('farm');
  const farm = farms.find((f) => f.id === fromQuery) ?? farms.find((f) => f.type !== 'virtual') ?? farms[0] ?? null;
  return { farmId: farm?.id ?? '', farm, farms, setFarm: (id) => setQuery('farm', id) };
}

export function FarmPicker({ farmId, farms, onChange }: { farmId: string; farms: Array<{ id: string; name: string }>; onChange: (id: string) => void }) {
  if (farms.length < 2) return null;
  return (
    <div style="min-width:240px">
      <Select label="Господарство" value={farmId} onChange={onChange} options={farms.map((f) => ({ value: f.id, label: f.name }))} />
    </div>
  );
}
