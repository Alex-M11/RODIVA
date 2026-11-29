// Налаштування коледжу (адміністратор): назва, навчальні господарства з місцем на мапі, підключення Google Maps,
// безпека входу (довжина пароля, блокування після невдалих спроб) і реквізити захисту персональних даних.
import { useState } from 'preact/hooks';
import { errorMessage, fieldErrors, patch, useApi } from '../lib/api.js';
import { loadSession } from '../lib/session.js';
import { checkGoogleKey, loadMapsConfig } from '../lib/maps.js';
import { STANDALONE } from '../lib/standalone.js';
import { Alert, Badge, Button, Card, Checkbox, ErrorBox, Select, Spinner, TextArea, TextInput, toast } from '../components/ui.js';
import { PointPicker, resetGoogleFailure } from '../components/map.js';
import { QrCode } from '../components/qr.js';
import { setupStatus } from './setup.js';
import { ConsultantSettingsCard } from './consultant.js';

interface Farm {
  id: string;
  name: string;
  type: string;
  region: string | null;
  timezone: string;
  center_lat: number | null;
  center_lon: number | null;
  fields: number;
  fields_lat: number | null;
  fields_lon: number | null;
}

interface Settings {
  org_name: string | null;
  lan_urls?: string[];
  phone_urls?: string[];
  farms: Farm[];
  maps: { available_here: boolean; google_key_set: boolean; google_key_masked: string | null; source: 'settings' | 'env' | null };
  password_policy: { min: number; lockAttempts: number; lockMinutes: number; blockCommon: boolean };
  access_emails: boolean;
  email_configured: boolean;
  privacy: { controller: string | null; officer: string | null; contact: string | null; address: string | null; retention: string | null };
}

const TIMEZONES = [
  { value: 'Europe/Kyiv', label: 'Київ (Україна)' },
  { value: 'Europe/Warsaw', label: 'Варшава' },
  { value: 'Europe/Bucharest', label: 'Бухарест / Кишинів' },
  { value: 'Europe/Berlin', label: 'Берлін' },
  { value: 'Europe/London', label: 'Лондон' },
  { value: 'UTC', label: 'UTC' }
];

export function CollegeSettings() {
  const { data, loading, error, reload, setData } = useApi<Settings>('/api/v1/admin/settings');
  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  return (
    <div class="stack">
      <OrgCard name={data.org_name ?? ''} onSaved={setData} />
      <MapsCard maps={data.maps} lanUrls={data.lan_urls ?? []} onSaved={setData} />
      <SecurityCard settings={data} onSaved={setData} />
      <PrivacySettingsCard privacy={data.privacy} onSaved={setData} />
      <ConsultantSettingsCard />
      <PhonesCard phoneUrls={data.phone_urls ?? []} lanUrls={data.lan_urls ?? []} />
      {data.farms.map((f) => <FarmCard key={f.id} farm={f} onSaved={reload} />)}
    </div>
  );
}

function OrgCard({ name, onSaved }: { name: string; onSaved: (s: Settings) => void }) {
  const [org, setOrg] = useState(name);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      onSaved(await patch<Settings>('/api/v1/admin/settings', { org_name: org.trim() }));
      await setupStatus(true);
      toast('Назву коледжу збережено');
    } catch (e) {
      setErr(fieldErrors(e).org_name ?? errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Коледж" id="college">
      <TextInput label="Назва коледжу" value={org} onInput={setOrg} maxLength={120} error={err} hint="Показується на сторінці входу й у звітах" />
      <Button variant="primary" busy={busy} disabled={org.trim().length < 2 || org.trim() === name} onClick={save}>Зберегти</Button>
    </Card>
  );
}

/** Безпека входу: мінімальна довжина пароля й тимчасове блокування після невдалих спроб. */
function SecurityCard({ settings, onSaved }: { settings: Settings; onSaved: (s: Settings) => void }) {
  const policy = settings.password_policy;
  const [emails, setEmails] = useState(settings.access_emails);
  const [blockCommon, setBlockCommon] = useState(policy.blockCommon);
  const [min, setMin] = useState(String(policy.min));
  const [attempts, setAttempts] = useState(String(policy.lockAttempts));
  const [minutes, setMinutes] = useState(String(policy.lockMinutes));
  const [busy, setBusy] = useState(false);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const save = async () => {
    setBusy(true);
    setErrs({});
    try {
      onSaved(await patch<Settings>('/api/v1/admin/settings', { password_policy: { min: Number(min), lockAttempts: Number(attempts), lockMinutes: Number(minutes), blockCommon }, access_emails: emails }));
      await setupStatus(true);
      toast('Правила входу збережено');
    } catch (e) {
      const f = fieldErrors(e);
      setErrs({ min: f['password_policy.min'], attempts: f['password_policy.lockAttempts'], minutes: f['password_policy.lockMinutes'], all: Object.keys(f).length ? '' : errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const changed = Number(min) !== policy.min || Number(attempts) !== policy.lockAttempts || Number(minutes) !== policy.lockMinutes || emails !== settings.access_emails || blockCommon !== policy.blockCommon;
  return (
    <Card title="Безпека входу" id="login-security">
      <TextInput label="Мінімальна довжина пароля" type="number" inputMode="numeric" min={4} max={64} value={min} onInput={setMin} error={errs.min}
        hint="Від 4 до 64 символів. Діє для нових паролів і змін; чинні паролі не скидаються. Довший пароль важче вгадати." />
      <TextInput label="Блокувати акаунт після невдалих спроб входу" type="number" inputMode="numeric" min={0} max={50} value={attempts} onInput={setAttempts} error={errs.attempts}
        hint="Скільки неправильних паролів поспіль (від 3 до 50; 0 — не блокувати). Захищає від підбору пароля." />
      <TextInput label="На скільки хвилин" type="number" inputMode="numeric" min={1} max={1440} value={minutes} onInput={setMinutes} error={errs.minutes}
        hint="Заблокованому користувачу можна одразу задати новий пароль: «Користувачі → Задати пароль» — це знімає блокування." />
      <Checkbox label="Заборонити найпоширеніші паролі (1234, 0000, qwerty, password…)" checked={blockCommon} onChange={setBlockCommon}
        hint="Такі паролі зловмисники пробують першими. Діє для нових паролів і змін; чинні паролі не скидаються." />
      <Checkbox label="Лист адміністраторам про кожен новий запит на доступ" checked={emails} onChange={setEmails}
        hint={settings.email_configured
          ? 'Людина, що надіслала запит, теж отримає лист, коли ви його підтвердите чи відхилите.'
          : STANDALONE
            ? 'Без сервера листи не надсилаються — про запити повідомляє RODIVA: дзвіночок і рядок на головній.'
            : 'Пошту на сервері ще не налаштовано (SMTP_URL у файлі .env) — поки що про запити повідомляє лише RODIVA: дзвіночок і рядок на головній.'} />
      {errs.all && <Alert tone="danger">{errs.all}</Alert>}
      <Button variant="primary" busy={busy} disabled={!changed} onClick={save}>Зберегти</Button>
    </Card>
  );
}

/** Реквізити для політики конфіденційності (Закон України «Про захист персональних даних», ст. 12). */
function PrivacySettingsCard({ privacy, onSaved }: { privacy: Settings['privacy']; onSaved: (s: Settings) => void }) {
  const [v, setV] = useState({ controller: privacy.controller ?? '', officer: privacy.officer ?? '', contact: privacy.contact ?? '', address: privacy.address ?? '', retention: privacy.retention ?? '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof v) => (x: string) => setV((o) => ({ ...o, [k]: x }));
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      onSaved(await patch<Settings>('/api/v1/admin/settings', { privacy: v }));
      await setupStatus(true);
      toast('Реквізити збережено — їх показує «Політика конфіденційності»');
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Захист персональних даних" id="privacy-settings">
      <p class="small muted">Ці дані бачать усі на сторінці <a href="/privacy">«Політика конфіденційності»</a>. Текст політики — шаблон: перед роботою з реальними людьми його має затвердити відповідальна особа коледжу.</p>
      <TextInput label="Володілець персональних даних" value={v.controller} onInput={set('controller')} maxLength={200} hint="Повна назва закладу, наприклад: ВСП «…фаховий коледж…»" />
      <TextInput label="Відповідальна особа" value={v.officer} onInput={set('officer')} maxLength={200} hint="ПІБ і посада того, хто відповідає за захист персональних даних" />
      <TextInput label="Контакти для запитів щодо даних" value={v.contact} onInput={set('contact')} maxLength={300} hint="Email і/або телефон" />
      <TextInput label="Адреса" value={v.address} onInput={set('address')} maxLength={300} />
      <TextArea label="Строки зберігання" value={v.retention} onInput={set('retention')} maxLength={2000} rows={3}
        placeholder="Наприклад: навчальні записи — на час навчання та 1 рік після випуску; журнали безпеки — 1 рік." />
      {err && <Alert tone="danger">{err}</Alert>}
      <Button variant="primary" busy={busy} onClick={save}>Зберегти</Button>
    </Card>
  );
}

function MapsCard({ maps, lanUrls, onSaved }: { maps: Settings['maps']; lanUrls: string[]; onSaved: (s: Settings) => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'check' | 'save' | 'remove' | null>(null);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const origin = typeof location !== 'undefined' && /^https?:/.test(location.protocol) ? location.origin : 'http://localhost:8080';

  const runCheck = async (k: string) => {
    setBusy('check');
    setCheck(null);
    const r = await checkGoogleKey(k);
    setBusy(null);
    setCheck(r.ok ? { ok: true, text: 'Ключ працює: Google Maps видали мапу для цього сайту.' } : { ok: false, text: `Не працює: ${r.message}.${r.detail ? ` Відповідь Google: ${r.detail}` : ''}` });
    return r.ok;
  };
  const save = async (value: string | null) => {
    setBusy(value === null ? 'remove' : 'save');
    setErr(null);
    try {
      const s = await patch<Settings>('/api/v1/admin/settings', { google_maps_key: value });
      onSaved(s);
      resetGoogleFailure();
      await loadMapsConfig(true);
      setKey('');
      setCheck(null);
      toast(value === null ? 'Ключ прибрано' : 'Google Maps підключено — відкрийте «Поля», щоб побачити мапу');
    } catch (e) {
      setErr(fieldErrors(e).google_maps_key ?? errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  if (!maps.available_here || STANDALONE) {
    return (
      <Card title="Мапа: Google Maps" id="maps">
        <Alert tone="info">
          У версії-файлі (index.html з диска) працює безкоштовна мапа OpenStreetMap та Esri. Google Maps підключаються у
          версії, запущеній лаунчером RODIVA: ключ Google обмежується адресою сайту, а сторінка з диска адреси не має.
        </Alert>
      </Card>
    );
  }

  return (
    <Card title="Мапа: Google Maps" id="maps">
      <p>
        {maps.google_key_set ? (
          <><Badge tone="ok">підключено</Badge> ключ {maps.google_key_masked}{maps.source === 'env' ? ' (зі змінної GOOGLE_MAPS_API_KEY на сервері)' : ''}</>
        ) : (
          <><Badge>не підключено</Badge> зараз працює безкоштовна мапа OpenStreetMap та супутникові знімки Esri</>
        )}
      </p>
      <p class="small muted">
        З ключем на всіх мапах RODIVA з’являються шари «Google: супутник» (типовий) і «Google: карта» з українськими назвами.
        Кнопка «Де я», маршрут до поля й безкоштовна мапа працюють і без ключа.
      </p>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label={maps.google_key_set ? 'Новий ключ API' : 'Ключ API'} value={key} onInput={(v) => { setKey(v.trim()); setCheck(null); }} autocomplete="off" placeholder="AIza…" maxLength={100}
        hint="Ключ видно браузерам, що показують мапу, тому обов’язково обмежте його в Google Cloud (крок 5 нижче)." />
      {check && <Alert tone={check.ok ? 'ok' : 'danger'}>{check.text}</Alert>}
      <div class="row" style="flex-wrap:wrap;gap:8px">
        <Button busy={busy === 'check'} disabled={key.length < 30} onClick={() => void runCheck(key)}>Перевірити</Button>
        <Button variant="primary" busy={busy === 'save'} disabled={key.length < 30} onClick={async () => { if (check?.ok || (await runCheck(key))) await save(key); }}>Перевірити й зберегти</Button>
        {maps.source === 'settings' && <Button variant="ghost" busy={busy === 'remove'} onClick={() => void save(null)}>Прибрати ключ</Button>}
      </div>
      <details class="howto">
        <summary>Як отримати ключ Google Maps (≈ 10 хвилин)</summary>
        <ol>
          <li>Відкрийте <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer external">Google Cloud Console</a> під акаунтом Google коледжу й створіть проєкт, наприклад «RODIVA».</li>
          <li>Підключіть платіжний рахунок (Billing). Google вимагає його навіть для безкоштовного обсягу: 100 000 плиток мапи на місяць — безкоштовно, далі ≈ $0,60 за 1000.</li>
          <li>APIs &amp; Services → Library → знайдіть <strong>Map Tiles API</strong> → Enable.</li>
          <li>APIs &amp; Services → Credentials → Create credentials → <strong>API key</strong>.</li>
          <li>Обмежте ключ: Application restrictions → <strong>Websites</strong> → додайте <code>{origin}/*</code>{lanUrls.length ? <> і адреси для телефонів: {lanUrls.map((u, i) => <>{i ? ', ' : ''}<code>{u}/*</code></>)}</> : ' (і адресу для телефонів у мережі коледжу, якщо RODIVA відкривають з них)'}; API restrictions → <strong>Restrict key</strong> → Map Tiles API.</li>
          <li>Рекомендовано: Quotas → Map Tiles API → обмежте запити на день (наприклад, 3 000), щоб ніколи не вийти за безкоштовний обсяг.</li>
          <li>Вставте ключ вище й натисніть «Перевірити й зберегти».</li>
        </ol>
        <p class="small muted">
          Довідка Google: <a href="https://developers.google.com/maps/documentation/tile/get-api-key" target="_blank" rel="noopener noreferrer external">ключ для Map Tiles API</a>,{' '}
          <a href="https://developers.google.com/maps/billing-and-pricing/pricing" target="_blank" rel="noopener noreferrer external">ціни й безкоштовний обсяг</a>.
        </p>
      </details>
    </Card>
  );
}

function PhonesCard({ phoneUrls, lanUrls }: { phoneUrls: string[]; lanUrls: string[] }) {
  if (STANDALONE) return null;
  return (
    <Card title="Телефони в мережі коледжу" id="phones">
      {phoneUrls.length ? (
        <>
          <p>Студенти й викладачі в тій самій мережі (Wi-Fi коледжу) наводять камеру на QR-код або відкривають адресу, один раз установлюють сертифікат RODIVA — і далі працюють за <code>{lanUrls[0]}</code> з GPS і без інтернету в полі.</p>
          <div class="row" style="gap:16px;flex-wrap:wrap;align-items:center;justify-content:flex-start">
            <QrCode text={phoneUrls[0]} size={180} label={`QR-код адреси ${phoneUrls[0]}`} />
            <div>
              <p><strong>{phoneUrls[0]}</strong></p>
              {phoneUrls.length > 1 && <p class="small muted">Інші адреси цього комп’ютера: {phoneUrls.slice(1).join(', ')}</p>}
              <p class="small muted">Комп’ютер з RODIVA має бути ввімкнений, а вікно RODIVA — відкрите.</p>
            </div>
          </div>
        </>
      ) : (
        <p class="small">
          Зараз RODIVA відкривається лише на цьому комп’ютері. Щоб працювати з телефонів у мережі коледжу, закрийте RODIVA й
          запустіть файл <strong>RODIVA-Windows-LAN.bat</strong> (macOS — <strong>RODIVA-macOS-LAN.command</strong>, Linux — <strong>RODIVA-Linux-LAN.sh</strong>).
          Дані ті самі — нічого не втрачається.
        </p>
      )}
    </Card>
  );
}

function FarmCard({ farm, onSaved }: { farm: Farm; onSaved: () => void }) {
  const [name, setName] = useState(farm.name);
  const [region, setRegion] = useState(farm.region ?? '');
  const [tz, setTz] = useState(farm.timezone);
  const [pt, setPt] = useState<[number, number] | null>(farm.center_lat != null && farm.center_lon != null ? [farm.center_lon, farm.center_lat] : null);
  const [busy, setBusy] = useState(false);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const tzOptions = TIMEZONES.some((t) => t.value === farm.timezone) ? TIMEZONES : [...TIMEZONES, { value: farm.timezone, label: farm.timezone }];
  const save = async () => {
    setBusy(true);
    setErrs({});
    try {
      await patch(`/api/v1/admin/farms/${farm.id}`, { name: name.trim(), region: region.trim() || null, timezone: tz, center_lat: pt ? pt[1] : null, center_lon: pt ? pt[0] : null });
      await loadSession();
      toast('Господарство збережено');
      onSaved();
    } catch (e) {
      setErrs({ ...fieldErrors(e), _: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={`Господарство: ${farm.name}`} id={`farm-${farm.id}`}>
      <p class="small muted">Полів: {farm.fields}. Місце на мапі — звідки відкриваються мапи, поки полів ще немає; погода береться для полів.</p>
      {errs._ && <Alert tone="danger">{errs._}</Alert>}
      <TextInput label="Назва" value={name} onInput={setName} maxLength={120} error={errs.name} />
      <TextInput label="Область, район" value={region} onInput={setRegion} maxLength={120} />
      <Select label="Часовий пояс" value={tz} onChange={setTz} options={tzOptions} />
      <p class="small" style="margin-bottom:4px">
        <strong>Місце на мапі:</strong> {pt ? `${pt[1].toFixed(5)}, ${pt[0].toFixed(5)}` : 'не вказано'} — торкніться мапи
        або натисніть «Позначити моє місце», стоячи в господарстві.
      </p>
      <PointPicker value={pt} onChange={setPt} start={farm.fields_lat != null && farm.fields_lon != null ? { lat: Number(farm.fields_lat), lon: Number(farm.fields_lon) } : null} />
      <div class="row" style="margin-top:12px;gap:8px">
        <Button variant="primary" busy={busy} disabled={name.trim().length < 2} onClick={save}>Зберегти</Button>
        {pt && <Button variant="ghost" onClick={() => setPt(null)}>Прибрати місце</Button>}
      </div>
    </Card>
  );
}
