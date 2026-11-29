// Фото до запису: кнопка камери з попереднім переглядом (ТЗ §20), стиснення й очищення метаданих на пристрої,
// збереження в черзі до відправки (працює офлайн).
import { useEffect, useState } from 'preact/hooks';
import { compressImage } from '../lib/media.js';
import { discardPhotoBlob, getPhotoBlob, savePhotoBlob } from '../lib/sync.js';
import { Icon } from './icons.js';

export function PhotoInput({ fieldId, value, onChange, max = 6, label = 'Фото' }: { fieldId: string | null; value: string[]; onChange: (ids: string[]) => void; max?: number; label?: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setErr(null);
    setBusy(true);
    const ids = [...value];
    try {
      for (const f of Array.from(files).slice(0, max - ids.length)) {
        const blob = await compressImage(f);
        ids.push(await savePhotoBlob(blob, fieldId));
      }
      onChange(ids);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset>
      <legend>{label}</legend>
      <p class="hint muted small">Фото стискаються на пристрої; геодані й інформація про камеру (EXIF) не передаються.</p>
      <div class="photo-strip">
        {value.map((id) => (
          <LocalThumb id={id} onRemove={async () => { await discardPhotoBlob(id); onChange(value.filter((x) => x !== id)); }} />
        ))}
      </div>
      {value.length < max && (
        <label class="btn" style="margin-top:8px">
          <Icon name="camera" />
          {busy ? 'Обробка…' : 'Зробити або обрати фото'}
          <input type="file" accept="image/jpeg,image/png,image/webp,image/*" capture="environment" multiple class="sr-only" onChange={(e) => onFiles((e.target as HTMLInputElement).files)} />
        </label>
      )}
      {err && <p class="error-text" role="alert">{err}</p>}
    </fieldset>
  );
}

function LocalThumb({ id, onRemove }: { id: string; onRemove: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    getPhotoBlob(id).then((b) => {
      if (b) {
        u = URL.createObjectURL(b);
        setUrl(u);
      }
    });
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [id]);
  return (
    <div class="photo-thumb">
      {url ? <img src={url} alt="Попередній перегляд фото" /> : <span class="sr-only">Фото</span>}
      <button type="button" class="btn small" onClick={onRemove} aria-label="Прибрати фото">✕</button>
    </div>
  );
}

export function ServerPhotos({ ids, alt = 'Фото до запису' }: { ids: string[]; alt?: string }) {
  if (!ids?.length) return null;
  return (
    <div class="photo-strip">
      {ids.map((id, i) => (
        <a class="photo-thumb" href={`/api/v1/photos/${id}`} target="_blank" rel="noopener external">
          <img src={`/api/v1/photos/${id}`} alt={`${alt} ${i + 1}`} loading="lazy" />
        </a>
      ))}
    </div>
  );
}
