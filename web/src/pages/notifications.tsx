// Центр сповіщень і налаштування (ТЗ §5.19, §31.2–31.4): головний перемикач, категорії, поля, тихі години,
// канали, ліміт і дайджест; «Відкласти», «Виконано», «Вимкнути такі» прямо зі сповіщення.
import type { FunctionComponent } from 'preact';
import { useState } from 'preact/hooks';
import { errorMessage, post, put, useApi } from '../lib/api.js';
import { setQuery, useLocation } from '../lib/router.js';
import { fmtDateTime, fmtRelative } from '../lib/format.js';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, PageHead, Select, Spinner, TabPanel, Tabs, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { CATEGORIES, SUPPRESS_REASON_TEXT, categoryTitle, type NotificationSettings } from '../../../shared/src/notifications.js';

/** Модулі каналів (Web Push, Telegram) додають свої елементи керування. */
export const channelControls: FunctionComponent<{ settings: NotificationSettings; availability: Record<string, boolean>; onChange: (s: NotificationSettings) => void; reload: () => void }>[] = [];
/** Запит дозволу браузера після першого посіву (ТЗ §31.4) — реалізація push під'єднується модулем каналів. */
export const permissionHandlers: { request: (() => Promise<'granted' | 'denied' | 'default' | 'unsupported'>) | null } = { request: null };

export function NotificationsPage() {
  const loc = useLocation();
  const tab = loc.query.get('tab') === 'settings' ? 'settings' : loc.query.get('tab') === 'suppressed' ? 'suppressed' : 'inbox';
  return (
    <div>
      <PageHead title="Сповіщення" />
      <Tabs label="Сповіщення" tabs={[{ id: 'inbox', label: 'Вхідні' }, { id: 'suppressed', label: 'Не надіслані' }, { id: 'settings', label: 'Налаштування' }]} active={tab} onChange={(t) => setQuery('tab', t === 'inbox' ? null : t)} />
      <TabPanel id={tab}>
        {tab === 'inbox' && <Inbox filter="all" />}
        {tab === 'suppressed' && <Inbox filter="suppressed" />}
        {tab === 'settings' && <SettingsForm />}
      </TabPanel>
    </div>
  );
}

function Inbox({ filter }: { filter: 'all' | 'suppressed' }) {
  const { data, loading, error, reload } = useApi<{ items: any[]; unread: number; upcoming: any[] }>(`/api/v1/notifications?filter=${filter}&limit=100`);
  const act = async (id: string, action: string, body?: unknown, msg?: string) => {
    try {
      await post(`/api/v1/notifications/${id}/${action}`, body ?? {});
      if (msg) toast(msg);
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  if (loading) return <Spinner />;
  return (
    <div>
      <ErrorBox error={error} onRetry={reload} />
      {filter === 'suppressed' && <Alert tone="info">Тут — нагадування, які не надійшли через ваші налаштування. Події при цьому лишаються в агрокалендарі.</Alert>}
      {filter === 'all' && data && data.unread > 0 && <div class="row end"><Button small onClick={async () => { await post('/api/v1/notifications/read-all'); reload(); }}>Позначити всі прочитаними</Button></div>}
      {!data?.items.length ? <Empty icon="bell">{filter === 'suppressed' ? 'Немає вимкнених нагадувань.' : 'Сповіщень поки немає.'}</Empty> : (
        <Card title={filter === 'suppressed' ? 'Не надіслані' : `Вхідні${data.unread ? ` · непрочитаних ${data.unread}` : ''}`} id="inbox">
          <ul class="list">
            {data.items.map((n) => (
              <li class={`notification ${n.status === 'sent' ? 'unread' : ''}`}>
                <Icon name={n.is_critical ? 'alert' : n.category === 'weather' ? 'thermometer' : n.category === 'learning' ? 'book' : 'bell'} />
                <div class="grow">
                  <div class="title"><strong>{n.title}</strong></div>
                  {n.body && <div style="white-space:pre-line">{n.body}</div>}
                  <div class="small muted">
                    {categoryTitle(n.category)} · {fmtRelative(n.delivered_at ?? n.fire_at)}
                    {n.status === 'suppressed' && n.suppressed_reason ? ` · не надіслано: ${SUPPRESS_REASON_TEXT[n.suppressed_reason] ?? n.suppressed_reason}` : ''}
                    {n.suppressed_reason === 'in_digest' ? ' · у денному дайджесті' : ''}
                  </div>
                  {filter === 'all' && (
                    <div class="actions">
                      {n.link && <a class="btn small" href={n.link} onClick={() => n.status === 'sent' && void post(`/api/v1/notifications/${n.id}/read`)}>Відкрити</a>}
                      {n.type !== 'digest' && <Button small onClick={() => act(n.id, 'snooze', { days: 1 }, 'Відкладено на 1 день')}>Відкласти на день</Button>}
                      {n.type !== 'digest' && <Button small onClick={() => act(n.id, 'snooze', { days: 7 }, 'Відкладено на тиждень')}>На тиждень</Button>}
                      {n.event_id && <Button small icon="check" onClick={() => act(n.id, 'done', {}, 'Позначено виконаним')}>Виконано</Button>}
                      {n.type !== 'digest' && <Button small variant="ghost" onClick={() => act(n.id, 'mute', { scope: 'category' }, `Категорію «${categoryTitle(n.category)}» вимкнено`)}>Вимкнути такі сповіщення</Button>}
                      {n.field_id && n.type !== 'digest' && <Button small variant="ghost" onClick={() => act(n.id, 'mute', { scope: 'field' }, 'Сповіщення для цього поля вимкнено')}>Не сповіщати про це поле</Button>}
                      {n.status === 'sent' && <Button small variant="ghost" onClick={() => act(n.id, 'read')}>Прочитано</Button>}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {filter === 'all' && data?.upcoming?.length ? (
        <Card title="Заплановані нагадування" id="upcoming">
          <ul class="list">{data.upcoming.map((u) => <li style="padding:8px 0">{u.title} <span class="small muted">— {fmtDateTime(u.fire_at)}</span></li>)}</ul>
        </Card>
      ) : null}
    </div>
  );
}

function SettingsForm() {
  const { data, loading, error, reload } = useApi<{ settings: NotificationSettings; version: number; channel_availability: Record<string, boolean>; permission_prompted_at: string | null }>('/api/v1/me/notification-settings');
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const [s, setS] = useState<NotificationSettings | null>(null);
  const [busy, setBusy] = useState(false);
  if (loading) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const cur = s ?? data.settings;
  const set = (patch: Partial<NotificationSettings>) => setS({ ...cur, ...patch });
  const save = async () => {
    setBusy(true);
    try {
      await put('/api/v1/me/notification-settings', { version: data.version, settings: cur });
      toast('Налаштування збережено. Вони діють на всіх ваших пристроях.');
      setS(null);
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <Card title="Усі сповіщення" id="master">
        <Checkbox checked={cur.allEnabled} onChange={(v) => set({ allEnabled: v })} label={<strong>Головний перемикач: {cur.allEnabled ? 'увімкнено' : 'вимкнено'}</strong>}
          hint="Вимикає все одним дотиком — і в застосунку, і з сервера (push, email, Telegram). Події лишаються в агрокалендарі." />
      </Card>
      <fieldset disabled={!cur.allEnabled} style="border:0;padding:0;margin:0">
        <Card title="Категорії" id="cats">
          {CATEGORIES.map((c) => (
            <Checkbox checked={cur.categories[c.id]} onChange={(v) => set({ categories: { ...cur.categories, [c.id]: v } })} label={c.title} hint={`${c.description}${c.defaultOn ? '' : ' (за замовчуванням вимкнено)'}`} />
          ))}
        </Card>
        <Card title="Поля" id="fields-mute">
          <p class="hint muted">Вимкніть нагадування для окремих полів («не сповіщати про поле №5»).</p>
          {(fields.data?.items ?? []).map((f) => (
            <Checkbox checked={!cur.mutedFieldIds.includes(f.id)} onChange={(v) => set({ mutedFieldIds: v ? cur.mutedFieldIds.filter((x) => x !== f.id) : [...cur.mutedFieldIds, f.id] })} label={f.name} />
          ))}
        </Card>
        <Card title="Тихі години" id="quiet">
          <div class="inline-fields">
            <TextInput label="З" type="time" value={cur.quietFrom ?? ''} onInput={(v) => set({ quietFrom: v || null })} />
            <TextInput label="До" type="time" value={cur.quietTo ?? ''} onInput={(v) => set({ quietTo: v || null })} />
          </div>
          <Checkbox checked={cur.criticalBypassQuiet} onChange={(v) => set({ criticalBypassQuiet: v })} label="Критичні погодні попередження (заморозок) можуть надходити в тихі години" />
        </Card>
        <Card title="Канали" id="channels">
          <Checkbox checked disabled onChange={() => undefined} label="У застосунку" hint="Завжди: центр сповіщень." />
          <Checkbox checked={cur.channels.push} disabled={!data.channel_availability.push} onChange={(v) => set({ channels: { ...cur.channels, push: v } })} label="Push у браузері" hint={data.channel_availability.push ? 'Потрібен дозвіл браузера на цьому пристрої.' : 'Не налаштовано на сервері.'} />
          <Checkbox checked={cur.channels.email} disabled={!data.channel_availability.email} onChange={(v) => set({ channels: { ...cur.channels, email: v } })} label="Email" hint={data.channel_availability.email ? 'Кожен лист має посилання «відписатися».' : 'Не налаштовано на сервері.'} />
          <Checkbox checked={cur.channels.telegram} disabled={!data.channel_availability.telegram} onChange={(v) => set({ channels: { ...cur.channels, telegram: v } })} label="Telegram-бот (за бажанням)" hint={data.channel_availability.telegram ? 'Потрібно під’єднати чат нижче.' : 'Не налаштовано на сервері.'} />
          {channelControls.map((C) => <C settings={cur} availability={data.channel_availability} onChange={setS} reload={() => { setS(null); reload(); }} />)}
        </Card>
        <Card title="Ліміт і дайджест" id="limit">
          <Select label="Некритичних сповіщень на день" value={String(cur.dailyLimit)} onChange={(v) => set({ dailyLimit: Number(v) })} options={[1, 2, 3, 5, 8, 10].map((n) => ({ value: String(n), label: String(n) }))} />
          <Checkbox checked={cur.digestEnabled} onChange={(v) => set({ digestEnabled: v })} label="Решту об’єднувати в денний дайджест" />
          <TextInput label="Час дайджесту" type="time" value={cur.digestTime} onInput={(v) => set({ digestTime: v })} />
        </Card>
      </fieldset>
      <div class="row end" style="position:sticky;bottom:calc(var(--nav-h) + 8px)">
        {s && <Button onClick={() => setS(null)}>Скасувати зміни</Button>}
        <Button variant="primary" busy={busy} disabled={!s} onClick={save}>Зберегти налаштування</Button>
      </div>
      <p class="small muted">Викладач не може примусово ввімкнути вам сповіщення — він лише позначає завдання обов’язковими; вони видно в застосунку.</p>
    </div>
  );
}

/** Картка «Увімкнути сповіщення» — показується після першого зафіксованого посіву, а не при першому запуску. */
export function NotificationPermissionCard() {
  const [state, setState] = useState<string | null>(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  const [busy, setBusy] = useState(false);
  if (state === 'granted' || state === 'unsupported') return null;
  const ask = async () => {
    setBusy(true);
    try {
      void post('/api/v1/me/notification-permission').catch(() => undefined);
      const r = permissionHandlers.request ? await permissionHandlers.request() : await Notification.requestPermission();
      setState(r);
      if (r === 'granted') toast('Сповіщення ввімкнено на цьому пристрої');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Нагадування про сходи, огляди й збір" id="perm">
      <p>RODIVA може нагадати про контроль сходів, планові огляди та наближення вікна збору цього поля. Будь-яке нагадування можна вимкнути в налаштуваннях.</p>
      {state === 'denied' ? <p class="warn-text">Сповіщення заборонено в браузері — увімкніть їх у налаштуваннях сайту. У застосунку нагадування все одно видно.</p> : (
        <div class="row">
          <Button variant="primary" icon="bell" busy={busy} onClick={ask}>Дозволити сповіщення</Button>
          <Button variant="ghost" onClick={() => { setState('granted'); void post('/api/v1/me/notification-permission').catch(() => undefined); }}>Не зараз</Button>
        </div>
      )}
      <Badge tone="info">Дозвіл запитується лише тепер — коли зрозуміло, навіщо</Badge>
    </Card>
  );
}
