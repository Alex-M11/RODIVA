// Перше налаштування робочої установки RODIVA: коледж, господарство, місце на мапі. Головний адміністратор —
// admin@rodiva.local з паролем Pole-2026-ADMIN (змінюються в «Налаштуваннях» після входу).
// Відкривається сам, поки в базі немає жодного користувача; лаунчер передає код налаштування в адресі.
import { useEffect, useRef, useState } from 'preact/hooks';
import { errorMessage, fieldErrors, get, post } from '../lib/api.js';
import { setProfile, type Profile } from '../lib/session.js';
import { rememberTempPassword } from './settings.js';
import { navigate, useLocation } from '../lib/router.js';
import { Alert, Button, Card, Checkbox, revealFirstError, Select, Spinner, TextInput, toast } from '../components/ui.js';
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD } from '../../../shared/src/domain.js';
import { PASSWORD_MIN, symbolsWord } from '../../../shared/src/validation.js';
import { AuthLayout } from './auth.js';
import { STANDALONE } from '../lib/standalone.js';
import { LocalLoginNote } from './local-data.js';

export interface SetupStatus {
  needed: boolean;
  token_required: boolean;
  org_name: string | null;
  demo_hint: boolean;
  demo_available: boolean;
  lan_url?: string | null;
  /** мінімальна довжина пароля з налаштувань коледжу */
  password_min?: number;
  /** реквізити для політики конфіденційності */
  privacy?: { controller: string | null; officer: string | null; contact: string | null; address: string | null; retention: string | null };
}

let cached: Promise<SetupStatus> | null = null;
/** Стан установки (кешується до перезавантаження сторінки; reset — після налаштування). */
export function setupStatus(reset = false): Promise<SetupStatus> {
  if (reset || !cached) cached = get<SetupStatus>('/api/v1/setup/status').catch(() => ({ needed: false, token_required: false, org_name: null, demo_hint: false, demo_available: false, lan_url: null }));
  return cached;
}

/** Мінімальна довжина пароля за налаштуваннями коледжу (до завантаження — типова). */
export function usePasswordMin(): number {
  return useSetupStatus()?.password_min ?? PASSWORD_MIN;
}

export function useSetupStatus(): SetupStatus | null {
  const [s, setS] = useState<SetupStatus | null>(null);
  useEffect(() => {
    let alive = true;
    void setupStatus().then((x) => alive && setS(x));
    return () => {
      alive = false;
    };
  }, []);
  return s;
}

const TIMEZONES = [
  { value: 'Europe/Kyiv', label: 'Київ (Україна)' },
  { value: 'Europe/Warsaw', label: 'Варшава' },
  { value: 'Europe/Bucharest', label: 'Бухарест / Кишинів' },
  { value: 'Europe/Berlin', label: 'Берлін' },
  { value: 'Europe/London', label: 'Лондон' },
  { value: 'UTC', label: 'UTC' }
];

export function SetupPage() {
  const loc = useLocation();
  const status = useSetupStatus();
  const [token, setToken] = useState(loc.query.get('token') ?? '');
  const [org, setOrg] = useState('');
  const [farm, setFarm] = useState('Навчальне господарство');
  const [region, setRegion] = useState('');
  const [tz, setTz] = useState('Europe/Kyiv');
  const [lat, setLat] = useState('');
  const [lon, setLon] = useState('');
  const [locating, setLocating] = useState(false);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<'setup' | 'demo' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (status && !status.needed) navigate('/login', { replace: true });
  }, [status]);
  if (!status) return <div class="auth-wrap"><Spinner /></div>;
  if (!status.needed) return null;

  const locate = () => {
    if (!navigator.geolocation) {
      toast('Цей браузер не визначає місцезнаходження — введіть координати або пропустіть', 'error');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setLat(p.coords.latitude.toFixed(5));
        setLon(p.coords.longitude.toFixed(5));
        setLocating(false);
      },
      (e) => {
        setLocating(false);
        toast(e.code === 1 ? 'Доступ до місцезнаходження заборонено — дозвольте його в браузері або введіть координати' : 'Не вдалося визначити місцезнаходження', 'error');
      },
      { enableHighAccuracy: true, timeout: 15000 }
    );
  };

  const num = (s: string) => (s.trim() ? Number(s.replace(',', '.')) : null);

  const submit = async (e: Event) => {
    e.preventDefault();
    const local: Record<string, string> = {};
    if (status.token_required && !token.trim()) local.token = 'Введіть код із вікна, де запущено RODIVA';
    if (org.trim().length < 2) local.org_name = 'Вкажіть назву коледжу';
    if (farm.trim().length < 2) local.farm_name = 'Вкажіть назву господарства';
    const la = num(lat);
    const lo = num(lon);
    if ((la === null) !== (lo === null) || (la !== null && (!Number.isFinite(la) || la < -90 || la > 90)) || (lo !== null && (!Number.isFinite(lo) || lo < -180 || lo > 180))) {
      local.center = 'Вкажіть обидві координати (широта −90…90, довгота −180…180) або залиште порожніми';
    }
    if (!consent) local.consent = 'Потрібна згода';
    setErrs(local);
    if (Object.keys(local).length) {
      setError(`Налаштування не завершено: ${Object.values(local)[0]}`);
      revealFirstError(formRef.current);
      return;
    }
    setBusy('setup');
    setError(null);
    try {
      const p = await post<Profile>('/api/v1/setup', {
        token: token.trim() || undefined,
        org_name: org.trim(),
        farm_name: farm.trim(),
        region: region.trim() || null,
        timezone: tz,
        center_lat: la,
        center_lon: lo,
        consent: true
      });
      await setupStatus(true);
      await setProfile(p);
      toast('RODIVA налаштовано. Змініть стандартний пароль у «Налаштуваннях».');
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setErrs(fieldErrors(err));
      revealFirstError(formRef.current);
    } finally {
      setBusy(null);
    }
  };

  const demo = async () => {
    if (status.token_required && !token.trim()) {
      setErrs({ token: 'Введіть код із вікна, де запущено RODIVA' });
      setError('Потрібен код налаштування');
      return;
    }
    setBusy('demo');
    setError(null);
    try {
      const r = await post<{ ok: true; profile?: Profile; admin_password?: string }>('/api/v1/setup/demo', { token: token.trim() || undefined });
      await setupStatus(true);
      if (r.profile) {
        // сервер: демо-адміністратор отримав унікальний пароль, а майстер — його сесію; одразу задати власний
        rememberTempPassword(r.admin_password ?? null);
        await setProfile(r.profile);
        toast('Додано демо-дані. Задайте власний пароль адміністратора.');
        navigate('/', { replace: true });
        return;
      }
      toast('Додано демо-дані для ознайомлення');
      navigate('/login', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <AuthLayout title="Перше налаштування RODIVA" wide>
      <p>Кілька хвилин — і RODIVA готова до роботи у вашому коледжі. Дані зберігаються на цьому комп’ютері; демо-даних немає.</p>
      {STANDALONE && <LocalLoginNote />}
      <form ref={formRef} onSubmit={submit} noValidate class="stack">
        {status.token_required && (
          <Card title="1. Код налаштування" id="setup-token" headingLevel={2}>
            <TextInput label="Код" value={token} onInput={setToken} required error={errs.token} autocomplete="off"
              hint="Показаний у вікні, де запущено RODIVA (наприклад, ABCD-2345). Якщо сторінку відкрив лаунчер, код уже вставлено." />
          </Card>
        )}
        <Card title={`${status.token_required ? '2' : '1'}. Коледж і господарство`} id="setup-org" headingLevel={2}>
          <TextInput label="Назва коледжу" value={org} onInput={setOrg} required error={errs.org_name} maxLength={120} placeholder="ВСП «…фаховий коледж…»" />
          <TextInput label="Назва навчального господарства" value={farm} onInput={setFarm} required error={errs.farm_name} maxLength={120} />
          <TextInput label="Область, район" value={region} onInput={setRegion} maxLength={120} hint="Необов’язково" />
          <Select label="Часовий пояс" value={tz} onChange={setTz} options={TIMEZONES} hint="Від нього залежать дати агрокалендаря й нагадувань" />
        </Card>
        <Card title={`${status.token_required ? '3' : '2'}. Де господарство`} id="setup-place" headingLevel={2}>
          <p class="small muted">Мапа полів відкриватиметься тут, а погода береться для цього місця. Можна пропустити й указати пізніше.</p>
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
            <div style="flex:1;min-width:140px"><TextInput label="Широта" value={lat} onInput={setLat} inputMode="decimal" placeholder="50.45" /></div>
            <div style="flex:1;min-width:140px"><TextInput label="Довгота" value={lon} onInput={setLon} inputMode="decimal" placeholder="30.52" /></div>
            <Button icon="location" busy={locating} onClick={locate}>Визначити моє місце</Button>
          </div>
          {errs.center && <p class="small" role="alert" style="color:var(--danger)">{errs.center}</p>}
        </Card>
        <Card title={`${status.token_required ? '4' : '3'}. Головний адміністратор`} id="setup-admin" headingLevel={2}>
          <p>Після налаштування ви ввійдете як головний адміністратор:</p>
          <ul class="list">
            <li>Email: <strong class="mono">{DEFAULT_ADMIN_EMAIL}</strong></li>
            <li>Пароль: <strong class="mono">{DEFAULT_ADMIN_PASSWORD}</strong></li>
          </ul>
          <p class="small muted">{STANDALONE
            ? 'Одразу після налаштування RODIVA попросить замінити стандартний пароль на власний. Email можна змінити в «Налаштуваннях».'
            : 'Стандартний пароль діє лише в цьому вікні: одразу після налаштування RODIVA попросить задати власний. Увійти з ним з іншого пристрою не вийде — так ніхто в мережі не перехопить першу зміну пароля.'}
            Нові користувачі надсилають запит на доступ зі своїм email, а ви вирішуєте, ким вони будуть: студентом, викладачем чи адміністратором.</p>
          <Checkbox label={<>Погоджуюся з <a href="/privacy" target="_blank" rel="noopener">політикою конфіденційності</a></>} checked={consent} onChange={setConsent} />
          {errs.consent && <p class="small" role="alert" style="color:var(--danger)">{errs.consent}</p>}
        </Card>
        {error && <Alert tone="danger">{error}</Alert>}
        <Button type="submit" variant="primary" block busy={busy === 'setup'}>Завершити налаштування</Button>
      </form>
      {status.demo_available && (
        <p class="small muted" style="margin-top:16px">
          Хочете спершу подивитися, як усе працює?{' '}
          <Button small variant="ghost" busy={busy === 'demo'} onClick={() => void demo()}>Відкрити з демо-даними</Button>
          <br />Демо-дані (вигадані поля й акаунти) лише для ознайомлення; для роботи потім почніть з чистої бази.
        </p>
      )}
    </AuthLayout>
  );
}
