// Вхід, запит на доступ зі згодою (роль призначає адміністратор), відновлення пароля (ТЗ §13–15, §22.2 «Акаунт»).
import { useRef, useState } from 'preact/hooks';
import { post, errorMessage, fieldErrors } from '../lib/api.js';
import { setProfile, type Profile } from '../lib/session.js';
import { navigate, useLocation } from '../lib/router.js';
import { Logo } from '../components/icons.js';
import { Alert, Button, Checkbox, revealFirstError, Select, TextInput, toast } from '../components/ui.js';
import { passwordProblem, symbolsWord } from '../../../shared/src/validation.js';
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD } from '../../../shared/src/domain.js';
import { STANDALONE } from '../lib/standalone.js';
import { LocalLoginNote, ServerChoiceNote } from './local-data.js';
import { usePasswordMin, useSetupStatus } from './setup.js';

export function AuthLayout({ title, children, wide }: { title: string; children: preact.ComponentChildren; wide?: boolean }) {
  document.title = `${title} · RODIVA`;
  const status = useSetupStatus();
  return (
    <main class="auth-wrap" id="main">
      <div class={`auth-card${wide ? ' wide' : ''}`}>
        <div class="auth-logo">
          <Logo size={40} />
          <span>RODIVA</span>
        </div>
        {status?.org_name && <p class="auth-org">{status.org_name}</p>}
        <div class="card">
          <h1 id="page-title" tabIndex={-1} style="font-size:1.4em">{title}</h1>
          {children}
        </div>
        <p class="small muted" style="text-align:center">
          <a href="/privacy">Політика конфіденційності</a> · <a href="/accessibility">Доступність</a>
        </p>
      </div>
    </main>
  );
}

export function LoginPage() {
  const loc = useLocation();
  const status = useSetupStatus();
  // нова установка без жодного користувача — спершу перше налаштування
  if (status?.needed) queueMicrotask(() => navigate('/setup', { replace: true }));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const p = await post<Profile>('/api/v1/auth/login', { email, password });
      await setProfile(p);
      const next = loc.query.get('next');
      navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthLayout title="Вхід">
      <form onSubmit={submit} noValidate>
        {error && <Alert tone="danger">{error}</Alert>}
        <TextInput label="Email" type="email" autocomplete="username" inputMode="email" value={email} onInput={setEmail} required />
        <TextInput label="Пароль" type="password" autocomplete="current-password" value={password} onInput={setPassword} required />
        <Button type="submit" variant="primary" block busy={busy}>Увійти</Button>
      </form>
      <hr />
      <p>Немає акаунта? <a href="/register">Надіслати запит на доступ</a></p>
      <p><a href="/reset">Забули пароль?</a></p>
      {status?.demo_hint && (
        <div class="alert info demo-hint" role="note">
          <div>
            <p><strong>Демо-доступ</strong> (синтетичні дані). Пароль: <code>Pole-2026-demo</code></p>
            <p>student@rodiva.local · student2@rodiva.local · teacher@rodiva.local · agronomist@rodiva.local · manager@rodiva.local</p>
            <p>Головний адміністратор: {DEFAULT_ADMIN_EMAIL} · пароль <code>{DEFAULT_ADMIN_PASSWORD}</code></p>
          </div>
        </div>
      )}
      {STANDALONE ? <LocalLoginNote /> : <ServerChoiceNote />}
    </AuthLayout>
  );
}

/**
 * Запит на доступ: людина вказує ім’я, email і власний пароль, а роль (студент, викладач, адміністратор…)
 * призначає адміністратор. Після підтвердження вона входить зі своїм email і паролем.
 */
export function RegisterPage() {
  const status = useSetupStatus();
  const pwMin = usePasswordMin();
  if (status?.needed) queueMicrotask(() => navigate('/setup', { replace: true }));
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [note, setNote] = useState('');
  // пастка для ботів (людям поле не видно): заповнений — сервер мовчки відкидає запит
  const [website, setWebsite] = useState('');
  const [year, setYear] = useState<string>('');
  const [code, setCode] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const formRef = useRef<HTMLFormElement>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    const local: Record<string, string> = {};
    if (name.trim().length < 2) local.display_name = 'Вкажіть ім’я (щонайменше 2 символи)';
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) local.email = 'Вкажіть email';
    const pw = passwordProblem(password, email.trim(), pwMin);
    if (pw) local.password = pw;
    if (!consent) local.consent = 'Потрібна згода на обробку даних';
    setErrs(local);
    if (Object.keys(local).length) {
      setError(`Запит не надіслано: ${Object.values(local)[0]}`);
      revealFirstError(formRef.current);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ message: string }>('/api/v1/auth/register', {
        display_name: name, email, password, consent: true,
        note: note.trim() || undefined,
        study_year: year ? Number(year) : undefined,
        join_code: code.trim() ? code.trim().toUpperCase() : undefined,
        ...(website ? { website } : {})
      });
      setSent(r.message);
    } catch (err) {
      setError(`Запит не надіслано: ${errorMessage(err)}`);
      setErrs(fieldErrors(err));
      revealFirstError(formRef.current);
    } finally {
      setBusy(false);
    }
  };
  if (sent) {
    return (
      <AuthLayout title="Запит надіслано">
        <Alert tone="ok" title="Дякуємо!">
          <p>{sent}</p>
          <p>Email для входу: <strong>{email.trim().toLowerCase()}</strong>. Пароль — той, що ви щойно вказали.</p>
          {STANDALONE && <p>Запит збережено <strong>на цьому пристрої</strong>: адміністратор побачить його, коли увійде в RODIVA тут.</p>}
        </Alert>
        <p style="margin-top:12px"><a href="/login">← До входу</a></p>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout title="Запит на доступ">
      <p class="small">Вкажіть свої дані — адміністратор коледжу отримає запит і вирішить, ким ви будете в RODIVA:
        студентом, викладачем чи адміністратором. Після підтвердження увійдіть зі своїм email і паролем.</p>
      {STANDALONE && (
        <Alert tone="info">
          Ця RODIVA працює без сервера: запит побачить адміністратор, який входить <strong>на цьому ж пристрої</strong>.
          Щоб запити з різних телефонів і комп’ютерів потрапляли до адміністратора, коледж запускає серверну версію RODIVA.
        </Alert>
      )}
      <form ref={formRef} onSubmit={submit} noValidate>
        <TextInput label="Ім’я та прізвище" autocomplete="name" value={name} onInput={setName} required error={errs.display_name} hint="Так вас бачитимуть викладач і адміністратор. Публічно не показується." />
        <TextInput label="Email" type="email" autocomplete="email" inputMode="email" value={email} onInput={setEmail} required error={errs.email} hint="Цей email ви повідомляєте адміністратору — з ним і входитимете." />
        <TextInput label="Пароль" type="password" autocomplete="new-password" value={password} onInput={setPassword} required error={errs.password}
          hint={`Будь-який, від ${pwMin} ${symbolsWord(pwMin)}.`} />
        <TextInput label="Хто ви (для адміністратора)" value={note} onInput={setNote} maxLength={500} error={errs.note}
          hint="Наприклад: «студентка групи АГ-31» або «викладач агрохімії». Необов’язково." />
        <Select label="Рік навчання (для студентів)" value={year} onChange={setYear} placeholder="Не вказувати"
          options={[1, 2, 3, 4, 5, 6].map((y) => ({ value: String(y), label: `${y}-й курс` }))}
          hint="Дату народження ми не збираємо — достатньо року навчання." />
        <TextInput label="Код групи (якщо є)" value={code} onInput={setCode} hint="Дає викладач. Адміністратор побачить, до якої групи вас додати." error={errs.join_code} />
        <div class="hp-field" aria-hidden="true">
          <label>Сайт (не заповнюйте)<input type="text" name="website" tabIndex={-1} autoComplete="off" value={website} onInput={(e) => setWebsite((e.currentTarget as HTMLInputElement).value)} /></label>
        </div>
        <Checkbox checked={consent} onChange={setConsent}
          label={<span>Я погоджуюся на обробку моїх даних для навчання в RODIVA відповідно до <a href="/privacy" target="_blank">політики конфіденційності</a> (Закон України «Про захист персональних даних»).</span>} />
        {errs.consent && <p class="error-text" role="alert">{errs.consent}</p>}
        {error && <Alert tone="danger">{error}</Alert>}
        <Button type="submit" variant="primary" block busy={busy}>Надіслати запит адміністратору</Button>
      </form>
      <hr />
      <p>Уже маєте акаунт? <a href="/login">Увійти</a></p>
    </AuthLayout>
  );
}

export function ResetPage() {
  const loc = useLocation();
  const pwMin = usePasswordMin();
  const token = loc.query.get('token');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (token) {
    const submit = async (e: Event) => {
      e.preventDefault();
      setBusy(true);
      setError(null);
      try {
        await post('/api/v1/auth/reset/confirm', { token, password });
        toast('Пароль змінено. Увійдіть з новим паролем.');
        navigate('/login', { replace: true });
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    };
    return (
      <AuthLayout title="Новий пароль">
        <form onSubmit={submit} noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <TextInput label="Новий пароль" type="password" autocomplete="new-password" value={password} onInput={setPassword} required hint={`Будь-який, від ${pwMin} ${symbolsWord(pwMin)}`} />
          <Button type="submit" variant="primary" block busy={busy}>Зберегти пароль</Button>
        </form>
        <p class="small muted" style="margin-top:12px">Після зміни пароля всі інші сесії буде завершено.</p>
      </AuthLayout>
    );
  }
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ message: string }>('/api/v1/auth/reset/request', { email });
      setMsg(r.message);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthLayout title="Відновлення пароля">
      {msg ? <Alert tone="ok">{msg}</Alert> : (
        <form onSubmit={submit} noValidate>
          {error && <Alert tone="danger">{error}</Alert>}
          <TextInput label="Email акаунта" type="email" autocomplete="email" value={email} onInput={setEmail} required />
          <Button type="submit" variant="primary" block busy={busy}>Надіслати інструкції</Button>
        </form>
      )}
      <p style="margin-top:12px"><a href="/login">← До входу</a></p>
    </AuthLayout>
  );
}
