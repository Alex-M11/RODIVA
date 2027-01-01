// Поточний користувач. Профіль зберігається на пристрої, щоб застосунок відкривався офлайн.
import { navigate, setNavigationGuard } from './router.js';
import { api, ApiError, get } from './api.js';
import { idbClear, idbDelete, idbGet, idbKeys, idbPut } from './idb.js';
import { createStore } from './store.js';
import { adoptUnowned, clearMine, flush, setOutboxOwner, unsentCount } from './sync.js';

export interface Profile {
  user: {
    id: string;
    email: string;
    display_name: string;
    role: 'student' | 'teacher' | 'agronomist' | 'manager' | 'admin';
    role_text: string;
    study_year: number | null;
    photo_training_consent: boolean;
    consent_version: string | null;
    created_at: string;
    last_login_at: string | null;
    mfa_enabled: boolean;
    mfa_verified: boolean;
    mfa_recommended: boolean;
    mfa_required: boolean;
    /** вхід зі стандартним паролем головного адміністратора — RODIVA просить його змінити */
    password_default?: boolean;
    /** стандартний пароль головного адміністратора: далі — лише після його зміни */
    must_change_password?: boolean;
  };
  groups: Array<{ id: string; name: string; join_code?: string; farm_id: string; is_teacher: boolean }>;
  farms: Array<{ id: string; name: string; type: string; timezone: string; center_lat?: number | null; center_lon?: number | null }>;
}

export type SessionState = { status: 'loading' } | { status: 'anon' } | { status: 'mfa'; profile: Profile } | { status: 'auth'; profile: Profile; offline?: boolean };

export const session = createStore<SessionState>({ status: 'loading' });

const KEY = 'session:profile';
const OWNER = 'session:owner';
/** Скільки днів RODIVA відкривається без мережі з профілем, збереженим під час останнього входу. */
const OFFLINE_DAYS = 14;

interface CachedProfile {
  profile: Profile;
  at: string;
}

/**
 * Профіль цього пристрою належить іншій людині, ніж та, що входить (спільний комп’ютер у класі): кеш даних і фото
 * попередньої людини прибираємо. Її невідправлені записи лишаються в черзі з позначкою власника — вони підуть,
 * коли вона знову ввійде, і ніколи не від чужого імені.
 */
async function switchOwner(id: string): Promise<void> {
  const prev = await idbGet<string>('kv', OWNER).catch(() => undefined);
  if (prev && prev !== id) await clearPrivateCache(prev);
  if (!prev) {
    // перший запуск версії з позначкою власника: давні записи без позначки — лише людині, чий профіль
    // зберігся на пристрої разом із ними; інакше вони лишаються окремо
    const raw = await idbGet<CachedProfile | Profile>('kv', KEY).catch(() => undefined);
    const before = raw ? ('profile' in raw ? raw.profile : raw) : null;
    if (before?.user?.id === id) await adoptUnowned(id).catch(() => undefined);
  }
  await idbPut('kv', id, OWNER).catch(() => undefined);
  setOutboxOwner(id);
  await tellSw({ type: 'SET_OWNER', owner: id, at: Date.now() });
}

async function remember(p: Profile): Promise<void> {
  await switchOwner(p.user.id);
  await idbPut('kv', { profile: p, at: new Date().toISOString() } satisfies CachedProfile, KEY).catch(() => undefined);
}

function needsMfa(p: Profile): boolean {
  return p.user.mfa_enabled && !p.user.mfa_verified;
}

export async function loadSession(): Promise<void> {
  try {
    const p = await get<Profile>('/api/v1/me');
    await remember(p);
    session.set(needsMfa(p) ? { status: 'mfa', profile: p } : { status: 'auth', profile: p });
  } catch (e) {
    if (e instanceof ApiError && e.offline) {
      // без мережі — лише профіль, який повністю ввійшов (з підтвердженим двофакторним входом) не давніше 14 днів
      const raw = await idbGet<CachedProfile | Profile>('kv', KEY).catch(() => undefined);
      const cached = raw && 'profile' in raw ? raw : null;
      const fresh = cached && Date.now() - Date.parse(cached.at) < OFFLINE_DAYS * 86_400_000;
      if (cached && fresh && !needsMfa(cached.profile)) {
        setOutboxOwner(cached.profile.user.id);
        await tellSw({ type: 'SET_OWNER', owner: cached.profile.user.id, at: Date.now() });
        session.set({ status: 'auth', profile: cached.profile, offline: true });
      } else {
        session.set({ status: 'anon' });
      }
      return;
    }
    // сесії немає (минув строк, завершено віддалено): приватний кеш на пристрої більше не потрібен
    if (e instanceof ApiError && e.status === 401) await dropSession();
    else session.set({ status: 'anon' });
  }
}

export async function setProfile(p: Profile): Promise<void> {
  await remember(p);
  session.set(needsMfa(p) ? { status: 'mfa', profile: p } : { status: 'auth', profile: p });
}

/** Дії перед виходом (наприклад, вимкнути push-підписку цього пристрою). Кожна — не довше 3 с. */
export const logoutHooks: Array<() => Promise<void>> = [];

/**
 * Підтвердження виходу, коли на пристрої лишились невідправлені записи (задає app.tsx через діалог інтерфейсу).
 * Повертає true — вийти й видалити їх з пристрою.
 */
let confirmUnsent: ((n: number) => Promise<boolean>) | null = null;
export function setLogoutConfirm(fn: (n: number) => Promise<boolean>): void {
  confirmUnsent = fn;
}

export async function logout(): Promise<void> {
  // записи, що ще не дійшли до сервера: спершу спроба надіслати, а якщо не вийшло — питаємо, а не видаляємо мовчки
  await flush().catch(() => undefined);
  const unsent = await unsentCount().catch(() => 0);
  if (unsent > 0 && confirmUnsent && !(await confirmUnsent(unsent))) return;
  for (const h of logoutHooks) {
    await Promise.race([h().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  }
  try {
    await api('POST', '/api/v1/auth/logout', {});
  } catch {
    /* офлайн: локальні дані однаково очищуються */
  }
  await clearLocalData();
  setOutboxOwner(null);
  // без ?next=: наступна людина на цьому пристрої не має відкрити сторінку попередньої
  setNavigationGuard(null);
  navigate('/login', { replace: true });
  session.set({ status: 'anon' });
}

/**
 * Сервер відповів «не ввійшли» (минув строк, сесію завершено віддалено, змінено пароль): прибрати профіль і кеш
 * фото на пристрої. Черга невідправлених записів лишається — вона піде, коли ця людина знову ввійде.
 */
export async function dropSession(): Promise<void> {
  await idbDelete('kv', KEY).catch(() => undefined);
  await clearPrivateCache();
  setOutboxOwner(null);
  if (session.get().status !== 'anon') session.set({ status: 'anon' });
}

/** Кеш даних і фото без черги записів (ті належать конкретній людині й мають позначку власника). */
async function clearPrivateCache(who?: string | null): Promise<void> {
  // збережені відповіді API (поля, записи…) і час синхронізації попередньої людини; власник і профіль — окремо
  const keys = await idbKeys('kv').catch(() => [] as IDBValidKey[]);
  for (const k of keys) if (typeof k === 'string' && (k.startsWith('cache:') || k === 'sync:last')) await idbDelete('kv', k).catch(() => undefined);
  await clearSwPhotos(who);
}

/** Вихід: очистити кеш даних і фото на пристрої (ТЗ §15.1 Offline data theft). Черга неналаштованих подій зберігається лише до виходу. */
export async function clearLocalData(): Promise<void> {
  // хто виходить — запам’ятати до очищення сховища (потрібно, щоб прибрати саме його кеш фото)
  const leaving = (await idbGet<string>('kv', OWNER).catch(() => undefined)) ?? null;
  await idbDelete('kv', KEY).catch(() => undefined);
  await idbClear('kv').catch(() => undefined);
  // черги й вкладення — лише цієї людини: невідправлені записи інших людей пристрою лишаються їм
  await clearMine().catch(() => undefined);
  await clearSwPhotos(leaving);
}

/** Повідомлення service worker з підтвердженням через MessageChannel (до 3 с); null — немає SW або не відповів. */
async function tellSw(msg: unknown): Promise<string | null> {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return null;
  return new Promise<string | null>((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(null), 3000);
    ch.port1.onmessage = (e) => {
      clearTimeout(t);
      resolve(typeof e.data === 'string' ? e.data : null);
    };
    sw.postMessage(msg, [ch.port2]);
  });
}

/**
 * Прибрати кеш фото (усіх людей пристрою) і переконатися, що його справді немає: наступна людина на цьому
 * пристрої не повинна побачити фото попередньої. Якщо service worker не підтвердив («failed» чи мовчить) —
 * сторінка видаляє ті самі сховища Cache Storage сама.
 */
async function clearSwPhotos(who?: string | null): Promise<void> {
  // чий кеш прибираємо: людина, що виходить (або попередня — при зміні людини); час — щоб service worker
  // відрізнив затримане повідомлення старої вкладки від свіжого
  const leaving = who ?? (await idbGet<string>('kv', OWNER).catch(() => undefined)) ?? null;
  const reply = await tellSw({ type: 'CLEAR_PRIVATE', at: Date.now() });
  // cleared — усе прибрано; stale — тим часом увійшла інша людина, а кеш того, хто виходить, уже прибрано
  if (reply === 'cleared' || reply === 'stale') return;
  // service worker не відповів чи не зміг: сторінка прибирає сама, але лише кеш людини, що виходить (не того,
  // хто міг увійти в іншій вкладці); якщо невідомо, чий він, — усі
  const store = globalThis.caches;
  if (!store) return;
  const keys = await store.keys().catch(() => [] as string[]);
  const mine = (k: string) => (leaving ? k === `rodiva-photos-${leaving}` : k.startsWith('rodiva-photos-'));
  await Promise.all(keys.filter(mine).map((k) => store.delete(k).catch(() => false)));
}

export function currentProfile(): Profile | null {
  const s = session.get();
  return s.status === 'auth' || s.status === 'mfa' ? s.profile : null;
}

export function hasRole(...roles: Profile['user']['role'][]): boolean {
  const p = currentProfile();
  return Boolean(p && roles.includes(p.user.role));
}

export function isStaffRole(): boolean {
  return hasRole('teacher', 'agronomist', 'manager', 'admin');
}
