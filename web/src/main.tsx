// Точка входу клієнта RODIVA (PWA).
import { render } from 'preact';
import { App } from './app.js';
import { applyPrefs, prefsStore } from './lib/prefs.js';
import { loadSession } from './lib/session.js';
import { startSync } from './lib/sync.js';
import { STANDALONE } from './lib/standalone.js';
import { toast } from './components/ui.js';

applyPrefs(prefsStore.get());

// автономна версія — один файл без service worker (сервер працює у вкладці), навіть якщо її відкрито за адресою https://
if (!STANDALONE && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => console.warn('Service worker не зареєстровано:', e));
}

// повідомлення автономної версії (помилки завантаження файлів тощо) — замість alert(), який може бути заборонений
window.addEventListener('rodiva:notice', (e) => {
  const d = (e as CustomEvent<{ text?: string; tone?: 'info' | 'error' }>).detail;
  if (d?.text) toast(d.text, d.tone ?? 'info', 8000);
});
if (!document.documentElement.lang) document.documentElement.lang = 'uk';

const root = document.getElementById('app')!;
// заставка «Завантаження…» з index.html — інакше Preact може дописати застосунок під неї
root.textContent = '';
render(<App />, root);
document.documentElement.setAttribute('data-app', 'ready');
void loadSession().then(() => startSync());
