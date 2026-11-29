// Повна історія змін об’єкта (ТЗ §5.20): хто, коли, що змінив — для поля, техніки, партії, продукту.
import { useState } from 'preact/hooks';
import { useApi } from '../lib/api.js';
import { fmtDateTime, fmtRelative } from '../lib/format.js';
import { Card, ErrorBox, Spinner } from './ui.js';

interface Entry {
  id: number;
  at: string;
  action: string;
  action_text: string;
  object_type: string;
  object_text: string;
  actor: string;
  actor_role: string | null;
  changes: Array<{ key: string; before: unknown; after: unknown }>;
}

const KEY_TEXT: Record<string, string> = {
  name: 'Назва', area_ha: 'Площа, га', status: 'Статус', planned_date: 'Планова дата', performed_from: 'Виконано',
  crop_id: 'Культура', variety_id: 'Сорт', model: 'Модель', asset_code: 'Інв. номер', hours: 'Мотогодини',
  quantity_value: 'Кількість', delta_value: 'Зміна', unit: 'Одиниця', reason: 'Причина', note: 'Примітка',
  soil_type: 'Ґрунт', privacy_level: 'Приватність', title: 'Назва', due_date: 'Строк',
  kind: 'Вид', description: 'Опис', review_note: 'Висновок', verification_status: 'Перевірка', params: 'Параметри',
  boundary_changed: 'Межі змінено', min_stock: 'Мінімальний запас', expires_at: 'Придатний до', category: 'Категорія'
};

function show(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'так' : 'ні';
  if (typeof v === 'number') return v.toLocaleString('uk-UA');
  if (typeof v === 'string') return /^\d{4}-\d{2}-\d{2}T/.test(v) ? fmtDateTime(v) : v;
  return JSON.stringify(v);
}

export function HistoryPanel({ type, id, title = 'Історія змін' }: { type: string; id: string; title?: string }) {
  const [limit, setLimit] = useState(100);
  const { data, loading, error, reload } = useApi<{ title: string; items: Entry[] }>(`/api/v1/history/${type}/${id}?limit=${limit}`);
  return (
    <Card title={title} id="history">
      <p class="small muted">Записи журналу аудиту: їх не можна змінити чи видалити. Виправлення фактів — окремими записами.</p>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Spinner /> : !data?.items.length ? <p class="muted">Подій немає.</p> : (
        <>
          <ol class="timeline history">
            {data.items.map((e) => (
              <li class="done">
                <strong>{e.action_text}</strong> <span class="small muted">({e.object_text})</span>
                <div class="small muted">{fmtDateTime(e.at)} · {e.actor}{e.actor_role ? `, ${e.actor_role.toLowerCase()}` : ''} · {fmtRelative(e.at)}</div>
                {e.changes.length > 0 && (
                  <details class="small">
                    <summary>Що змінилося ({e.changes.length})</summary>
                    <table class="changes">
                      <thead><tr><th scope="col">Поле</th><th scope="col">Було</th><th scope="col">Стало</th></tr></thead>
                      <tbody>{e.changes.map((c) => <tr><th scope="row">{KEY_TEXT[c.key] ?? c.key}</th><td>{show(c.before)}</td><td>{show(c.after)}</td></tr>)}</tbody>
                    </table>
                  </details>
                )}
              </li>
            ))}
          </ol>
          {data.items.length >= limit && <button type="button" class="btn small" onClick={() => setLimit(limit + 200)}>Показати давніші</button>}
        </>
      )}
    </Card>
  );
}
