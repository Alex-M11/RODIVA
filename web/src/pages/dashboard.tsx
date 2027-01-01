// Головна (ТЗ §4, §5.1): огляд сезону, погода, потрібні дії, останні події, сповіщення, статус синхронізації.
import { useEffect } from 'preact/hooks';
import { prefetch, useApi } from '../lib/api.js';
import { currentProfile, isStaffRole } from '../lib/session.js';
import { useStore } from '../lib/store.js';
import { syncStore } from '../lib/sync.js';
import { fmtDate, fmtHa, fmtRange, fmtRelative } from '../lib/format.js';
import { Alert, Badge, Card, Empty, ErrorBox, LinkButton, PageHead, Spinner, StaleNote } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { EVENT_TYPE_TEXT } from '../../../shared/src/agrocalendar.js';
import { todayIso } from '../../../shared/src/dates.js';
import { dashboardWidgets } from './dashboard-widgets.js';
import { GettingStarted } from './getting-started.js';
import { TodayCard } from './today.js';

/** «1 спостереження чекає», «3 спостереження чекають», «5 спостережень чекають» */
function waitingText(n: number): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return 'спостереження чекає';
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return 'спостереження чекають';
  return 'спостережень чекають';
}

export function DashboardPage() {
  const profile = currentProfile()!;
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const upcoming = useApi<{ items: any[]; today: string }>('/api/v1/calendar/upcoming?days=21');
  const notes = useApi<{ items: any[]; unread: number }>('/api/v1/notifications?limit=5');
  const queue = useApi<{ items: any[] }>(isStaffRole() ? '/api/v1/observations/review-queue?limit=50' : null);
  const sync = useStore(syncStore);

  // Попереднє збереження даних для роботи в полі без мережі
  useEffect(() => {
    if (!fields.data || fields.stale) return;
    const urls = ['/api/v1/reference/crops', '/api/v1/calculators', '/api/v1/me/notification-settings', '/api/v1/guide'];
    for (const f of fields.data.items.slice(0, 15)) {
      urls.push(`/api/v1/fields/${f.id}`, `/api/v1/fields/${f.id}/observations`);
      if (f.current_cycle) urls.push(`/api/v1/cycles/${f.current_cycle.id}`, `/api/v1/crop-cycles/${f.current_cycle.id}/calendar`);
    }
    for (const farm of profile.farms.slice(0, 3)) urls.push(`/api/v1/farms/${farm.id}/lots?category=seed`, `/api/v1/farms/${farm.id}/machinery`);
    void prefetch(urls);
  }, [fields.data]);

  const today = todayIso();
  const items = upcoming.data?.items ?? [];
  const overdue = items.filter((e) => e.planned_to < today);
  const next = items.filter((e) => e.planned_to >= today);
  const f = fields.data?.items ?? [];
  const sown = f.filter((x) => x.current_cycle?.status === 'sown');
  const totalArea = f.reduce((s, x) => s + Number(x.area_ha), 0);

  return (
    <div>
      <PageHead title={`Вітаємо, ${profile.user.display_name.split(' ')[0]}!`} actions={<LinkButton href="/observations/new" variant="primary" icon="plus">Нове спостереження</LinkButton>}>
        <p class="muted">{profile.user.role_text}{profile.groups.length ? ` · ${profile.groups.map((g) => g.name).join(', ')}` : ''}</p>
      </PageHead>

      {(sync.pending > 0 || sync.conflict > 0 || sync.failed > 0) && (
        <Alert tone={sync.conflict || sync.failed ? 'danger' : 'warn'} title="Синхронізація">
          <p>
            {sync.pending > 0 && `${sync.pending} записів чекають відправки. `}
            {sync.conflict > 0 && `${sync.conflict} — конфлікт версій. `}
            {sync.failed > 0 && `${sync.failed} — відхилено сервером. `}
            <a href="/sync">Переглянути</a>
          </p>
        </Alert>
      )}

      <GettingStarted fields={fields.loading && !fields.data ? null : f.length} />
      <TodayCard fields={fields.loading && !fields.data ? null : f} />

      <div class="grid-3">
        <Card title="Огляд сезону" id="season">
          {fields.loading ? <Spinner /> : (
            <div class="grid-2" style="gap:12px">
              <div class="stat"><span class="value">{f.length}</span><span class="label">полів · {fmtHa(totalArea)}</span></div>
              <div class="stat"><span class="value">{sown.length}</span><span class="label">посіяно</span></div>
            </div>
          )}
          <StaleNote stale={fields.stale} at={fields.at} />
          <p style="margin-top:12px"><a href="/fields">Усі поля →</a></p>
        </Card>
        {dashboardWidgets.map((W) => <W />)}
        <Card title="Сповіщення" id="notes" actions={<a href="/notifications" class="small">Усі</a>}>
          {notes.loading ? <Spinner /> : notes.data?.items.length ? (
            <ul class="list">
              {notes.data.items.slice(0, 3).map((n) => (
                <li><a class="row-link" href={n.link ?? '/notifications'}><span class="grow"><span class="title">{n.title}</span><br /><span class="small muted">{fmtRelative(n.delivered_at ?? n.fire_at)}</span></span></a></li>
              ))}
            </ul>
          ) : <p class="muted">Нових сповіщень немає.</p>}
        </Card>
      </div>

      <Card title="Потрібні дії" id="todo" actions={<a href="/calendar" class="small">Агрокалендар</a>}>
        <ErrorBox error={upcoming.error} onRetry={upcoming.reload} />
        {upcoming.loading ? <Spinner /> : !items.length ? (
          <Empty icon="calendar">Найближчих робіт немає. Події з’являться після фіксації посіву.</Empty>
        ) : (
          <ul class="list">
            {[...overdue, ...next].slice(0, 10).map((e) => (
              <li>
                <a class="row-link" href={`/fields/${e.field_id}?tab=calendar`}>
                  <Icon name={e.type.startsWith('harvest') ? 'sprout' : e.type === 'emergence_check' ? 'eye' : 'calendar'} />
                  <span class="grow">
                    <span class="title">{e.title}</span>
                    <br />
                    <span class="small muted">{e.planned_from === e.planned_to ? fmtDate(e.planned_from) : fmtRange(e.planned_from, e.planned_to)} · {EVENT_TYPE_TEXT[e.type as keyof typeof EVENT_TYPE_TEXT] ?? e.type}</span>
                  </span>
                  {e.planned_to < today ? <Badge tone="warn">прострочено</Badge> : e.is_forecast ? <Badge tone="forecast">прогноз</Badge> : null}
                </a>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {isStaffRole() && (
        <Card title="Записи на перевірку" id="review" actions={<a href="/review" class="small">Черга перевірки</a>}>
          {queue.loading ? <Spinner /> : queue.data?.items.length ? (
            <p><strong>{queue.data.items.length}</strong> {waitingText(queue.data.items.length)} на підтвердження агрономом або викладачем.</p>
          ) : <p class="muted">Черга порожня.</p>}
        </Card>
      )}

      <Card title="Поля з посівами" id="fields-sown">
        {fields.loading ? <Spinner /> : !sown.length ? <p class="muted">Посівів ще немає.</p> : (
          <ul class="list">
            {sown.map((x) => (
              <li>
                <a class="row-link" href={`/fields/${x.id}`}>
                  <Icon name="leaf" />
                  <span class="grow">
                    <span class="title">{x.name}</span> — {x.current_cycle.crop_name}
                    <br />
                    <span class="small muted">
                      Посів {fmtDate(x.current_cycle.sowing_date)}
                      {x.current_cycle.harvest_from ? ` · збір орієнтовно ${fmtRange(x.current_cycle.harvest_from, x.current_cycle.harvest_to)}` : ' · вікно збору не розраховано'}
                    </span>
                  </span>
                  {x.current_cycle.harvest_from && <Badge tone="forecast">прогноз</Badge>}
                </a>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
