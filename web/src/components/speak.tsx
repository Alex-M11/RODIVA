// Кнопка «Прослухати» — озвучування голосом пристрою (див. lib/speech.ts).
import { useEffect, useState } from 'preact/hooks';
import { onSpeech, speak, speechAvailable, stopSpeech, ukrainianVoice } from '../lib/speech.js';
import { Button } from './ui.js';

let seq = 0;

export function SpeakButton({ text, label = 'Прослухати' }: { text: string; label?: string }) {
  const [id] = useState(() => `speak-${++seq}`);
  const [playing, setPlaying] = useState<string | null>(null);
  const [noUk, setNoUk] = useState(false);
  useEffect(() => onSpeech(setPlaying), []);
  useEffect(() => () => {
    if (playing === id) stopSpeech();
  }, [playing]);
  if (!speechAvailable()) return null;
  const mine = playing === id;
  return (
    <span class="speak">
      <Button
        small
        variant="ghost"
        icon={mine ? 'x' : 'volume'}
        aria-pressed={mine}
        onClick={() => {
          if (mine) return stopSpeech();
          setNoUk(!ukrainianVoice());
          speak(id, text);
        }}
      >
        {mine ? 'Зупинити' : label}
      </Button>
      {noUk && mine && <span class="small muted"> Українського голосу на пристрої не знайдено — додайте його в налаштуваннях мовлення системи.</span>}
    </span>
  );
}
