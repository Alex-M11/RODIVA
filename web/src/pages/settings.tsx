// Профіль, безпека (пароль, сесії, віддалений вихід), права щодо даних (ТЗ §14.3, §15.2).
import type { FunctionComponent } from 'preact';
import { useState } from 'preact/hooks';
import { del, errorMessage, fieldErrors, patch, post, useApi } from '../lib/api.js';
import { currentProfile, loadSession, logout, setProfile, type Profile } from '../lib/session.js';
import { AuthLayout } from './auth.js';
import { prefsStore, setPrefs } from '../lib/prefs.js';
import { useStore } from '../lib/store.js';
import { fmtDateTime, fmtRelative } from '../lib/format.js';
import { Alert, Badge, Button, Card, Checkbox, PageHead, Select, Spinner, TextArea, TextInput, toast } from '../components/ui.js';
import { passwordProblem, symbolsWord } from '../../../shared/src/validation.js';
import { usePasswordMin } from './setup.js';
import { DEFAULT_ADMIN_EMAIL } from '../../../shared/src/domain.js';
import { ServerCard } from './local-data.js';

/** Додаткові картки налаштувань (MFA, Telegram — модулі V2). */
export const settingsExtras: FunctionComponent[] = [];

export function SettingsPage() {
  const p = currentProfile()!;
  const prefs = useStore(prefsStore);
  return (
    <div>
      <PageHead title="Налаштування" actions={<Button icon="logout" onClick={() => void logout()}>Вийти</Button>} />
      <div class="grid-2">
        <ProfileCard profile={p} />
        <PasswordCard />
      </div>
      <div class="grid-2">
        <EmailCard />
        <Card title="Інтерфейс" id="ui">
          <Select label="Тема" value={prefs.theme} onChange={(v) => setPrefs({ theme: v as any })} options={[{ value: 'system', label: 'Як у системі' }, { value: 'light', label: 'Світла' }, { value: 'dark', label: 'Темна' }]} />
          <Checkbox checked={prefs.fieldMode} onChange={(v) => setPrefs({ fieldMode: v })} label="Польовий режим" hint="Великі кнопки, максимальний контраст на сонці, зручно однією рукою" />
          <p><a href="/accessibility">Більше налаштувань доступності →</a></p>
          <p><a href="/notifications?tab=settings">Налаштування сповіщень →</a></p>
        </Card>
      </div>
      <ServerCard />
      {settingsExtras.map((X) => <X />)}
      <div class="grid-2">
        <SessionsCard />
      </div>
      <PrivacyCard />
    </div>
  );
}

function ProfileCard({ profile }: { profile: Profile }) {
  const [name, setName] = useState(profile.user.display_name);
  const [year, setYear] = useState(profile.user.study_year ? String(profile.user.study_year) : '');
  const [consent, setConsent] = useState(profile.user.photo_training_consent);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await patch<Profile>('/api/v1/me', { display_name: name, study_year: year ? Number(year) : null, photo_training_consent: consent });
      await setProfile(r);
      toast('Профіль збережено');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Профіль" id="profile">
      <p class="muted">{profile.user.email} · {profile.user.role_text}</p>
      <TextInput label="Ім’я" value={name} onInput={setName} required />
      {profile.user.role === 'student' && (
        <Select label="Рік навчання" value={year} onChange={setYear} placeholder="Не вказано" options={[1, 2, 3, 4, 5, 6].map((y) => ({ value: String(y), label: `${y}-й курс` }))} />
      )}
      <Checkbox checked={consent} onChange={setConsent} label="Дозволяю використовувати мої фото для дотренування ШІ-моделі коледжу"
        hint="Окрема необов’язкова згода, за замовчуванням вимкнена (ТЗ §30.6). Можна відкликати будь-коли." />
      <Button variant="primary" busy={busy} onClick={save}>Зберегти</Button>
    </Card>
  );
}

/** Email для входу (зокрема стандартний admin@rodiva.local головного адміністратора). */
function EmailCard() {
  const profile = currentProfile()!;
  const [email, setEmail] = useState(profile.user.email);
  const [cur, setCur] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Card title="Email для входу" id="email">
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label="Email" type="email" autocomplete="username" inputMode="email" value={email} onInput={setEmail} />
      <TextInput label="Поточний пароль" type="password" autocomplete="current-password" value={cur} onInput={setCur} hint="Для підтвердження зміни" />
      <Button busy={busy} disabled={!cur || !email.trim() || email.trim().toLowerCase() === profile.user.email.toLowerCase()} onClick={async () => {
        setBusy(true);
        setErr(null);
        try {
          await setProfile(await post<Profile>('/api/v1/me/email', { email: email.trim(), current_password: cur }));
          toast('Email змінено. Далі входьте з новим email.');
          setCur('');
        } catch (e) {
          setErr(errorMessage(e));
        } finally {
          setBusy(false);
        }
      }}>Змінити email</Button>
    </Card>
  );
}

/** Перший вхід зі стандартним паролем головного адміністратора: далі — лише після зміни пароля. */
/**
 * Тимчасовий пароль демо-адміністратора на сервері (його згенерував сервер і віддав лише майстру, що тримав код
 * налаштування). Живе тільки в пам’яті сторінки — для підстановки як «поточний» на сторінці обов’язкової зміни.
 */
let tempPassword: string | null = null;
export function rememberTempPassword(pw: string | null): void {
  tempPassword = pw;
}

export function ChangeDefaultPasswordPage() {
  const p = currentProfile()!;
  const pwMin = usePasswordMin();
  const temp = tempPassword;
  return (
    <AuthLayout title={p.user.password_default ? 'Змініть стандартний пароль' : 'Задайте власний пароль'}>
      <Alert tone="warn" title="Це обов’язково">
        {p.user.password_default ? (
          <p>Пароль <code>Pole-2026-ADMIN</code> опубліковано в інструкції RODIVA — з ним будь-хто міг би ввійти як адміністратор.
            Придумайте власний пароль (від {pwMin} {symbolsWord(pwMin)}). За бажанням змініть і email для входу ({p.user.email}) — у «Налаштуваннях» після цього кроку.</p>
        ) : (
          <p>Для цієї установки створено тимчасовий пароль адміністратора{temp ? <> — <code>{temp}</code> (уже підставлено як поточний)</> : ' (його показано у вікні, де запущено RODIVA)'}.
            Придумайте власний пароль (від {pwMin} {symbolsWord(pwMin)}).</p>
        )}
      </Alert>
      <PasswordCard initialCurrent={temp ?? ''} onChanged={() => { tempPassword = null; void loadSession(); }} />
      <p class="small"><a href="/login" onClick={(e) => { e.preventDefault(); void logout(); }}>Вийти</a></p>
    </AuthLayout>
  );
}

/** Зміна пароля — будь-коли після входу, для кожної ролі: потрібен лише поточний пароль. */
function PasswordCard({ onChanged, initialCurrent = '' }: { onChanged?: () => void; initialCurrent?: string } = {}) {
  const profile = currentProfile();
  const pwMin = usePasswordMin();
  const [cur, setCur] = useState(initialCurrent);
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const type = show ? 'text' : 'password';
  const submit = async (e: Event) => {
    e.preventDefault();
    const local: Record<string, string> = {};
    if (!cur) local.current_password = 'Введіть поточний пароль';
    const problem = passwordProblem(next, profile?.user.email, pwMin);
    if (problem) local.new_password = problem;
    else if (next !== again) local.again = 'Паролі не збігаються';
    else if (next === cur) local.new_password = 'Новий пароль збігається з поточним';
    setErrs(local);
    if (Object.keys(local).length) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ other_sessions_revoked: number }>('/api/v1/me/password', { current_password: cur, new_password: next });
      toast(r.other_sessions_revoked ? `Пароль змінено. На інших пристроях потрібно ввійти знову (${r.other_sessions_revoked}).` : 'Пароль змінено');
      if (profile?.user.password_default || profile?.user.must_change_password) await setProfile({ ...profile, user: { ...profile.user, password_default: false, must_change_password: false } });
      setCur('');
      setNext('');
      setAgain('');
      onChanged?.();
    } catch (e) {
      setErr(errorMessage(e));
      setErrs(fieldErrors(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Пароль" id="password">
      {profile?.user.password_default && <Alert tone="warn">{profile.user.email === DEFAULT_ADMIN_EMAIL ? 'Зараз діє стандартний пароль головного адміністратора — змініть його на власний.' : 'Зараз діє пароль, який вам видав адміністратор. Можете змінити його на свій.'}</Alert>}
      <p class="small muted">Змінити пароль можна будь-коли: введіть поточний і придумайте новий.</p>
      <form onSubmit={submit} noValidate>
        {err && <Alert tone="danger">{err}</Alert>}
        <TextInput label="Поточний пароль" type={type} autocomplete="current-password" value={cur} onInput={setCur} error={errs.current_password} />
        <TextInput label="Новий пароль" type={type} autocomplete="new-password" value={next} onInput={setNext} error={errs.new_password}
          hint={`Будь-який, від ${pwMin} ${symbolsWord(pwMin)}.`} />
        <TextInput label="Повторіть новий пароль" type={type} autocomplete="new-password" value={again} onInput={setAgain} error={errs.again} />
        <Checkbox checked={show} onChange={setShow} label="Показати паролі" />
        <Button type="submit" variant="primary" busy={busy} disabled={!cur || !next || !again}>Змінити пароль</Button>
      </form>
    </Card>
  );
}

function SessionsCard() {
  const { data, loading, reload } = useApi<{ items: any[] }>('/api/v1/me/sessions');
  return (
    <Card title="Активні сесії" id="sessions">
      <p class="small muted">Загубили телефон? Завершіть його сесію тут — дані на пристрої стануть недоступні для сервера.</p>
      {loading ? <Spinner /> : (
        <ul class="list">
          {(data?.items ?? []).map((s) => (
            <li class="row between" style="padding:8px 0">
              <span>
                {s.current && <Badge tone="ok">цей пристрій</Badge>} <span class="small">{(s.user_agent ?? 'невідомий пристрій').slice(0, 60)}</span>
                <br /><span class="small muted">вхід {fmtDateTime(s.created_at)} · активність {fmtRelative(s.last_seen_at)}{s.ip ? ` · ${s.ip}` : ''}</span>
              </span>
              {!s.current && <Button small onClick={async () => { await del(`/api/v1/me/sessions/${s.id}`); toast('Сесію завершено'); reload(); }}>Завершити</Button>}
            </li>
          ))}
        </ul>
      )}
      <Button small onClick={async () => { const r = await post<{ revoked: number }>('/api/v1/me/sessions/revoke-others'); toast(`Завершено сесій: ${r.revoked}`); reload(); }}>Вийти на всіх інших пристроях</Button>
    </Card>
  );
}

function PrivacyCard() {
  const reqs = useApi<{ items: any[] }>('/api/v1/me/privacy-requests');
  const [kind, setKind] = useState<'correction' | 'deletion' | 'export'>('correction');
  const [note, setNote] = useState('');
  const KIND: Record<string, string> = { export: 'Експорт', correction: 'Виправлення', deletion: 'Видалення' };
  return (
    <Card title="Мої дані" id="privacy">
      <p>Які дані зберігаються, навіщо, хто має доступ і скільки — у <a href="/privacy">політиці конфіденційності</a>.</p>
      <div class="row">
        <a class="btn" href="/api/v1/me/export" download rel="external">Завантажити мої дані (JSON)</a>
      </div>
      <h3 style="margin-top:16px">Запит на виправлення або видалення</h3>
      <Select label="Тип запиту" value={kind} onChange={(v) => setKind(v as any)} options={[{ value: 'correction', label: 'Виправити дані' }, { value: 'deletion', label: 'Видалити акаунт і дані' }, { value: 'export', label: 'Повний експорт (з навчальними оцінками)' }]} />
      <TextArea label="Коментар" value={note} onInput={setNote} />
      <Button onClick={async () => { try { await post('/api/v1/me/privacy-requests', { kind, note: note || undefined }); toast('Запит надіслано адміністратору'); setNote(''); reqs.reload(); } catch (e) { toast(errorMessage(e), 'error'); } }}>Надіслати запит</Button>
      {reqs.data?.items.length ? (
        <ul class="list" style="margin-top:12px">{reqs.data.items.map((r) => <li style="padding:6px 0">{KIND[r.kind]} — <Badge tone={r.status === 'open' ? 'warn' : 'ok'}>{r.status === 'open' ? 'очікує' : r.status === 'done' ? 'виконано' : 'відхилено'}</Badge> <span class="small muted">{fmtDateTime(r.created_at)}</span>{r.resolution_note && <div class="small">{r.resolution_note}</div>}</li>)}</ul>
      ) : null}
    </Card>
  );
}
