// Підтвердження входу кодом TOTP для високих ролей (ТЗ §15.2, Додаток Г).
import { useState } from 'preact/hooks';
import { errorMessage, post, useApi } from '../lib/api.js';
import { currentProfile, logout, setProfile, type Profile } from '../lib/session.js';
import { Logo } from '../components/icons.js';
import { Alert, Badge, Button, Card, TextInput, toast } from '../components/ui.js';
import { QrCode } from '../components/qr.js';

export function MfaVerifyPage() {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  document.title = 'Підтвердження входу · RODIVA';
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const p = await post<Profile>('/api/v1/auth/mfa/verify', { code: code.replace(/\s/g, '') });
      await setProfile(p);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <main class="auth-wrap" id="main">
      <div class="auth-card">
        <div class="auth-logo"><Logo size={40} /><span>RODIVA</span></div>
        <div class="card">
          <h1 id="page-title" tabIndex={-1} style="font-size:1.4em">Підтвердження входу</h1>
          <p>Введіть 6-значний код із застосунку-автентифікатора або один з кодів відновлення.</p>
          <form onSubmit={submit} noValidate>
            {error && <Alert tone="danger">{error}</Alert>}
            <TextInput label="Код" value={code} onInput={setCode} inputMode="numeric" autocomplete="one-time-code" required maxLength={20} />
            <Button type="submit" variant="primary" block busy={busy}>Підтвердити</Button>
          </form>
          <p style="margin-top:12px"><button type="button" class="btn ghost small" onClick={() => void logout()}>Вийти</button></p>
        </div>
      </div>
    </main>
  );
}

// ── Налаштування двофакторного входу ─────────────────────────────────────────
interface MfaStatus {
  enabled: boolean;
  enabled_at: string | null;
  pending: boolean;
  recovery_left: number;
  recommended: boolean;
  required: boolean;
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const text = `RODIVA — коди відновлення двофакторного входу\n${currentProfile()?.user.email ?? ''}\nКожен код можна використати один раз.\n\n${codes.join('\n')}\n`;
  const save = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    a.download = 'RODIVA-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  return (
    <div>
      <Alert tone="warn" title="Збережіть коди відновлення">
        Якщо загубите телефон, увійти можна буде лише одним із цих кодів. Ми показуємо їх тільки зараз.
      </Alert>
      <ol class="recovery-codes">{codes.map((c) => <li><code>{c}</code></li>)}</ol>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <Button icon="download" onClick={save}>Завантажити .txt</Button>
        <Button onClick={() => void navigator.clipboard?.writeText(codes.join('\n')).then(() => toast('Скопійовано'), () => toast('Не вдалося скопіювати', 'error'))}>Копіювати</Button>
        <Button variant="primary" onClick={onDone}>Я зберіг(-ла) коди</Button>
      </div>
    </div>
  );
}

/** Підключення: пароль → QR/ключ → код → коди відновлення. */
export function MfaSetupFlow({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<'password' | 'scan' | 'codes'>('password');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauth_uri: string; issuer: string; account: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  if (step === 'codes') return <RecoveryCodes codes={codes} onDone={onDone} />;
  if (step === 'scan' && setup) {
    return (
      <form noValidate onSubmit={(e) => { e.preventDefault(); void run(async () => {
        const r = await post<{ recovery_codes: string[] }>('/api/v1/me/mfa/enable', { code: code.replace(/\s/g, '') });
        setCodes(r.recovery_codes);
        setStep('codes');
      }); }}>
        {error && <Alert tone="danger">{error}</Alert>}
        <ol>
          <li>Відкрийте застосунок-автентифікатор (Google Authenticator, Microsoft Authenticator, Aegis, 1Password тощо) і додайте обліковий запис, відсканувавши QR-код.</li>
          <li>Якщо сканувати незручно — введіть ключ вручну: <code class="secret">{setup.secret}</code> (тип «за часом»).</li>
          <li>Введіть 6-значний код, який покаже застосунок.</li>
        </ol>
        <QrCode text={setup.otpauth_uri} size={200} label={`QR-код для застосунку-автентифікатора: ${setup.issuer}, ${setup.account}`} />
        <TextInput label="Код із застосунку" value={code} onInput={setCode} inputMode="numeric" autocomplete="one-time-code" required maxLength={7} />
        <Button type="submit" variant="primary" busy={busy}>Увімкнути</Button>
      </form>
    );
  }
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void run(async () => {
      setSetup(await post('/api/v1/me/mfa/setup', { password }));
      setPassword('');
      setStep('scan');
    }); }}>
      {error && <Alert tone="danger">{error}</Alert>}
      <p>Для підтвердження введіть поточний пароль.</p>
      <TextInput label="Пароль" type="password" autocomplete="current-password" value={password} onInput={setPassword} required />
      <Button type="submit" variant="primary" busy={busy}>Далі</Button>
    </form>
  );
}

export function MfaSettingsCard() {
  const { data, reload } = useApi<MfaStatus>('/api/v1/me/mfa');
  const [mode, setMode] = useState<'idle' | 'setup' | 'disable' | 'regen'>('idle');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  if (!data) return null;
  const finish = () => {
    setMode('idle');
    setPassword('');
    setCode('');
    setCodes(null);
    reload();
  };
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={<>Двофакторний вхід {data.enabled ? <Badge tone="ok">увімкнено</Badge> : data.recommended ? <Badge tone="warn">рекомендовано</Badge> : null}</>} id="mfa">
      <p>Після пароля RODIVA попросить 6-значний код із застосунку-автентифікатора на телефоні. Навіть якщо пароль стане відомий іншим, без телефона увійти не вийде.</p>
      {codes ? (
        <RecoveryCodes codes={codes} onDone={finish} />
      ) : mode === 'setup' ? (
        <MfaSetupFlow onDone={finish} />
      ) : mode === 'disable' ? (
        <form noValidate onSubmit={(e) => { e.preventDefault(); void act(async () => { await post('/api/v1/me/mfa/disable', { password, code }); toast('Двофакторний вхід вимкнено'); finish(); }); }}>
          <TextInput label="Пароль" type="password" autocomplete="current-password" value={password} onInput={setPassword} required />
          <TextInput label="Код із застосунку або код відновлення" value={code} onInput={setCode} autocomplete="one-time-code" required maxLength={20} />
          <div class="row" style="gap:8px"><Button type="submit" variant="danger" busy={busy}>Вимкнути</Button><Button onClick={finish}>Скасувати</Button></div>
        </form>
      ) : mode === 'regen' ? (
        <form noValidate onSubmit={(e) => { e.preventDefault(); void act(async () => { const r = await post<{ recovery_codes: string[] }>('/api/v1/me/mfa/recovery-codes', { code }); setCodes(r.recovery_codes); }); }}>
          <TextInput label="Свіжий код із застосунку" value={code} onInput={setCode} inputMode="numeric" autocomplete="one-time-code" required maxLength={7} hint="Старі коди відновлення перестануть діяти." />
          <div class="row" style="gap:8px"><Button type="submit" variant="primary" busy={busy}>Створити нові коди</Button><Button onClick={finish}>Скасувати</Button></div>
        </form>
      ) : data.enabled ? (
        <>
          <p class="small muted">Увімкнено {data.enabled_at ? new Date(data.enabled_at).toLocaleDateString('uk-UA') : ''}. Невикористаних кодів відновлення: {data.recovery_left}.</p>
          {data.recovery_left <= 3 && <Alert tone="warn">Кодів відновлення лишилося мало — створіть нові.</Alert>}
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <Button onClick={() => setMode('regen')}>Нові коди відновлення</Button>
            {!data.required && <Button variant="ghost" onClick={() => setMode('disable')}>Вимкнути</Button>}
          </div>
        </>
      ) : (
        <Button variant="primary" icon="key" onClick={() => setMode('setup')}>Увімкнути двофакторний вхід</Button>
      )}
    </Card>
  );
}

/** Адміністратор без двофакторного входу при MFA_REQUIRED=true: спершу налаштування. */
export function MfaSetupRequiredPage({ onDone }: { onDone: () => void }) {
  document.title = 'Двофакторний вхід · RODIVA';
  return (
    <main class="auth-wrap" id="main">
      <div class="auth-card">
        <div class="auth-logo"><Logo size={40} /><span>RODIVA</span></div>
        <div class="card">
          <h1 id="page-title" tabIndex={-1} style="font-size:1.4em">Увімкніть двофакторний вхід</h1>
          <p>Для ролі адміністратора на цьому сервері двофакторний вхід обов’язковий. Налаштування займе хвилину.</p>
          <MfaSetupFlow onDone={onDone} />
          <p style="margin-top:12px"><button type="button" class="btn ghost small" onClick={() => void logout()}>Вийти</button></p>
        </div>
      </div>
    </main>
  );
}
