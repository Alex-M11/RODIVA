// Каркас застосунку: шапка зі статусом синхронізації, бічна/нижня навігація, маршрути за роллю.
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { setMfaHandler, setUnauthorizedHandler, useApi } from './lib/api.js';
import { match, navigate, useLocation } from './lib/router.js';
import { dropSession, loadSession, session, setLogoutConfirm, type Profile } from './lib/session.js';
import { useStore } from './lib/store.js';
import { Icon, Logo, type IconName } from './components/icons.js';
import { SyncStatus } from './components/sync-status.js';
import { Alert, askConfirm, Spinner, Toasts } from './components/ui.js';
import { DEFAULT_ADMIN_EMAIL } from '../../shared/src/domain.js';
import { ROUTES, PUBLIC_ROUTES, type RouteDef } from './routes.js';
import { MfaSetupRequiredPage, MfaVerifyPage } from './pages/mfa.js';
import { ChangeDefaultPasswordPage } from './pages/settings.js';

interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  roles?: Profile['user']['role'][];
  group?: string;
  match?: string[];
}

export const NAV: NavItem[] = [
  { href: '/', label: 'Головна', icon: 'home' },
  { href: '/fields', label: 'Поля', icon: 'map', match: ['/fields', '/cycles', '/plans', '/observations'] },
  { href: '/calendar', label: 'Агрокалендар', icon: 'calendar' },
  { href: '/notifications', label: 'Сповіщення', icon: 'bell' },
  { href: '/scanner', label: 'ШІ-сканер', icon: 'scan', group: 'Поле' },
  { href: '/identifier', label: 'Визначник', icon: 'book', group: 'Поле' },
  { href: '/consultant', label: 'ШІ-консультант', icon: 'chat', group: 'Поле' },
  { href: '/review', label: 'Перевірка записів', icon: 'check', roles: ['agronomist', 'teacher', 'admin', 'manager'], group: 'Поле' },
  { href: '/learning', label: 'Навчання', icon: 'book', group: 'Навчання', match: ['/learning', '/courses', '/assignments', '/tasks'] },
  { href: '/groups', label: 'Групи', icon: 'users', group: 'Навчання' },
  { href: '/calculators', label: 'Калькулятори', icon: 'calculator', group: 'Інструменти' },
  { href: '/registry', label: 'Захист рослин', icon: 'shield', group: 'Господарство', match: ['/registry', '/ipm'] },
  { href: '/machinery', label: 'Техніка', icon: 'tractor', group: 'Господарство' },
  { href: '/inventory', label: 'Склад', icon: 'box', group: 'Господарство' },
  { href: '/reports', label: 'Звіти', icon: 'report', group: 'Аналітика' },
  { href: '/satellite', label: 'Супутник', icon: 'satellite', group: 'Аналітика' },
  { href: '/reference', label: 'Довідники', icon: 'book', roles: ['teacher', 'agronomist', 'admin'], group: 'Система' },
  { href: '/admin', label: 'Адміністрування', icon: 'shield', roles: ['admin'], group: 'Система' },
  { href: '/settings', label: 'Налаштування', icon: 'settings', group: 'Система' },
  { href: '/accessibility', label: 'Доступність', icon: 'accessibility', group: 'Система' }
];

function isActive(item: NavItem, path: string): boolean {
  if (item.href === '/') return path === '/';
  const prefixes = item.match ?? [item.href];
  return prefixes.some((p) => path === p || path.startsWith(p + '/'));
}

function visible(item: NavItem, role: Profile['user']['role']): boolean {
  return !item.roles || item.roles.includes(role);
}

function SideNav({ path, role }: { path: string; role: Profile['user']['role'] }) {
  let lastGroup: string | undefined;
  return (
    <nav class="sidenav" aria-label="Головне меню">
      {NAV.filter((i) => visible(i, role)).map((i) => {
        const header = i.group && i.group !== lastGroup ? <div class="nav-group" aria-hidden="true">{i.group}</div> : null;
        lastGroup = i.group ?? lastGroup;
        return (
          <>
            {header}
            <a href={i.href} aria-current={isActive(i, path) ? 'page' : undefined}>
              <Icon name={i.icon} />
              {i.label}
            </a>
          </>
        );
      })}
    </nav>
  );
}

function BottomNav({ path, unread }: { path: string; unread: number }) {
  const items: Array<{ href: string; label: string; icon: IconName; active: boolean; count?: number }> = [
    { href: '/', label: 'Головна', icon: 'home', active: path === '/' },
    { href: '/fields', label: 'Поля', icon: 'map', active: ['/fields', '/cycles', '/plans'].some((p) => path.startsWith(p)) },
    { href: '/observations/new', label: 'Записати', icon: 'plus', active: path === '/observations/new' },
    { href: '/notifications', label: 'Сповіщення', count: unread, icon: 'bell', active: path.startsWith('/notifications') },
    { href: '/more', label: 'Ще', icon: 'menu', active: !['/', '/fields', '/observations/new', '/notifications'].some((p) => (p === '/' ? path === '/' : path.startsWith(p))) && !path.startsWith('/cycles') && !path.startsWith('/plans') }
  ];
  return (
    <nav class="bottomnav" aria-label="Швидка навігація">
      {items.map((i) => (
        <a href={i.href} aria-current={i.active ? 'page' : undefined} aria-label={i.count ? `${i.label} (${i.count})` : undefined}>
          <Icon name={i.icon} />
          {i.count ? <span class="nav-count" aria-hidden="true">{i.count > 99 ? '99+' : i.count}</span> : null}
          <span>{i.label}</span>
        </a>
      ))}
    </nav>
  );
}

function resolve(routes: RouteDef[], path: string): { def: RouteDef; params: Record<string, string> } | null {
  for (const def of routes) {
    const params = match(def.path, path);
    if (params) return { def, params };
  }
  return null;
}

function NotFound() {
  return (
    <div class="narrow">
      <h1 id="page-title" tabIndex={-1}>Сторінку не знайдено</h1>
      <p>Можливо, посилання застаріло або у вас немає доступу до цього об’єкта.</p>
      <a class="btn primary" href="/">На головну</a>
    </div>
  );
}

function Forbidden() {
  return (
    <div class="narrow">
      <h1 id="page-title" tabIndex={-1}>Недостатньо прав</h1>
      <p>Цей розділ доступний іншим ролям.</p>
      <a class="btn" href="/">На головну</a>
    </div>
  );
}

function useRouteFocus(path: string) {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // після переходу фокус — на заголовок сторінки (оголошення для програм зчитування)
    const t = setTimeout(() => {
      const h = document.getElementById('page-title');
      if (h) (h as HTMLElement).focus({ preventScroll: true });
    }, 50);
    return () => clearTimeout(t);
  }, [path]);
}

/** Адміністратор одразу бачить нові запити на доступ — на будь-якій сторінці, без пошуку в меню. */
function AccessRequestsNotice({ path }: { path: string }) {
  const { data, reload } = useApi<{ items: Array<{ display_name: string; email: string }> }>('/api/v1/admin/access-requests', [path]);
  useEffect(() => {
    const t = setInterval(reload, 30_000);
    return () => clearInterval(t);
  }, []);
  const items = data?.items ?? [];
  const onQueue = path === '/admin' && new URLSearchParams(location.search || location.hash.split('?')[1] || '').get('tab') === 'users';
  if (!items.length || onQueue) return null;
  const names = items.slice(0, 3).map((r) => `${r.display_name} (${r.email})`).join(', ');
  return (
    <Alert tone="warn" icon="users" title={`Нові запити на доступ: ${items.length}`}>
      <p>{names}{items.length > 3 ? ` та ще ${items.length - 3}` : ''} — чекають, поки ви призначите роль.</p>
      <p><a class="btn primary small" href="/admin?tab=users#access-requests">Переглянути й призначити ролі</a></p>
    </Alert>
  );
}

function Shell({ profile, children, path, offline }: { profile: Profile; children: ComponentChildren; path: string; offline?: boolean }) {
  const counts = useApi<{ unread: number }>('/api/v1/notifications?limit=1', [path]);
  const unread = counts.data?.unread ?? 0;
  return (
    <div class="app">
      <a class="skip-link" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Перейти до основного вмісту</a>
      <header class="topbar">
        <a href="/" class="brand" aria-label="RODIVA — на головну">
          <Logo />
          <span>RODIVA</span>
        </a>
        <span class="spacer" />
        <SyncStatus />
        <a href="/notifications" class="btn ghost icon-btn" aria-label={unread ? `Сповіщення: ${unread} непрочитаних` : 'Сповіщення'}>
          <Icon name="bell" />
          {unread > 0 && <span class="badge info" aria-hidden="true">{unread}</span>}
        </a>
        <a href="/settings" class="btn ghost icon-btn" aria-label={`Профіль: ${profile.user.display_name} (${profile.user.role_text})`}>
          <Icon name="settings" />
        </a>
      </header>
      {offline && (
        <div class="alert warn" role="status" style="margin:0;border-radius:0;border-width:0 0 1.5px">
          <Icon name="cloudOff" />
          <div>Немає мережі — працюєте з даними, збереженими на пристрої. Нові записи потраплять у чергу.</div>
        </div>
      )}
      <div class="layout">
        <SideNav path={path} role={profile.user.role} />
        <main id="main" tabIndex={-1}>
          <div class="container">
            {profile.user.password_default && path !== '/settings' && (profile.user.email === DEFAULT_ADMIN_EMAIL ? (
              <Alert tone="warn" title="Ви входите зі стандартним паролем">
                <p>Пароль <code>Pole-2026-ADMIN</code> відомий усім, хто читав інструкцію RODIVA. <a href="/settings#password">Змініть пароль</a> (і за бажанням email для входу) у налаштуваннях.</p>
              </Alert>
            ) : (
              <Alert tone="info" title="Пароль вам видав адміністратор">
                <p>Можете залишити його або <a href="/settings#password">змінити на свій</a> у налаштуваннях.</p>
              </Alert>
            ))}
            {profile.user.role === 'admin' && <AccessRequestsNotice path={path} />}
            {children}
          </div>
        </main>
      </div>
      <BottomNav path={path} unread={unread} />
      <Toasts />
    </div>
  );
}

export function App(): JSX.Element {
  const s = useStore(session);
  const loc = useLocation();
  useRouteFocus(loc.path);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (session.get().status !== 'anon') void dropSession();
    });
    setMfaHandler(() => void loadSession());
    setLogoutConfirm((n) =>
      askConfirm(
        `На цьому пристрої ${n} ${n === 1 ? 'запис ще не надіслано' : n < 5 ? 'записи ще не надіслано' : 'записів ще не надіслано'} на сервер (немає зв’язку або помилка). Після виходу їх буде видалено з пристрою назавжди. Краще дочекатися мережі й надіслати їх («Синхронізація»).`,
        { ok: 'Вийти й видалити записи', danger: true }
      )
    );
  }, []);

  if (s.status === 'loading') {
    return (
      <div class="auth-wrap">
        <Spinner label="Завантаження RODIVA…" />
      </div>
    );
  }

  if (s.status === 'anon') {
    const r = resolve(PUBLIC_ROUTES, loc.path);
    if (!r) {
      if (loc.path !== '/login') {
        const next = loc.path !== '/' ? `?next=${encodeURIComponent(loc.path + loc.search)}` : '';
        queueMicrotask(() => navigate(`/login${next}`, { replace: true }));
      }
      return <div class="auth-wrap"><Spinner /></div>;
    }
    return (
      <>
        {r.def.render(r.params)}
        <Toasts />
      </>
    );
  }

  if (s.status === 'mfa') return <><MfaVerifyPage /><Toasts /></>;

  const profile = s.profile;
  // порядок першого входу: спершу власний пароль, потім (якщо обов’язково) двофакторний вхід — так само вимагає сервер
  if (profile.user.must_change_password) return <><ChangeDefaultPasswordPage /><Toasts /></>;
  if (profile.user.mfa_required && !profile.user.mfa_enabled) return <><MfaSetupRequiredPage onDone={() => void loadSession()} /><Toasts /></>;
  if (['/login', '/register'].includes(loc.path)) {
    const next = loc.query.get('next');
    queueMicrotask(() => navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true }));
  }
  const r = resolve(ROUTES, loc.path) ?? resolve(PUBLIC_ROUTES.filter((p) => p.alsoAuthed), loc.path);
  let content: ComponentChildren;
  if (!r) content = <NotFound />;
  else if (r.def.roles && !r.def.roles.includes(profile.user.role)) content = <Forbidden />;
  else content = r.def.render(r.params);
  return (
    <Shell profile={profile} path={loc.path} offline={s.offline}>
      {content}
    </Shell>
  );
}

