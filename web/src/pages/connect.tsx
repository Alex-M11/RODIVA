// Застосунок RODIVA (Windows, macOS, Linux, Android, iOS): з чим працювати — з базою на цьому пристрої
// чи зі спільним сервером RODIVA коледжу (усі бачать ті самі акаунти, запити й дані).
import { useState } from 'preact/hooks';
import { nativeApi, REMOTE_URL } from '../lib/standalone.js';
import { Alert, Button, TextInput } from '../components/ui.js';
import { errorMessage } from '../lib/api.js';
import { AuthLayout } from './auth.js';

export function ConnectPage() {
  const api = nativeApi();
  const current = api?.serverUrl ?? REMOTE_URL;
  const [url, setUrl] = useState(current ?? '');
  const [busy, setBusy] = useState<'connect' | 'local' | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!api) {
    return (
      <AuthLayout title="Сервер коледжу">
        <p>Підключення до сервера налаштовується в застосунку RODIVA для комп’ютера чи телефона. У браузері просто відкрийте адресу сервера коледжу.</p>
        <p><a href="/login">← До входу</a></p>
      </AuthLayout>
    );
  }
  const connect = async (e: Event) => {
    e.preventDefault();
    setBusy('connect');
    setError(null);
    try {
      await api.connect(url.trim());
    } catch (err) {
      setError(errorMessage(err));
      setBusy(null);
    }
  };
  return (
    <AuthLayout title="Сервер коледжу">
      {current ? (
        <Alert tone="ok" title="Підключено до сервера коледжу">
          <p class="mono" style="word-break:break-all">{current}</p>
          <p>Акаунти, запити на доступ, поля й записи — спільні для всіх, хто працює з цим сервером.</p>
        </Alert>
      ) : (
        <Alert tone="info" title="Зараз дані лише на цьому пристрої">
          <p>Щоб викладачі й студенти з різних комп’ютерів і телефонів працювали з одними даними, підключіться до сервера RODIVA коледжу.</p>
        </Alert>
      )}
      <form onSubmit={connect} noValidate>
        <TextInput label="Адреса сервера" type="url" inputMode="text" autocomplete="url" value={url} onInput={setUrl} required placeholder="https://192.168.1.20:8443"
          hint="Її показує вікно RODIVA на комп’ютері коледжу (файл RODIVA-…-LAN) або «Адміністрування → Налаштування коледжу». Для телефона спершу встановіть сертифікат RODIVA зі сторінки http://адреса-комп’ютера:8080." />
        {error && <Alert tone="danger">{error}</Alert>}
        <Button type="submit" variant="primary" block busy={busy === 'connect'} disabled={!url.trim()}>{current ? 'Підключитися до іншого сервера' : 'Підключитися'}</Button>
      </form>
      {current && (
        <p style="margin-top:12px">
          <Button block busy={busy === 'local'} onClick={async () => {
            setBusy('local');
            try {
              await api.disconnect();
            } catch (err) {
              setError(errorMessage(err));
              setBusy(null);
            }
          }}>Працювати без сервера (дані на цьому пристрої)</Button>
        </p>
      )}
      <p class="small muted" style="margin-top:12px">Дані, які вже є на цьому пристрої, не видаляються: до них можна повернутися кнопкою «Працювати без сервера».</p>
      <p><a href="/login">← До входу</a></p>
    </AuthLayout>
  );
}
