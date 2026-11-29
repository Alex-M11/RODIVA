// Озвучування тексту голосом пристрою (Web Speech API): текст не залишає пристрій — на відміну від хмарного
// синтезу мовлення. Український голос є в Android, iOS, Windows (Edge) і macOS; якщо його немає, браузер читає
// голосом за замовчуванням, а кнопка підказує, як додати український.
import { plainForSpeech } from '../../../shared/src/consultant.js';

type Listener = (playingId: string | null) => void;
let playing: string | null = null;
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l(playing));

export function speechAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

export function ukrainianVoice(): SpeechSynthesisVoice | null {
  if (!speechAvailable()) return null;
  const voices = window.speechSynthesis.getVoices();
  return voices.find((v) => /^uk(-|_|$)/i.test(v.lang)) ?? null;
}

export function onSpeech(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function stopSpeech(): void {
  if (!speechAvailable()) return;
  window.speechSynthesis.cancel();
  playing = null;
  emit();
}

/** Прочитати текст уголос; id — щоб кнопка знала, що грає саме її текст. */
export function speak(id: string, text: string): void {
  if (!speechAvailable()) return;
  const synth = window.speechSynthesis;
  synth.cancel();
  // довгі тексти деякі браузери обривають — читаємо реченнями до ~200 символів
  const plain = plainForSpeech(text);
  const parts = plain.match(/[^.!?…]+[.!?…]*\s*/g)?.reduce<string[]>((acc, s) => {
    const last = acc[acc.length - 1];
    if (last && last.length + s.length < 200) acc[acc.length - 1] = last + s;
    else acc.push(s);
    return acc;
  }, []) ?? [plain];
  const voice = ukrainianVoice();
  playing = id;
  emit();
  parts.forEach((p, i) => {
    const u = new SpeechSynthesisUtterance(p.trim());
    u.lang = 'uk-UA';
    if (voice) u.voice = voice;
    u.rate = 1;
    if (i === parts.length - 1) {
      u.onend = () => {
        if (playing === id) {
          playing = null;
          emit();
        }
      };
    }
    u.onerror = () => {
      if (playing === id) {
        playing = null;
        emit();
      }
    };
    synth.speak(u);
  });
}
