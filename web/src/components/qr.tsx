// QR-коди в інтерфейсі: швидке відкриття поля, техніки, складу чи завдання з телефона (ТЗ §5.20),
// друк наліпки; підключення застосунку-автентифікатора (ТЗ §15.2).
import { useMemo } from 'preact/hooks';
import { makeQr, qrSvg, qrSvgPath, type Ecc } from '../../../shared/src/qr.js';
import { STANDALONE } from '../lib/standalone.js';
import { Button, Sheet } from './ui.js';
import { setupStatus } from '../pages/setup.js';

export function QrCode({ text, size = 200, label, ecc = 'M' }: { text: string; size?: number; label: string; ecc?: Ecc }) {
  const qr = useMemo(() => makeQr(text, ecc), [text, ecc]);
  const margin = 4;
  const dim = qr.size + margin * 2;
  return (
    <svg class="qr" viewBox={`0 0 ${dim} ${dim}`} width={size} height={size} role="img" aria-label={label} shape-rendering="crispEdges">
      <rect width={dim} height={dim} fill="#fff" />
      <path d={qrSvgPath(qr, margin)} fill="#000" />
    </svg>
  );
}

// Режим LAN: на самому комп’ютері RODIVA відкрито як localhost, а телефонам потрібна адреса в мережі
let lanOrigin: string | null = null;
if (!STANDALONE && typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) {
  void setupStatus().then((s) => {
    try {
      if (s.lan_url) lanOrigin = new URL(s.lan_url).origin;
    } catch {
      /* немає адреси — QR веде на цю сторінку */
    }
  });
}

/** Повна адреса сторінки застосунку для QR (у автономній версії — цей файл з адресою в хеші). */
export function appLink(path: string): string {
  if (typeof location === 'undefined') return path;
  if (STANDALONE) return `${location.href.split('#')[0]}#${path}`;
  return `${lanOrigin ?? location.origin}${path}`;
}

/** Друк наліпки в цій самій сторінці (без нових вікон і вбудованих скриптів — сумісно з CSP). */
function printLabel(title: string, subtitle: string, link: string): void {
  document.getElementById('print-label')?.remove();
  const box = document.createElement('div');
  box.id = 'print-label';
  const holder = document.createElement('div');
  holder.innerHTML = qrSvg(link, { px: 300, title }); // SVG згенеровано локально з екранованим заголовком
  box.appendChild(holder);
  for (const [tag, text, cls] of [['h1', title, ''], ['p', subtitle, ''], ['p', link, 'u'], ['p', 'RODIVA', '']] as const) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (cls) el.className = cls;
    box.appendChild(el);
  }
  document.body.appendChild(box);
  document.documentElement.classList.add('printing-label');
  const done = () => {
    document.documentElement.classList.remove('printing-label');
    box.remove();
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  window.print();
  setTimeout(() => { if (!matchMedia('print').matches) done(); }, 60_000);
}

export function QrSheet({ title, subtitle, path, onClose }: { title: string; subtitle: string; path: string; onClose: () => void }) {
  const link = appLink(path);
  const download = () => {
    const blob = new Blob([qrSvg(link, { px: 600, title })], { type: 'image/svg+xml' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `RODIVA-QR-${title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  };
  return (
    <Sheet title={`QR-код: ${title}`} onClose={onClose}>
      <div class="qr-box">
        <QrCode text={link} size={240} label={`QR-код для відкриття: ${title}`} />
        <p><strong>{title}</strong><br /><span class="muted">{subtitle}</span></p>
        <p class="small muted">Наведіть камеру телефона — відкриється ця сторінка RODIVA (потрібен вхід і доступ до об’єкта).{STANDALONE && ' В автономній версії посилання веде на файл на цьому комп’ютері, тож з іншого пристрою не відкриється.'}</p>
        <div class="row" style="gap:8px;justify-content:center;flex-wrap:wrap">
          <Button icon="print" onClick={() => printLabel(title, subtitle, link)}>Друкувати наліпку</Button>
          <Button icon="download" onClick={download}>Завантажити SVG</Button>
        </div>
      </div>
    </Sheet>
  );
}
