// Автономна версія: картка «Дані в цьому браузері» — де лежать дані, резервна копія у файл, відновлення,
// захист від автоматичного очищення та скидання (почати заново з першого налаштування).
import { useEffect, useRef, useState } from 'preact/hooks';
import { APP, localApi, nativeApi, PREVIEW, REMOTE_URL, type LocalStatus } from '../lib/standalone.js';
import { fmtDateTime } from '../lib/format.js';
import { Alert, Button, Card, Checkbox, Confirm, Sheet, TextInput, toast } from '../components/ui.js';
import { errorMessage } from '../lib/api.js';

function mb(n: number): string {
  return `${(n / 1024 / 1024).toLocaleString('uk-UA', { maximumFractionDigits: 1 })} МБ`;
}

export function LocalDataCard() {
  const api = localApi();
  const [st, setSt] = useState<LocalStatus | null>(api?.status() ?? null);
  const [usage, setUsage] = useState<{ usage: number; quota: number } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [restoreLocked, setRestoreLocked] = useState(false);
  const [restorePw, setRestorePw] = useState('');
  const [exporting, setExporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!api) return;
    void api.usage().then(setUsage);
    const t = setInterval(() => setSt(api.status()), 3000);
    return () => clearInterval(t);
  }, []);
  if (!api || !st) return null;

  const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await fn();
      if (done) toast(done);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
      setSt(api.status());
    }
  };

  return (
    <Card title={APP ? 'Дані на цьому пристрої' : 'Дані в цьому браузері'} id="local-data">
      {APP ? (
        <p>
          Це <strong>застосунок RODIVA</strong>: програма й база даних працюють на цьому пристрої, без сервера та інтернету
          (інтернет потрібен лише для мапи й погоди). Усі записи зберігаються <strong>тільки в цьому застосунку на цьому пристрої</strong>,
          а видалення застосунку видаляє й їх.
        </p>
      ) : (
        <p>
          Це <strong>автономна версія RODIVA</strong>: застосунок і база даних працюють прямо в браузері, без сервера та інтернету
          (інтернет потрібен лише для мапи й погоди). Усі записи зберігаються <strong>тільки в цьому браузері на цьому комп’ютері</strong>.
        </p>
      )}
      {!st.persistent && (
        <Alert tone="warn" title="Дані не зберігаються">
          Браузер не дозволив цій сторінці зберігати дані (наприклад, у приватному вікні). Після закриття вкладки зміни зникнуть — зробіть резервну копію.
        </Alert>
      )}
      {st.storage === 'local' && (
        <Alert tone="info">
          Цей браузер дає сторінкам, відкритим з диска, лише невелике сховище (близько 5 МБ) — вистачить для записів, але не для багатьох фото.
          Для повноцінної роботи відкрийте index.html у Chrome або Edge.
        </Alert>
      )}
      {st.notice && <Alert tone="warn">{st.notice}</Alert>}
      {st.lastError && <Alert tone="danger">{st.lastError}</Alert>}
      <ul class="list" style="margin:8px 0 12px">
        <li>Останнє збереження: {st.savedAt ? fmtDateTime(st.savedAt) : '—'}</li>
        {usage && usage.quota > 0 && <li>Зайнято{APP ? '' : ' в браузері'}: {mb(usage.usage)} з доступних {mb(usage.quota)}</li>}
        <li class="small muted">Версія збірки: {st.build}</li>
      </ul>
      <p class="small">
        {APP
          ? 'Щоб перенести дані на інший пристрій або не втратити їх під час видалення застосунку, регулярно зберігайте резервну копію у файл. '
          : 'Щоб перенести дані на інший комп’ютер або не втратити їх під час очищення браузера, регулярно зберігайте резервну копію у файл. '}
        Для спільної роботи групи (кілька людей, одні дані) використовуйте серверну версію — див. README.
      </p>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <Button icon="download" busy={busy === 'export'} onClick={() => setExporting(true)}>Зберегти резервну копію</Button>
        <Button icon="upload" busy={busy === 'import'} onClick={() => fileRef.current?.click()}>Відновити з файлу…</Button>
        {!APP && <Button busy={busy === 'persist'} onClick={() => run('persist', async () => {
          const ok = await api.requestPersistence();
          toast(ok ? 'Браузер не видалятиме дані RODIVA автоматично' : 'Браузер не надав постійне сховище — робіть резервні копії', ok ? 'info' : 'error');
        })}>Захистити від автоочищення</Button>}
        <Button variant="danger" onClick={() => setConfirmReset(true)}>Почати заново</Button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        hidden
        aria-label="Файл резервної копії RODIVA"
        onChange={(e) => {
          const f = (e.currentTarget as HTMLInputElement).files?.[0] ?? null;
          (e.currentTarget as HTMLInputElement).value = '';
          if (f) {
            setRestorePw('');
            void api.backupNeedsPassword(f).then(setRestoreLocked, () => setRestoreLocked(false));
            setRestoreFile(f);
          }
        }}
      />
      {restoreFile && (
        <Confirm
          title="Відновити дані з файлу?"
          text={<>
            <p>Поточні дані RODIVA {APP ? 'на цьому пристрої' : 'в цьому браузері'} буде замінено даними з файлу «{restoreFile.name}». Спершу RODIVA перевірить, що файл відкривається, — пошкоджений файл поточних даних не змінить. Після відновлення увійдіть знову.</p>
            {restoreLocked && <TextInput label="Пароль копії" type="password" autocomplete="off" value={restorePw} onInput={setRestorePw} hint="Копія зашифрована — введіть пароль, заданий під час збереження." />}
          </>}
          confirmLabel="Відновити"
          danger
          onConfirm={() => run('import', () => api.importBackup(restoreFile, restoreLocked ? restorePw : null))}
          onClose={() => setRestoreFile(null)}
        />
      )}
      {exporting && <ExportBackup onClose={() => setExporting(false)} onSave={(pw) => run('export', () => api.exportBackup(pw), pw ? 'Зашифровану копію збережено у файл' : 'Копію збережено у файл (без шифрування)')} />}
      {confirmReset && (
        <Confirm
          title="Почати заново?"
          text={`Усі дані RODIVA ${APP ? 'на цьому пристрої' : 'в цьому браузері'} буде видалено, і відкриється перше налаштування. Якщо дані потрібні — спершу збережіть резервну копію.`}
          confirmLabel="Видалити й почати заново"
          danger
          onConfirm={() => run('reset', () => api.reset())}
          onClose={() => setConfirmReset(false)}
        />
      )}
    </Card>
  );
}

/** Збереження копії: типово з паролем — у файлі всі записи, акаунти й ключі двофакторного входу. */
function ExportBackup({ onClose, onSave }: { onClose: () => void; onSave: (password: string | null) => Promise<void> }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    if (!open) {
      if (pw.length < 8) return setErr('Пароль — щонайменше 8 символів');
      if (pw !== pw2) return setErr('Паролі не збігаються');
    }
    await onSave(open ? null : pw);
    onClose();
  };
  return (
    <Sheet title="Зберегти резервну копію" onClose={onClose}>
      <p class="small">У файлі будуть <strong>усі дані RODIVA</strong> з цього {APP ? 'пристрою' : 'браузера'}: поля, записи, фото, акаунти (паролі — лише як хеші) і ключі двофакторного входу. Тому копію типово зашифровано паролем — без нього файл не прочитати.</p>
      {!open && (
        <>
          <TextInput label="Пароль для копії" type="password" autocomplete="new-password" value={pw} onInput={setPw} hint="Щонайменше 8 символів. Запишіть його окремо: без пароля копію не відновити." />
          <TextInput label="Повторіть пароль" type="password" autocomplete="new-password" value={pw2} onInput={setPw2} />
        </>
      )}
      <Checkbox label="Зберегти без шифрування (файл зможе прочитати будь-хто, у кого він опиниться)" checked={open} onChange={setOpen}
        hint="У відкритий файл не потрапляють ключі двофакторного входу — після відновлення його доведеться налаштувати заново." />
      {err && <Alert tone="danger">{err}</Alert>}
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" icon="download" onClick={() => void save()}>{open ? 'Зберегти відкритий файл' : 'Зберегти зашифровану копію'}</Button>
      </div>
    </Sheet>
  );
}

/** Застосунок: з чим він працює — з базою на пристрої чи зі спільним сервером коледжу. */
export function ServerChoiceNote() {
  const native = nativeApi();
  if (!native) return null;
  const url = native.serverUrl ?? REMOTE_URL;
  return url ? (
    <div class="alert ok" role="note" style="margin-top:12px">
      <div><p><strong>Сервер коледжу:</strong> <span class="mono" style="word-break:break-all">{url}</span> · <a href="/connect">змінити</a></p></div>
    </div>
  ) : (
    <p class="small" style="margin-top:12px">У коледжі працює сервер RODIVA? <a href="/connect">Підключитися до сервера коледжу</a> — тоді всі працюватимуть з одними даними.</p>
  );
}

/** Налаштування застосунку: сервер коледжу. */
export function ServerCard() {
  const native = nativeApi();
  if (!native) return null;
  const url = native.serverUrl ?? REMOTE_URL;
  return (
    <Card title="Сервер коледжу" id="server">
      {url
        ? <p>Застосунок працює зі спільним сервером <span class="mono" style="word-break:break-all">{url}</span>: акаунти й дані — ті самі на всіх пристроях.</p>
        : <p>Зараз дані лише на цьому пристрої. Щоб усі працювали з одними даними, підключіться до сервера RODIVA коледжу.</p>}
      <a class="btn" href="/connect">{url ? 'Змінити підключення' : 'Підключитися до сервера коледжу'}</a>
    </Card>
  );
}

/** Коротка примітка для сторінки входу. */
export function LocalLoginNote() {
  const api = localApi();
  const st = api?.status();
  if (!st) return <ServerChoiceNote />;
  return (
    <div class="alert info" role="note" style="margin-top:12px">
      <div>
        {APP
          ? <p><strong>Застосунок RODIVA.</strong> Працює на цьому пристрої — без сервера, у полі й без інтернету. Дані зберігаються тільки тут; резервна копія — у «Налаштуваннях».</p>
          : <p><strong>Автономна версія.</strong> RODIVA працює прямо в цьому браузері — без сервера й без встановлення. Дані зберігаються тільки тут; резервна копія — у «Налаштуваннях».</p>}
        {PREVIEW && <p><strong>Онлайн-перегляд.</strong> Тут вимкнено мапу, погоду, супутникові знімки, мікрофон, друк і збереження файлів. Усе це працює у файлі index.html з архіву RODIVA.</p>}
        {st.notice && <p><strong>{st.notice}</strong></p>}
        {st.lastError && <p><strong>{st.lastError}</strong></p>}
        {!st.persistent && <p>Увага: цей браузер не зберігає дані сторінки (можливо, приватне вікно) — після закриття вкладки зміни зникнуть.</p>}
        {nativeApi() && <p><a href="/connect">Підключитися до сервера коледжу</a> — щоб усі працювали з одними даними.</p>}
      </div>
    </div>
  );
}
