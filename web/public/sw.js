/* RODIVA service worker: оболонка офлайн, кеш фото й тайлів карти, Web Push (ТЗ §19, §31.4). */
const VERSION = '__BUILD_VERSION__';
const SHELL = 'rodiva-shell-' + VERSION;
// Кеш фото — окремий для кожної людини (rodiva-photos-<id>). Сесія (cookie) у всіх вкладок сайту спільна, тож
// власник один на service worker, але:
//  • кожна зміна власника збільшує «епоху»; відповідь, отримана під час зміни, не потрапляє в жоден кеш;
//  • повідомлення мають час (at): застаріле SET_OWNER з іншої вкладки не перекриває новіший вхід чи вихід;
//  • вкладка, що повідомила іншого власника, ніж поточний, не пише в кеш і не читає з нього;
//  • будь-яка помилка Cache Storage не заважає показати фото з мережі.
const PHOTOS_PREFIX = 'rodiva-photos-';
const META = 'rodiva-meta';
let owner; // undefined — ще не прочитано з META; null — ніхто не увійшов (фото не кешуються)
let ownerAt = 0;
let epoch = 0;
const clientOwners = new Map(); // clientId вкладки → власник, якого вона повідомила
async function currentOwner() {
  if (owner !== undefined) return owner;
  try {
    const hit = await caches.open(META).then((c) => c.match('/__owner'));
    const saved = hit ? JSON.parse((await hit.text()) || '{}') : {};
    if (owner === undefined) {
      owner = typeof saved.owner === 'string' ? saved.owner : null;
      ownerAt = Number(saved.at) || 0;
    }
  } catch {
    if (owner === undefined) owner = null;
  }
  return owner;
}
async function setOwner(id, at) {
  owner = id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
  ownerAt = at;
  epoch++;
  try {
    const c = await caches.open(META);
    await c.put('/__owner', new Response(JSON.stringify({ owner, at })));
  } catch {
    /* без запису власник лишається в пам’яті; після перезапуску — «ніхто», фото не кешуються */
  }
}
async function dropAllPhotos() {
  const keys = await caches.keys();
  return Promise.all(keys.filter((k) => k.startsWith(PHOTOS_PREFIX)).map((k) => caches.delete(k)));
}
const quiet = (p) => Promise.resolve(p).catch(() => undefined);
const TILES = 'rodiva-tiles-v1';
const MAX_TILES = 600;
const PRECACHE = /*__PRECACHE__*/[];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      // старі оболонки й спільний кеш фото попередніх версій (rodiva-photos-v1) — прибрати
      .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('rodiva-shell-') && k !== SHELL) || k === 'rodiva-photos-v1').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'CLEAR_PRIVATE') {
    // вихід з акаунта, зміна людини чи втрата сесії: прибрати кеші фото й підтвердити сторінці.
    // Повідомлення, надіслане РАНІШЕ за новіший вхід (затримане зі старої вкладки), не чіпає кеш людини, яка
    // ввійшла пізніше: прибираються лише кеші інших людей. Свіже — скидає власника й прибирає все.
    const port = event.ports && event.ports[0];
    // без часу (сторінка попередньої версії) — вважаємо свіжим: дані того, хто виходить, прибираються завжди
    const at = Number(event.data.at) || Date.now();
    if (event.source && event.source.id) clientOwners.set(event.source.id, null);
    event.waitUntil(
      currentOwner()
        .then(async (cur) => {
          const stale = at < ownerAt;
          const keep = stale && cur ? PHOTOS_PREFIX + cur : null;
          if (!stale) await setOwner(null, at);
          const keys = await caches.keys();
          await Promise.all(keys.filter((k) => k.startsWith(PHOTOS_PREFIX) && k !== keep).map((k) => caches.delete(k)));
          const left = (await caches.keys()).filter((k) => k.startsWith(PHOTOS_PREFIX) && k !== keep);
          return left.length ? 'failed' : stale ? 'stale' : 'cleared';
        })
        .catch(() => 'failed')
        .then((r) => port && port.postMessage(r))
    );
  }
  if (event.data && event.data.type === 'SET_OWNER') {
    const port = event.ports && event.ports[0];
    const next = event.data.owner || null;
    const at = Number(event.data.at) || 0;
    if (event.source && event.source.id) clientOwners.set(event.source.id, next);
    event.waitUntil(
      currentOwner()
        .then(async (prev) => {
          // застаріле повідомлення (вкладка відкрита до новішого входу чи виходу) — не змінює власника
          if (at < ownerAt) return 'stale';
          if (prev !== next) {
            await setOwner(next, at); // спершу власник (нові відповіді вже не підуть у старий кеш)
            await dropAllPhotos(); // потім кеш попередньої людини
          } else ownerAt = at;
          return 'ok';
        })
        .catch(() => 'failed')
        .then((r) => port && port.postMessage(r))
    );
  }
});

async function dropAllPhotosFor(req) {
  const keys = await caches.keys();
  await Promise.all(keys.filter((k) => k.startsWith(PHOTOS_PREFIX)).map((k) => caches.open(k).then((c) => c.delete(req))));
}

/** Власник, від імені якого можна кешувати для цієї вкладки: null — ні (вкладка вважає власником іншу людину). */
async function ownerFor(clientId) {
  const who = await currentOwner().catch(() => null);
  if (!who) return null;
  if (clientId && clientOwners.has(clientId) && clientOwners.get(clientId) !== who) return null;
  return who;
}

async function photoResponse(req, clientId) {
  const who = await ownerFor(clientId);
  const started = epoch;
  let res;
  try {
    res = await fetch(req, { cache: 'no-store' });
  } catch (e) {
    // без мережі — лише з кешу поточної людини, і лише якщо вкладка вважає власником саме її
    const hit = who && who === (await ownerFor(clientId)) ? await caches.open(PHOTOS_PREFIX + who).then((c) => c.match(req)).catch(() => null) : null;
    if (hit) return hit;
    throw e;
  }
  if (res.ok) {
    // у кеш — лише якщо власник не змінювався, поки йшов запит (інакше відповідь могла належати іншій сесії)
    if (who && epoch === started && who === (await ownerFor(clientId))) {
      await quiet(caches.open(PHOTOS_PREFIX + who).then((c) => c.put(req, res.clone())));
    }
  } else if (res.status === 401 || res.status === 403 || res.status === 404) {
    await quiet(dropAllPhotosFor(req));
  }
  return res;
}

async function trimCache(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Тайли карти (інший домен): кеш з обмеженням, щоб карта поля відкривалась без мережі
  if (/tile\.openstreetmap\.org$|arcgisonline\.com$/.test(url.hostname)) {
    event.respondWith(
      caches.open(TILES).then(async (cache) => {
        const hit = await cache.match(req);
        const network = fetch(req).then((res) => {
          if (res && (res.ok || res.type === 'opaque')) {
            cache.put(req, res.clone()).then(() => trimCache(TILES, MAX_TILES));
          }
          return res;
        }).catch(() => hit);
        return hit || network;
      })
    );
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Фото: спершу сервер (він щоразу перевіряє, чи ця людина ще має доступ); кеш — лише без мережі.
  // Відмова сервера (401/403/404) прибирає фото з кешу, тож відкликаний доступ не «пам’ятається» пристроєм.
  if (/^\/api\/v1\/photos\/[0-9a-f-]{36}$/i.test(url.pathname)) {
    // cache: 'no-store' — HTTP-кеш браузера теж оминається (сервер і так віддає no-store)
    event.respondWith(photoResponse(req, event.clientId));
    return;
  }
  if (url.pathname.startsWith('/api/')) return; // дані — через IndexedDB у застосунку

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('/', { cacheName: SHELL }).then((r) => r || caches.match('/')))
    );
    return;
  }
  event.respondWith(
    caches.match(req, { cacheName: SHELL }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok && (url.pathname.startsWith('/js/') || url.pathname.startsWith('/vendor/') || url.pathname.startsWith('/css/') || url.pathname.startsWith('/icons/'))) {
        const copy = res.clone();
        caches.open(SHELL).then((c) => c.put(req, copy));
      }
      return res;
    }))
  );
});

// ── Web Push (RFC 8030/8291): показ сповіщення з діями «Відкласти», «Виконано» ──────────────
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { title: 'RODIVA', body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'RODIVA';
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: data.id || undefined,
    lang: 'uk',
    requireInteraction: Boolean(data.critical),
    data: { id: data.id, link: data.link || '/notifications' },
    actions: data.id && data.type !== 'test' && data.type !== 'digest'
      ? [{ action: 'snooze', title: 'Відкласти на день' }].concat(data.event ? [{ action: 'done', title: 'Виконано' }] : [])
      : []
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Браузер оновив підписку (наприклад, служба доставки змінила адресу) — повідомляємо сервер.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const key = await fetch('/api/v1/push/vapid-key', { credentials: 'same-origin' }).then((r) => r.json());
      if (!key.available) return;
      const pad = '='.repeat((4 - (key.public_key.length % 4)) % 4);
      const raw = atob((key.public_key + pad).replace(/-/g, '+').replace(/_/g, '/'));
      const appKey = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      const sub = event.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
      if (event.oldSubscription) {
        await fetch('/api/v1/me/devices/remove', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: JSON.stringify({ endpoint: event.oldSubscription.endpoint }) }).catch(() => undefined);
      }
      const j = sub.toJSON();
      await fetch('/api/v1/me/devices', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' }, body: JSON.stringify({ platform: 'web', endpoint: j.endpoint, keys: j.keys }) });
    } catch (e) { /* користувач увімкне push повторно в налаштуваннях */ }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const post = (path, body) => fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RODIVA' },
    body: JSON.stringify(body || {})
  }).catch(() => undefined);
  if (event.action === 'snooze' && d.id) { event.waitUntil(post('/api/v1/notifications/' + d.id + '/snooze', { days: 1 })); return; }
  if (event.action === 'done' && d.id) { event.waitUntil(post('/api/v1/notifications/' + d.id + '/done')); return; }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) { c.navigate(d.link || '/notifications'); return c.focus(); }
      }
      return self.clients.openWindow(d.link || '/notifications');
    })
  );
});
