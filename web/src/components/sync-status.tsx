// Статус синхронізації завжди видно (ТЗ §20 Offline visibility): Offline / Pending sync / Synced.
import { useStore } from '../lib/store.js';
import { syncStore } from '../lib/sync.js';
import { navigate } from '../lib/router.js';
import { Icon } from './icons.js';

export function SyncStatus() {
  const s = useStore(syncStore);
  let cls = 'synced';
  let text = 'Синхронізовано';
  let icon: 'cloud' | 'cloudOff' | 'sync' | 'alert' = 'cloud';
  if (s.conflict) {
    cls = 'conflict';
    text = `Конфлікт: ${s.conflict}`;
    icon = 'alert';
  } else if (s.failed) {
    cls = 'failed';
    text = `Помилка: ${s.failed}`;
    icon = 'alert';
  } else if (!s.online) {
    cls = 'offline';
    text = s.pending ? `Офлайн · у черзі ${s.pending}` : 'Офлайн';
    icon = 'cloudOff';
  } else if (s.pending || s.syncing) {
    cls = 'pending';
    text = s.syncing ? 'Надсилання…' : `У черзі: ${s.pending}`;
    icon = 'sync';
  }
  return (
    <button type="button" class={`sync-pill ${cls}`} onClick={() => navigate('/sync')} aria-label={`Стан синхронізації: ${text}. Відкрити деталі`}>
      <Icon name={icon} size={16} />
      <span aria-live="polite">{text}</span>
    </button>
  );
}
