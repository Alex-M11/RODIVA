// Голосові нотатки: запис у полі однією кнопкою (MediaRecorder), прослуховування перед збереженням,
// офлайн-черга як для фото. Мікрофон — лише за натисканням користувача (ТЗ §31.4).
import { useEffect, useRef, useState } from 'preact/hooks';
import { discardPhotoBlob, getPhotoBlob, saveVoiceBlob } from '../lib/sync.js';
import { Button } from './ui.js';
import { Icon } from './icons.js';

export const MAX_VOICE_SECONDS = 120;
export const MAX_VOICE_NOTES = 3;

function pickMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']) {
    if (MediaRecorder.isTypeSupported?.(t)) return t;
  }
  return undefined;
}

export function voiceSupported(): boolean {
  return typeof window !== 'undefined' && typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function LocalClip({ id, onRemove }: { id: string; onRemove: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    void getPhotoBlob(id).then((b) => {
      if (b) {
        u = URL.createObjectURL(b);
        setUrl(u);
      }
    });
    return () => { if (u) URL.revokeObjectURL(u); };
  }, [id]);
  return (
    <li class="voice-clip">
      {url ? <audio controls src={url} preload="metadata" aria-label="Голосова нотатка" /> : <span class="muted">Запис…</span>}
      <Button small variant="ghost" icon="trash" onClick={onRemove} aria-label="Видалити голосову нотатку">Видалити</Button>
    </li>
  );
}

/** Запис голосових нотаток; повертає ідентифікатори записів у черзі пристрою. */
export function VoiceRecorder({ ids, onChange, fieldId }: { ids: string[]; onChange: (ids: string[]) => void; fieldId: string | null }) {
  const [rec, setRec] = useState<MediaRecorder | null>(null);
  const [secs, setSecs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const chunks = useRef<Blob[]>([]);
  const started = useRef(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearInterval(timer.current);
    rec?.stream.getTracks().forEach((t) => t.stop());
  }, [rec]);
  if (!voiceSupported()) return null;

  const stop = () => {
    if (rec && rec.state !== 'inactive') rec.stop();
  };
  const start = async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const mime = pickMime();
      const r = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
      chunks.current = [];
      r.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
      r.onstop = async () => {
        if (timer.current) clearInterval(timer.current);
        stream.getTracks().forEach((t) => t.stop());
        const duration = (Date.now() - started.current) / 1000;
        const type = (r.mimeType || mime || 'audio/webm').split(';')[0];
        const blob = new Blob(chunks.current, { type });
        setRec(null);
        setSecs(0);
        if (blob.size < 200 || duration < 0.5) return;
        if (blob.size > 3 * 1024 * 1024) {
          setError('Запис завеликий — зробіть коротшу нотатку');
          return;
        }
        const id = await saveVoiceBlob(blob, fieldId, Math.max(0.5, duration));
        onChange([...ids, id]);
      };
      started.current = Date.now();
      r.start(1000);
      setRec(r);
      timer.current = setInterval(() => {
        const s = (Date.now() - started.current) / 1000;
        setSecs(s);
        if (s >= MAX_VOICE_SECONDS) r.stop();
      }, 250);
    } catch (e) {
      const name = (e as Error).name;
      setError(name === 'NotAllowedError' ? 'Доступ до мікрофона заборонено — дозвольте його в налаштуваннях браузера' : name === 'NotFoundError' ? 'Мікрофон не знайдено' : 'Не вдалося почати запис');
    }
  };
  return (
    <div class="voice-recorder">
      <p class="small muted" style="margin:0 0 6px">Голосова нотатка — коли незручно друкувати (до {MAX_VOICE_SECONDS / 60} хв, до {MAX_VOICE_NOTES} записів).</p>
      {ids.length > 0 && (
        <ul class="voice-list">
          {ids.map((id) => <LocalClip key={id} id={id} onRemove={() => { void discardPhotoBlob(id); onChange(ids.filter((x) => x !== id)); }} />)}
        </ul>
      )}
      {rec ? (
        <div class="row" style="gap:8px;align-items:center">
          <span class="rec-dot" aria-hidden="true" />
          <span role="timer" aria-live="off">{mmss(secs)} / {mmss(MAX_VOICE_SECONDS)}</span>
          <Button variant="primary" onClick={stop}><Icon name="check" /> Зупинити й зберегти</Button>
        </div>
      ) : (
        ids.length < MAX_VOICE_NOTES && <Button icon="mic" onClick={() => void start()}>Записати голосову нотатку</Button>
      )}
      {error && <p class="small" role="alert" style="color:var(--danger)">{error}</p>}
    </div>
  );
}

/** Прослуховування збережених на сервері нотаток. */
export function ServerVoiceNotes({ ids }: { ids: string[] | null | undefined }) {
  if (!ids?.length) return null;
  return (
    <div class="voice-recorder">
      <p class="small muted" style="margin:0 0 6px"><Icon name="mic" /> Голосові нотатки ({ids.length})</p>
      <ul class="voice-list">
        {ids.map((id, i) => <li class="voice-clip"><audio controls preload="none" src={`/api/v1/voice-notes/${id}`} aria-label={`Голосова нотатка ${i + 1}`} /></li>)}
      </ul>
    </div>
  );
}
