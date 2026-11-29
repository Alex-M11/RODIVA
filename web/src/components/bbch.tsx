// Вибір фази BBCH з піктограмами (ТЗ §32.1 «Фази розвитку за шкалою BBCH з картинками»).
import { useState } from 'preact/hooks';
import { BBCH_CEREALS, PRINCIPAL_STAGES, bbchTitle } from '../../../shared/src/bbch.js';

const G = '#2f7a46';
const Y = '#c99a2e';
const S = '#7a5a2e';

function Pict({ stage }: { stage: number }) {
  const soil = <path d="M4 40h40" stroke={S} stroke-width="2.5" />;
  const parts: Record<number, preact.JSX.Element> = {
    0: <><ellipse cx="24" cy="42" rx="5" ry="3.2" fill={Y} /><path d="M24 39v-4" stroke={G} stroke-width="2" /></>,
    1: <><path d="M24 40V24" stroke={G} stroke-width="2.5" /><path d="M24 30c-6-1-9-5-9-9 6 0 9 4 9 9zM24 26c6-1 9-5 9-9-6 0-9 4-9 9z" fill={G} /></>,
    2: <><path d="M24 40V22M24 40l-7-14M24 40l7-14" stroke={G} stroke-width="2.5" /><path d="M17 26c-4-2-5-6-4-9M31 26c4-2 5-6 4-9M24 22c-2-4-1-8 1-10" stroke={G} stroke-width="2" fill="none" /></>,
    3: <><path d="M24 40V10" stroke={G} stroke-width="2.5" /><circle cx="24" cy="30" r="2" fill={G} /><circle cx="24" cy="20" r="2" fill={G} /><path d="M24 26c-7-1-10-4-11-8M24 16c7-1 10-4 11-8" stroke={G} stroke-width="2" fill="none" /></>,
    4: <><path d="M24 40V12" stroke={G} stroke-width="2.5" /><path d="M24 26c-6 0-9-4-10-8" stroke={G} stroke-width="2" fill="none" /><path d="M21 18c0-6 6-6 6 0v6h-6z" fill={G} opacity=".7" /></>,
    5: <><path d="M24 40V16" stroke={G} stroke-width="2.5" /><path d="M24 30c-6 0-9-4-10-8" stroke={G} stroke-width="2" fill="none" /><ellipse cx="24" cy="12" rx="3.5" ry="7" fill={G} /><path d="M24 5V1" stroke={G} stroke-width="1.5" /></>,
    6: <><path d="M24 40V16" stroke={G} stroke-width="2.5" /><ellipse cx="24" cy="12" rx="3.5" ry="7" fill={G} /><g fill="#f3e3b5" stroke={Y}><circle cx="19" cy="9" r="1.6" /><circle cx="29" cy="11" r="1.6" /><circle cx="19" cy="15" r="1.6" /><circle cx="29" cy="16" r="1.6" /></g></>,
    7: <><path d="M24 40V16" stroke={G} stroke-width="2.5" /><ellipse cx="24" cy="12" rx="4.5" ry="8" fill="#8fbf5a" /><path d="M24 5V0M21 6l-2-4M27 6l2-4" stroke="#8fbf5a" stroke-width="1.5" /></>,
    8: <><path d="M24 40V16" stroke={Y} stroke-width="2.5" /><ellipse cx="24" cy="12" rx="4.5" ry="8" fill={Y} /><path d="M24 5V0M21 6l-3-4M27 6l3-4" stroke={Y} stroke-width="1.5" /></>,
    9: <><path d="M24 40C24 30 27 22 32 16" stroke={S} stroke-width="2.5" fill="none" /><ellipse cx="34" cy="13" rx="4" ry="7" transform="rotate(35 34 13)" fill={S} /></>
  };
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      {parts[stage]}
      {stage !== 0 && soil}
      {stage === 0 && <path d="M4 46h40" stroke={S} stroke-width="2.5" />}
    </svg>
  );
}

export function BbchPicker({ value, onChange }: { value: number | null; onChange: (v: number | null) => void }) {
  const [principal, setPrincipal] = useState<number | null>(value !== null ? Math.floor(value / 10) : null);
  const secondary = principal === null ? [] : BBCH_CEREALS.filter((s) => s.principal === principal);
  return (
    <fieldset>
      <legend>Фаза розвитку (BBCH)</legend>
      <p class="hint muted small">Оберіть основну стадію, потім — точнішу фазу. Шкала для зернових колосових; для інших культур використовуйте основні стадії.</p>
      <div class="bbch-grid" role="group" aria-label="Основні стадії BBCH">
        {PRINCIPAL_STAGES.map((s) => (
          <button
            type="button"
            class="bbch-option"
            aria-pressed={principal === s.principal}
            onClick={() => {
              setPrincipal(s.principal);
              onChange(s.principal * 10);
            }}
          >
            <Pict stage={s.principal} />
            <span>{s.principal}. {s.short}</span>
          </button>
        ))}
      </div>
      {principal !== null && secondary.length > 0 && (
        <div class="field" style="margin-top:12px">
          <label for="bbch-code">Точна фаза</label>
          <select id="bbch-code" value={value ?? ''} onChange={(e) => onChange(Number((e.target as HTMLSelectElement).value))}>
            <option value={principal * 10}>{principal * 10 < 10 ? '0' : ''}{principal * 10} — {PRINCIPAL_STAGES[principal].title} (загалом)</option>
            {secondary.filter((s) => s.code !== principal * 10).map((s) => (
              <option value={s.code}>{String(s.code).padStart(2, '0')} — {s.title}</option>
            ))}
          </select>
        </div>
      )}
      <p class="small" aria-live="polite">{value !== null ? `Обрано: ${bbchTitle(value)}` : 'Фазу не обрано'}</p>
      {value !== null && <button type="button" class="btn ghost small" onClick={() => { setPrincipal(null); onChange(null); }}>Скинути фазу</button>}
    </fieldset>
  );
}

export { Pict as BbchPictogram };
