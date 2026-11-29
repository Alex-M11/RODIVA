// Офлайн-черга (ТЗ §19.1–19.2): кожна зміна отримує client_event_id; статуси pending/synced/conflict/failed;
// після появи мережі події йдуть пачками; сервер підтверджує кожну; повтор не дублює.
import { uuid } from '../../../shared/src/ids.js';
import { api, ApiError } from './api.js';
import { idbAll, idbDelete, idbGet, idbPut } from './idb.js';
import { onlineStore } from './online.js';
import { createStore } from './store.js';

export type OutboxEntity = 'observation.create' | 'operation.fact' | 'operation.plan' | 'plan.update' | 'harvest.create' | 'zone.create' | 'machine.event' | 'inspection.visit';
export type OutboxStatus = 'pending' | 'conflict' | 'failed';

export interface OutboxItem {
  client_event_id: string;
  entity: OutboxEntity;
  payload: Record<string, unknown>;
  title: string;
  created_at: string;
  status: OutboxStatus;
  attempts: number;
  error?: string;
  server?: unknown;
  photo_ids?: string[];
  field_id?: string | null;
  result_id?: string;
  /** чий запис: черга одного пристрою може містити записи кількох людей — кожен надсилається лише від свого імені */
  owner?: string;
}

export interface PendingPhoto {
  id: string;
  blob: Blob;
  field_id: string | null;
  created_at: string;
  /** audio — голосова нотатка (той самий шлях офлайн-черги, що й фото) */
  kind?: 'photo' | 'audio';
  duration_s?: number;
  /** чиє вкладення (див. OutboxItem.owner) */
  owner?: string;
}

export interface SyncState {
  online: boolean;
  syncing: boolean;
  pending: number;
  conflict: number;
  failed: number;
  lastSyncAt: string | null;
  lastError: string | null;
}

export const syncStore = createStore<SyncState>({ online: onlineStore.get(), syncing: false, pending: 0, conflict: 0, failed: 0, lastSyncAt: null, lastError: null });

/** Попередження сервера до щойно застосованих подій (напр., нестача на складі) — форма показує їх після збереження. */
const appliedWarnings = new Map<string, string[]>();
export function takeWarnings(clientEventId: string): string[] {
  const w = appliedWarnings.get(clientEventId) ?? [];
  appliedWarnings.delete(clientEventId);
  return w;
}

/** Слухачі успішно застосованих подій (сторінки оновлюють дані). */
type AppliedListener = (item: OutboxItem, entityId: string | undefined) => void;
const appliedListeners = new Set<AppliedListener>();
export function onApplied(fn: AppliedListener): () => void {
  appliedListeners.add(fn);
  return () => appliedListeners.delete(fn);
}

/** Чия зараз сесія (задає session.ts). Записи іншої людини в черзі чекають, доки вона знову ввійде. */
let outboxOwner: string | null = null;
export function setOutboxOwner(id: string | null): void {
  outboxOwner = id;
}
// лише записи з позначкою саме цієї людини; давні записи без позначки — див. adoptUnowned
const mine = (i: OutboxItem): boolean => Boolean(outboxOwner) && i.owner === outboxOwner;

/**
 * Записи, створені версією без позначки власника. Приймаються лише тим, чий профіль був збережений на пристрої
 * разом із ними (його визначає session.ts); інакше лишаються окремо — не надсилаються й не видаляються.
 */
export async function adoptUnowned(id: string): Promise<number> {
  let n = 0;
  for (const i of await idbAll<OutboxItem>('outbox')) {
    if (i.owner) continue;
    i.owner = id;
    await idbPut('outbox', i);
    n++;
  }
  for (const b of await idbAll<PendingPhoto>('blobs')) {
    if (b.owner) continue;
    await idbPut('blobs', { ...b, owner: id });
  }
  return n;
}

/** Вихід: прибрати черги й вкладення лише цієї людини (записи інших людей пристрою лишаються їм). */
export async function clearMine(): Promise<void> {
  if (!outboxOwner) return;
  const items = await idbAll<OutboxItem>('outbox');
  const keep = new Set<string>();
  for (const i of items) {
    if (i.owner === outboxOwner) await idbDelete('outbox', i.client_event_id);
    else for (const p of i.photo_ids ?? []) keep.add(p);
  }
  for (const b of await idbAll<PendingPhoto>('blobs')) {
    // своє, або нічиє й ніким не використане (незавершена чернетка)
    if (keep.has(b.id)) continue;
    if (b.owner === outboxOwner || !b.owner) await idbDelete('blobs', b.id);
  }
}

export async function refreshCounts(): Promise<void> {
  const items = (await idbAll<OutboxItem>('outbox')).filter(mine);
  const last = await idbGet<string>('kv', 'sync:last');
  syncStore.set((s) => ({
    ...s,
    online: onlineStore.get(),
    pending: items.filter((i) => i.status === 'pending').length,
    conflict: items.filter((i) => i.status === 'conflict').length,
    failed: items.filter((i) => i.status === 'failed').length,
    lastSyncAt: last ?? s.lastSyncAt
  }));
}

export async function listOutbox(): Promise<OutboxItem[]> {
  const items = (await idbAll<OutboxItem>('outbox')).filter(mine);
  return items.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function savePhotoBlob(blob: Blob, fieldId: string | null): Promise<string> {
  const id = uuid();
  await idbPut('blobs', { id, blob, field_id: fieldId, created_at: new Date().toISOString(), ...(outboxOwner ? { owner: outboxOwner } : {}) } satisfies PendingPhoto);
  return id;
}

/** Голосова нотатка в черзі пристрою; надсилається разом із записом, до якого прикріплена. */
export async function saveVoiceBlob(blob: Blob, fieldId: string | null, durationS: number): Promise<string> {
  const id = uuid();
  await idbPut('blobs', { id, blob, field_id: fieldId, kind: 'audio', duration_s: Math.round(durationS * 10) / 10, created_at: new Date().toISOString(), ...(outboxOwner ? { owner: outboxOwner } : {}) } satisfies PendingPhoto);
  return id;
}

export async function getPhotoBlob(id: string): Promise<Blob | null> {
  const p = await idbGet<PendingPhoto>('blobs', id);
  return p?.blob ?? null;
}

export async function discardPhotoBlob(id: string): Promise<void> {
  await idbDelete('blobs', id);
}

/** Додати подію в чергу і спробувати надіслати одразу. Повертає client_event_id. */
export async function enqueue(entity: OutboxEntity, payload: Record<string, unknown>, title: string, opts: { photoIds?: string[]; fieldId?: string | null } = {}): Promise<OutboxItem> {
  const item: OutboxItem = {
    client_event_id: (payload.client_event_id as string) ?? uuid(),
    entity,
    payload: { ...payload },
    title,
    created_at: new Date().toISOString(),
    status: 'pending',
    attempts: 0,
    photo_ids: opts.photoIds ?? [],
    field_id: opts.fieldId ?? null,
    ...(outboxOwner ? { owner: outboxOwner } : {})
  };
  item.payload.client_event_id = item.client_event_id;
  await idbPut('outbox', item);
  await refreshCounts();
  void flush();
  return item;
}

async function uploadPhoto(id: string): Promise<void> {
  const p = await idbGet<PendingPhoto>('blobs', id);
  if (!p) return; // уже завантажено раніше
  const qs = new URLSearchParams({ id });
  if (p.field_id) qs.set('field_id', p.field_id);
  if (p.kind === 'audio') {
    if (p.duration_s) qs.set('duration', String(Math.min(180, p.duration_s)));
    await api('POST', `/api/v1/voice-notes?${qs}`, undefined, { body: p.blob, headers: { 'Content-Type': p.blob.type || 'audio/webm' } });
  } else {
    await api('POST', `/api/v1/photos?${qs}`, undefined, { body: p.blob, headers: { 'Content-Type': p.blob.type || 'image/jpeg' } });
  }
  await idbDelete('blobs', id); // фото очищується на пристрої після відправки
}

let flushing: Promise<void> | null = null;

let queued: Promise<void> | null = null;
export function flush(): Promise<void> {
  if (!flushing) {
    flushing = doFlush().finally(() => {
      flushing = null;
    });
    return flushing;
  }
  // Синхронізація вже йде: події, додані під час неї, підуть наступним проходом — і виклик дочекається його
  if (!queued) {
    queued = flushing.then(() => {
      queued = null;
      return flush();
    });
  }
  return queued;
}

async function doFlush(): Promise<void> {
  if (!outboxOwner) return; // без сесії не надсилаємо нічого (і не від чужого імені)
  const items = (await listOutbox()).filter((i) => i.status === 'pending');
  if (!items.length) {
    await refreshCounts();
    return;
  }
  syncStore.set((s) => ({ ...s, syncing: true, lastError: null }));
  try {
    // 1) фото — перед подіями, що на них посилаються
    const ready: OutboxItem[] = [];
    for (const item of items) {
      try {
        for (const pid of item.photo_ids ?? []) await uploadPhoto(pid);
        ready.push(item);
      } catch (e) {
        if (e instanceof ApiError && e.offline) throw e;
        item.status = 'failed';
        item.error = `Фото не завантажено: ${(e as Error).message}`;
        item.attempts++;
        await idbPut('outbox', item);
      }
    }
    // 2) події пачками
    for (let i = 0; i < ready.length; i += 50) {
      const batch = ready.slice(i, i + 50);
      const res = await api<{ results: Array<{ client_event_id: string; status: string; entity_id?: string; error?: { message: string }; server?: unknown; warnings?: string[] }> }>(
        'POST',
        '/api/v1/sync/push',
        { events: batch.map((b) => ({ client_event_id: b.client_event_id, entity: b.entity, payload: b.payload, created_at: b.created_at })), device: navigator.userAgent.slice(0, 100) }
      );
      for (const r of res.results) {
        const item = batch.find((b) => b.client_event_id === r.client_event_id);
        if (!item) continue;
        if (r.status === 'applied' || r.status === 'duplicate') {
          if (r.warnings?.length) appliedWarnings.set(item.client_event_id, r.warnings);
          await idbDelete('outbox', item.client_event_id);
          for (const fn of appliedListeners) fn(item, r.entity_id);
        } else {
          item.status = r.status === 'conflict' ? 'conflict' : 'failed';
          item.error = r.error?.message ?? 'Помилка';
          item.server = r.server;
          item.attempts++;
          await idbPut('outbox', item);
        }
      }
    }
    const now = new Date().toISOString();
    await idbPut('kv', now, 'sync:last');
    syncStore.set((s) => ({ ...s, lastSyncAt: now }));
  } catch (e) {
    syncStore.set((s) => ({ ...s, lastError: e instanceof Error ? e.message : String(e) }));
  } finally {
    syncStore.set((s) => ({ ...s, syncing: false }));
    await refreshCounts();
  }
}

/** Повторити відхилену/конфліктну подію (наприклад, після виправлення або вибору версії). */
export async function retryItem(id: string, patchPayload?: Record<string, unknown>): Promise<void> {
  const item = await idbGet<OutboxItem>('outbox', id);
  if (!item) return;
  item.status = 'pending';
  item.error = undefined;
  if (patchPayload) item.payload = { ...item.payload, ...patchPayload };
  // повтор з новим ідентифікатором події, якщо попередня спроба зафіксована сервером як конфлікт
  const newId = uuid();
  await idbDelete('outbox', id);
  item.client_event_id = newId;
  item.payload.client_event_id = newId;
  await idbPut('outbox', item);
  await refreshCounts();
  await flush();
}

/** Скільки записів цієї людини ще не на сервері (для попередження перед виходом). */
export async function unsentCount(): Promise<number> {
  return (await listOutbox()).length;
}

export async function discardItem(id: string): Promise<void> {
  const item = await idbGet<OutboxItem>('outbox', id);
  if (item) for (const pid of item.photo_ids ?? []) await idbDelete('blobs', pid);
  await idbDelete('outbox', id);
  await refreshCounts();
}

let started = false;
export function startSync(): void {
  if (started) return;
  started = true;
  onlineStore.subscribe((online) => {
    syncStore.set((s) => ({ ...s, online }));
    if (online) void flush();
  });
  setInterval(() => {
    if (onlineStore.get()) void flush();
  }, 30_000);
  void refreshCounts().then(() => flush());
}
