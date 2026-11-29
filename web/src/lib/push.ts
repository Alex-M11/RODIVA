// Web Push на клієнті: дозвіл браузера, підписка через PushManager з VAPID-ключем сервера,
// реєстрація пристрою (ТЗ §18.1 POST /api/v1/devices), вимкнення на цьому пристрої й під час виходу.
import { get, post } from './api.js';

export type PushState = 'unsupported' | 'denied' | 'default' | 'off' | 'on' | 'server-off';

export function pushSupported(): boolean {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined';
}

function b64uToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64u(b: ArrayBuffer): string {
  let s = '';
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function registration(timeoutMs = 4000): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return null;
  return Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await registration();
  return reg ? reg.pushManager.getSubscription() : null;
}

/** Відбиток адреси підписки — так само, як сервер позначає пристрої (SHA-256, 16 hex). */
export async function endpointFingerprint(endpoint: string): Promise<string | null> {
  if (!crypto?.subtle) return null;
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

export async function pushState(serverAvailable: boolean): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  if (!serverAvailable) return 'server-off';
  if (Notification.permission === 'default') return 'default';
  return (await currentSubscription()) ? 'on' : 'off';
}

/** Запит дозволу та підписка. Дозвіл — лише за натисканням користувача (ТЗ §31.4). */
export async function enablePush(): Promise<'granted' | 'denied' | 'default' | 'unsupported'> {
  if (!pushSupported()) return 'unsupported';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return perm;
  const key = await get<{ available: boolean; public_key: string | null }>('/api/v1/push/vapid-key');
  if (!key.available || !key.public_key) return 'granted'; // сервер без push — нагадування лишаються в застосунку
  const reg = await registration(10_000);
  if (!reg) throw new Error('Службовий процес застосунку ще не готовий. Оновіть сторінку й спробуйте знову.');
  let sub = await reg.pushManager.getSubscription();
  const oldKey = sub?.options.applicationServerKey;
  if (sub && oldKey && bytesToB64u(oldKey) !== key.public_key) {
    // ключі сервера змінилися — стара підписка вже недійсна
    await sub.unsubscribe().catch(() => undefined);
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key.public_key) });
  const json = sub.toJSON();
  await post('/api/v1/me/devices', { platform: 'web', endpoint: json.endpoint, keys: json.keys });
  return 'granted';
}

/** Вимкнути push на цьому пристрої: сервер забуває підписку, браузер її скасовує. */
export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await post('/api/v1/me/devices/remove', { endpoint: sub.endpoint }).catch(() => undefined);
  await sub.unsubscribe().catch(() => undefined);
}
