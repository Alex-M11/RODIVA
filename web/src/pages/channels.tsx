// Канали сповіщень на клієнті (ТЗ §31.3–31.4): push на цьому пристрої, Telegram-бот, тестові
// повідомлення, сторінка відписки з листа, статистика доставки для адміністратора.
import { useEffect, useState } from 'preact/hooks';
import { del, errorMessage, post, useApi } from '../lib/api.js';
import { useLocation } from '../lib/router.js';
import { currentProfile } from '../lib/session.js';
import { fmtDateTime } from '../lib/format.js';
import { disablePush, enablePush, endpointFingerprint, currentSubscription, pushState, type PushState } from '../lib/push.js';
import { Alert, Badge, Button, Card, ErrorBox, Spinner, toast } from '../components/ui.js';
import type { NotificationSettings } from '../../../shared/src/notifications.js';
import { PublicFrame } from './info.js';

type ControlProps = { settings: NotificationSettings; availability: Record<string, boolean>; onChange: (s: NotificationSettings) => void; reload: () => void };

async function sendTest(channel: 'push' | 'email' | 'telegram'): Promise<void> {
  try {
    const r = await post<{ status: string; message: string }>('/api/v1/me/channels/test', { channel });
    toast(r.message, r.status === 'sent' || r.status === 'retry' ? 'info' : 'error');
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

const PUSH_TEXT: Record<PushState, string> = {
  unsupported: 'Цей браузер не підтримує push-сповіщення. На iPhone додайте RODIVA на головний екран (Поділитися → «На початковий екран») і відкрийте звідти.',
  denied: 'Сповіщення для сайту заборонені в налаштуваннях браузера. Дозвольте їх там (значок замка біля адреси), потім поверніться сюди.',
  'server-off': 'Push-сповіщення на сервері не налаштовано — нагадування видно в застосунку.',
  default: 'На цьому пристрої push ще не ввімкнено.',
  off: 'На цьому пристрої push не ввімкнено.',
  on: 'Цей пристрій отримує push-сповіщення.'
};

export function PushControl({ availability, reload }: ControlProps) {
  const [state, setState] = useState<PushState | null>(null);
  const [mine, setMine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const devices = useApi<{ items: Array<{ id: string; label: string; service: string; fingerprint: string; created_at: string; last_seen_at: string; failures: number }> }>('/api/v1/me/devices');
  const refresh = async () => {
    setState(await pushState(Boolean(availability.push)));
    const sub = await currentSubscription().catch(() => null);
    setMine(sub ? await endpointFingerprint(sub.endpoint) : null);
    devices.reload();
  };
  useEffect(() => {
    void refresh();
  }, [availability.push]);
  if (!state) return null;
  const on = async () => {
    setBusy(true);
    try {
      const r = await enablePush();
      if (r === 'granted') {
        toast('Push увімкнено на цьому пристрої');
        reload();
      } else if (r === 'denied') toast('Браузер заборонив сповіщення', 'error');
      await refresh();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const off = async () => {
    setBusy(true);
    try {
      await disablePush();
      toast('Push на цьому пристрої вимкнено');
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: string) => {
    try {
      await del(`/api/v1/me/devices/${id}`);
      await refresh();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const items = devices.data?.items ?? [];
  return (
    <div class="channel-control" id="push-control">
      <h3>Push на пристроях</h3>
      <p class={state === 'denied' ? 'warn-text' : 'muted'}>{PUSH_TEXT[state]}</p>
      <div class="row">
        {(state === 'default' || state === 'off') && <Button variant="primary" icon="bell" busy={busy} onClick={on}>Увімкнути на цьому пристрої</Button>}
        {state === 'on' && <Button busy={busy} onClick={off}>Вимкнути на цьому пристрої</Button>}
        {state === 'on' && <Button onClick={() => sendTest('push')}>Надіслати тестове</Button>}
      </div>
      {items.length > 0 && (
        <ul class="list" aria-label="Пристрої з push">
          {items.map((d) => (
            <li class="row between" style="padding:6px 0">
              <span>
                {d.label} {d.fingerprint === mine && <Badge tone="ok">цей пристрій</Badge>}
                <span class="small muted"> · з {fmtDateTime(d.created_at)}{d.failures ? ` · помилок доставки: ${d.failures}` : ''}</span>
              </span>
              {d.fingerprint !== mine && <Button small variant="ghost" onClick={() => remove(d.id)} aria-label={`Вимкнути push на пристрої ${d.label}`}>Вимкнути</Button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface TgStatus {
  available: boolean;
  linked: boolean;
  username: string | null;
  linked_at: string | null;
  bot_username: string | null;
}

export function TelegramControl({ availability, reload }: ControlProps) {
  const st = useApi<TgStatus>(availability.telegram ? '/api/v1/me/telegram' : null);
  const [link, setLink] = useState<{ deep_link: string; command: string; bot_username: string; expires_at: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // поки показано код — перевіряємо, чи користувач натиснув Start у боті
  useEffect(() => {
    if (!link) return;
    const until = new Date(link.expires_at).getTime();
    const t = setInterval(async () => {
      if (Date.now() > until) {
        setLink(null);
        clearInterval(t);
        return;
      }
      const s = await fetch('/api/v1/me/telegram', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => null);
      if (s?.linked) {
        clearInterval(t);
        setLink(null);
        toast('Telegram під’єднано');
        st.reload();
        reload();
      }
    }, 3000);
    return () => clearInterval(t);
  }, [link]);
  if (!availability.telegram) return null;
  if (st.loading) return <Spinner />;
  if (!st.data) return <ErrorBox error={st.error} onRetry={st.reload} />;
  const start = async () => {
    setBusy(true);
    try {
      setLink(await post('/api/v1/me/telegram/link'));
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const unlink = async () => {
    setBusy(true);
    try {
      await del('/api/v1/me/telegram');
      toast('Telegram відключено');
      st.reload();
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="channel-control" id="telegram-control">
      <h3>Telegram</h3>
      {st.data.linked ? (
        <>
          <p>Під’єднано{st.data.username ? <> як <strong>@{st.data.username}</strong></> : ''}{st.data.linked_at ? ` · ${fmtDateTime(st.data.linked_at)}` : ''}. У повідомленнях бота є кнопки «Відкласти», «Виконано», «Вимкнути такі».</p>
          <div class="row">
            <Button onClick={() => sendTest('telegram')}>Надіслати тестове</Button>
            <Button variant="ghost" busy={busy} onClick={unlink}>Відключити Telegram</Button>
          </div>
        </>
      ) : link ? (
        <Alert tone="info" title="Підтвердьте в Telegram">
          <p>Відкрийте бота й натисніть «Start» — код діє до {fmtDateTime(link.expires_at)}.</p>
          <p><a class="btn primary" href={link.deep_link} target="_blank" rel="noopener noreferrer">Відкрити @{link.bot_username}</a></p>
          <p class="small">Якщо Telegram на іншому пристрої — знайдіть @{link.bot_username} і надішліть: <code>{link.command}</code></p>
          <p class="small muted" role="status" aria-live="polite">Чекаємо на підтвердження…</p>
        </Alert>
      ) : (
        <>
          <p class="muted">Нагадування в Telegram — лише за вашим бажанням. Відключитися можна тут або командою /stop у боті.</p>
          <Button busy={busy} onClick={start}>Під’єднати Telegram</Button>
        </>
      )}
    </div>
  );
}

export function EmailControl({ availability, settings }: ControlProps) {
  if (!availability.email) return null;
  const email = currentProfile()?.user.email;
  return (
    <div class="channel-control" id="email-control">
      <h3>Email</h3>
      <p class="muted">Листи надходять на <strong>{email}</strong>{settings.channels.email ? '' : ' (канал зараз вимкнено)'}. Відписатися можна посиланням у кожному листі.</p>
      <Button onClick={() => sendTest('email')}>Надіслати тестовий лист</Button>
    </div>
  );
}

/** Сторінка за посиланням «вимкнути такі сповіщення» з листа — працює без входу. */
export function UnsubscribePage() {
  const loc = useLocation();
  const token = loc.query.get('token') ?? '';
  const info = useApi<{ email: string; scope: 'email' | 'category'; category: { id: string; title: string } | null; already: boolean }>(token ? `/api/v1/hooks/unsubscribe/info?token=${encodeURIComponent(token)}` : null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    try {
      const r = await post<{ message: string }>(`/api/v1/hooks/unsubscribe?token=${encodeURIComponent(token)}`);
      setDone(r.message);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const what = info.data?.scope === 'category' ? `сповіщення категорії «${info.data.category?.title}»` : 'усі email-сповіщення';
  return (
    <PublicFrame title="Відписка від сповіщень">
      {!token ? <Alert tone="warn">Посилання неповне. Скопіюйте його з листа повністю або змініть налаштування після входу.</Alert>
        : info.loading ? <Spinner />
        : !info.data ? <ErrorBox error={info.error} />
        : done ? <Alert tone="ok" title="Готово">{done}</Alert>
        : info.data.already ? <Alert tone="ok">Для {info.data.email} {what} вже вимкнено.</Alert>
        : (
          <Card title={`Вимкнути ${what}?`} id="unsub">
            <p>Адреса: <strong>{info.data.email}</strong>. Нагадування й далі видно в застосунку; ввімкнути знову можна в налаштуваннях сповіщень.</p>
            <Button variant="primary" busy={busy} onClick={confirm}>Так, вимкнути</Button>
          </Card>
        )}
    </PublicFrame>
  );
}

const STATUS_TEXT: Record<string, string> = { queued: 'у черзі', sent: 'доставлено', failed: 'помилка', gave_up: 'вичерпано спроби', skipped: 'пропущено' };
const CHANNEL_TEXT: Record<string, string> = { push: 'Push', email: 'Email', telegram: 'Telegram' };

export function AdminDeliveriesTab() {
  const { data, loading, error, reload } = useApi<any>('/api/v1/admin/deliveries');
  if (loading) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  return (
    <div class="grid-2">
      <Card title="Канали" id="deliv-config">
        <ul class="list">
          {(['push', 'email', 'telegram'] as const).map((c) => (
            <li style="padding:6px 0">{CHANNEL_TEXT[c]}: {data.configured[c] ? <Badge tone="ok">налаштовано</Badge> : <Badge>вимкнено</Badge>}{c === 'telegram' && data.configured[c] ? <span class="small muted"> · режим {data.configured.telegram_mode}</span> : null}</li>
          ))}
        </ul>
        <p class="small muted">Пристроїв з push: {data.push_devices} · під’єднаних Telegram: {data.telegram_links}. Ключі й адреси задаються в .env (див. docs/OPERATIONS.md).</p>
      </Card>
      <Card title="Доставка за 7 днів" id="deliv-stats">
        {!data.last_7_days.length ? <p class="muted">Ще нічого не надсилалося.</p> : (
          <div class="table-wrap"><table>
            <caption class="sr-only">Кількість доставок за каналом і статусом</caption>
            <thead><tr><th scope="col">Канал</th><th scope="col">Статус</th><th scope="col">Кількість</th></tr></thead>
            <tbody>{data.last_7_days.map((r: any) => <tr><td>{CHANNEL_TEXT[r.channel]}</td><td>{STATUS_TEXT[r.status] ?? r.status}</td><td>{r.n}</td></tr>)}</tbody>
          </table></div>
        )}
      </Card>
      <Card title="Останні помилки" id="deliv-errors">
        {!data.recent_errors.length ? <p class="muted">Помилок немає.</p> : (
          <ul class="list">{data.recent_errors.map((e: any) => <li style="padding:6px 0"><strong>{CHANNEL_TEXT[e.channel]}</strong> · {STATUS_TEXT[e.status]} · спроб {e.attempts} · {fmtDateTime(e.created_at)}<div class="small muted">{e.last_error}</div></li>)}</ul>
        )}
      </Card>
    </div>
  );
}
