# API RODIVA v1

HTTP API сервера: усі адреси починаються з `/api/v1/`. Той самий обробник працює і в автономній версії
(`index.html`) — там запити клієнта передаються йому прямо у вкладці, без мережі.

## Загальні правила

| Що | Як |
|---|---|
| Формат | JSON (`Content-Type: application/json`, UTF-8), до 1 МБ на запит. Фото й голосові нотатки — сирі байти файла з типом у `Content-Type` |
| Вхід | `POST /api/v1/auth/login` ставить cookie `rodiva_session` (`HttpOnly`, `SameSite=Lax`, `Secure` за `COOKIE_SECURE=true`). Токен випадковий (256 біт), у базі — лише його SHA-256 |
| Захист від CSRF | кожен змінний запит (`POST`, `PUT`, `PATCH`, `DELETE`) — із заголовком `X-Requested-With: RODIVA`; заголовок `Origin`, якщо є, має збігатися з адресою сервера. Виняток — `/api/v1/hooks/*` (вебхуки з підписом чи секретом) |
| Двофакторний вхід | для ролей з MFA, поки код не підтверджено, — `403 mfa_required`; з `MFA_REQUIRED=true` адміністратор без MFA отримує `403 mfa_setup_required` |
| Помилки | `{"error": {"code": "…", "message": "людський текст українською", "details": …}}` |
| Версії записів | змінні об’єкти (поле, план, налаштування) мають `version`; застаріла версія → `409 conflict` з поточною серверною версією в `details` — клієнт пропонує вибір, а не перезаписує |
| Ідемпотентність | записи з поля мають `id` / `client_event_id` (UUID), створений на пристрої; повтор того самого запиту повертає вже збережене, а не створює копію |
| Обмеження частоти | загалом 600 запитів/хв на користувача, без входу — 1500/хв на IP; вхід — 5/хв на акаунт, 30 невдалих і 300 усіх спроб/хв на IP; реєстрація — 150/год на IP і 5/год на email; завантаження файлів — 60/хв; ШІ — 20/хв; коди MFA — 6/хв. Перевищення → `429` із заголовком `Retry-After` |

### Коди стану

| Код | Значення |
|---|---|
| 200 / 201 | успіх / створено |
| 400 | неправильний формат запиту (не JSON, неправильний параметр адреси) |
| 401 `unauthorized` | немає сесії або вона закінчилася |
| 403 `forbidden` | роль не має права на дію (або немає захисного заголовка CSRF) |
| 404 `not_found` | об’єкта немає **або** немає доступу до нього — чужі поля, фото, записи не відрізняються від неіснуючих |
| 409 `conflict` | конфлікт версій або стану (наприклад, прикріплену нотатку не можна видалити) |
| 413 `too_large` | завеликий запит чи файл |
| 422 `validation` | дані не пройшли перевірку; `details` — перелік полів із поясненнями |
| 429 | забагато запитів; `Retry-After` — через скільки секунд повторити |
| 503 | зовнішній сервіс недоступний (погода, каталог знімків, ШІ) — збережені дані лишаються доступними |

## Офлайн-синхронізація

Клієнт складає записи з поля в чергу на пристрої (IndexedDB) і надсилає пачкою, коли з’являється мережа.

`POST /api/v1/sync/push`

```json
{
  "device": "Android · Chrome",
  "events": [
    { "client_event_id": "5b1e…", "entity": "observation.create", "payload": { "field_id": "…", "category": "disease", "description": "…" }, "created_at": "2026-10-09T08:15:00Z" }
  ]
}
```

До 100 подій за раз. Типи: `observation.create`, `operation.fact`, `operation.plan`, `plan.update`,
`harvest.create`, `zone.create`, а також `machine.event` (техніка) і `inspection.visit` (огляд поля за маршрутом).
Матеріали зі складу йдуть у складі факту операції. Відповідь — результат для кожної
події: `applied`, `duplicate` (вже прийнята раніше — повертається той самий результат), `conflict`
(з серверною версією) або `rejected` (з поясненням). Відхилена подія не зупиняє інші.

`POST /api/v1/sync/pull` з `{"since": "<cursor з попередньої відповіді>"}` повертає зміни доступних користувачу полів
(поля, цикли, операції, спостереження, події календаря) після цієї позначки часу. Великі видачі — **сторінками**:
операції й спостереження по 2000, події календаря по 5000, у порядку «час зміни + ID».

- Якщо `has_more: true`, відповідь містить `next` (`since`, `until` — межа знімка, `after` — позиції в таблицях).
  Повторюйте запит з тілом `next` без змін, доки `has_more` не стане `false`. Поля й цикли приходять лише на
  першій сторінці.
- Новий `cursor` для наступної синхронізації — лише з останньої сторінки (з `has_more: false`). На проміжних
  сторінках `cursor` дорівнює попередньому `since`. Якщо зберегти його раніше, частина змін загубиться.
- Зміни, зроблені під час гортання, мають час після `until` і прийдуть у наступну синхронізацію.

## Файли

- Фото: `POST /api/v1/photos?field_id=…&id=…` — тіло запиту — байти JPEG, PNG або WebP (до 8 МБ). Тип
  визначається за сигнатурою файла, а не за розширенням; метадані (EXIF, GPS, XMP, IPTC, коментарі) вирізаються.
- Голосові нотатки: `POST /api/v1/voice-notes?field_id=…&id=…&duration=…` — WebM, Ogg, MP4, WAV або MP3, до 3 МБ і
  2 хв; заявлений тип має збігатися з вмістом.
- Видача (`GET /api/v1/photos/:id`, `GET /api/v1/voice-notes/:id`) — лише власнику або тому, хто має доступ до поля.
- Вивантаження: звіти `?format=csv|xlsx`, межі полів `?format=geojson|kml`, календар `.ics`, власні дані (JSON) —
  із заголовком `Content-Disposition`.

## ШІ: контракт власної моделі коледжу (`AI_PROVIDER=http`)

Сервер надсилає на `AI_API_URL` (з `Authorization: Bearer <AI_API_KEY>`, якщо ключ задано):

```json
{ "task": "pest | disease | weed | unknown", "mime": "image/jpeg", "image_base64": "…" }
```

Очікувана відповідь (до `AI_TIMEOUT_MS`, типово 15 с):

```json
{
  "model": { "name": "college-model", "version": "2026.10" },
  "predictions": [ { "name": "Осот рожевий", "latin": "Cirsium arvense", "score": 0.83 } ],
  "subject_probability": 0.97
}
```

Фото вже очищене від EXIF; координати моделі не передаються. RODIVA зіставляє назви з довідником-визначником,
показує до 3 гіпотез, а нижче порогу `AI_THRESHOLD` (типово 0,6) — чесне «не вдалося розпізнати».

## Перелік маршрутів

Таблицю нижче створює `node scripts/api-index.mjs` з коду сервера (`r.get/post/… ('/api/v1/…', …, { auth })`).

<!-- routes:start -->
Усього маршрутів: **236**. «Після входу» — потрібна сесія; доступ до конкретного поля, групи чи запису
обробник перевіряє окремо (чуже → 404).

### consultant (5)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/admin/consultant` | адміністратор |
| PATCH | `/api/v1/admin/consultant` | адміністратор |
| POST | `/api/v1/consultant/chat` | після входу |
| GET | `/api/v1/consultant/context` | після входу |
| GET | `/api/v1/consultant/status` | після входу |

### settings (4)

| Метод | Адреса | Доступ |
|---|---|---|
| PATCH | `/api/v1/admin/farms/:id` | адміністратор |
| GET | `/api/v1/admin/settings` | адміністратор |
| PATCH | `/api/v1/admin/settings` | адміністратор |
| GET | `/api/v1/maps/config` | після входу |

### security (3)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/admin/security` | адміністратор |
| POST | `/api/v1/admin/security/check-code` | адміністратор |
| POST | `/api/v1/admin/security/verify-audit` | адміністратор |

### setup (3)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/setup` | без входу |
| POST | `/api/v1/setup/demo` | без входу |
| GET | `/api/v1/setup/status` | без входу |

### Вхід, профіль, сесії, двофакторний вхід (22)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/auth/login` | без входу |
| POST | `/api/v1/auth/logout` | без входу |
| POST | `/api/v1/auth/mfa/verify` | після входу |
| POST | `/api/v1/auth/register` | без входу |
| POST | `/api/v1/auth/reset/confirm` | без входу |
| POST | `/api/v1/auth/reset/request` | без входу |
| POST | `/api/v1/groups/join` | після входу |
| GET | `/api/v1/me` | після входу (перевірка в обробнику) |
| PATCH | `/api/v1/me` | після входу |
| POST | `/api/v1/me/email` | після входу |
| GET | `/api/v1/me/export` | після входу |
| GET | `/api/v1/me/mfa` | після входу |
| POST | `/api/v1/me/mfa/disable` | після входу |
| POST | `/api/v1/me/mfa/enable` | після входу |
| POST | `/api/v1/me/mfa/recovery-codes` | після входу |
| POST | `/api/v1/me/mfa/setup` | після входу |
| POST | `/api/v1/me/password` | після входу |
| GET | `/api/v1/me/privacy-requests` | після входу |
| POST | `/api/v1/me/privacy-requests` | після входу |
| GET | `/api/v1/me/sessions` | після входу |
| DELETE | `/api/v1/me/sessions/:ref` | після входу |
| POST | `/api/v1/me/sessions/revoke-others` | після входу |

### Адміністрування (19)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/admin/access-requests` | адміністратор |
| POST | `/api/v1/admin/access-requests/:id/approve` | адміністратор |
| POST | `/api/v1/admin/access-requests/:id/reject` | адміністратор |
| GET | `/api/v1/admin/audit` | адміністратор |
| GET | `/api/v1/admin/farms/:id/members` | адміністратор |
| POST | `/api/v1/admin/farms/:id/members` | адміністратор |
| DELETE | `/api/v1/admin/farms/:id/members/:userId` | адміністратор |
| GET | `/api/v1/admin/privacy-requests` | адміністратор |
| POST | `/api/v1/admin/privacy-requests/:id/resolve` | адміністратор |
| GET | `/api/v1/admin/stats` | адміністратор |
| GET | `/api/v1/admin/users` | адміністратор |
| POST | `/api/v1/admin/users` | адміністратор |
| PATCH | `/api/v1/admin/users/:id` | адміністратор |
| POST | `/api/v1/admin/users/:id/mfa-reset` | адміністратор |
| POST | `/api/v1/admin/users/:id/password` | адміністратор |
| POST | `/api/v1/admin/users/:id/reset-link` | адміністратор |
| POST | `/api/v1/admin/users/:id/revoke-sessions` | адміністратор |
| POST | `/api/v1/admin/users/import` | адміністратор |
| GET | `/api/v1/admin/users/import-template` | адміністратор |

### Поля, межі, призначення, імпорт/експорт меж (16)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/boundaries/export` | після входу |
| GET | `/api/v1/farms` | після входу |
| POST | `/api/v1/farms` | після входу |
| GET | `/api/v1/farms/:id/people` | після входу |
| GET | `/api/v1/fields` | після входу |
| POST | `/api/v1/fields` | після входу |
| GET | `/api/v1/fields/:id` | після входу |
| PATCH | `/api/v1/fields/:id` | після входу |
| POST | `/api/v1/fields/:id/archive` | після входу |
| POST | `/api/v1/fields/:id/assignments` | після входу |
| DELETE | `/api/v1/fields/:id/assignments/:userId` | після входу |
| GET | `/api/v1/fields/:id/history` | після входу |
| POST | `/api/v1/fields/:id/soil-tests` | після входу |
| POST | `/api/v1/fields/:id/soil-unknown` | після входу |
| POST | `/api/v1/fields/:id/unarchive` | після входу |
| POST | `/api/v1/fields/:id/zones` | після входу |

### Культури, сезони, плани, готовність (11)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/cycles/:id` | після входу |
| PATCH | `/api/v1/cycles/:id` | після входу |
| POST | `/api/v1/cycles/:id/plans` | після входу |
| POST | `/api/v1/fields/:id/cycles` | після входу |
| GET | `/api/v1/plans/:id` | після входу |
| PATCH | `/api/v1/plans/:id` | після входу |
| GET | `/api/v1/plans/:id/readiness` | після входу |
| GET | `/api/v1/reference/crops` | після входу |
| GET | `/api/v1/reference/sources` | після входу |
| GET | `/api/v1/seasons` | після входу |
| POST | `/api/v1/seasons` | після входу |

### Факти операцій, урожай (5)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/harvests` | після входу |
| POST | `/api/v1/operations` | після входу |
| GET | `/api/v1/operations/:id` | після входу |
| POST | `/api/v1/operations/:id/corrections` | після входу |
| POST | `/api/v1/operations/:id/verify` | після входу |

### Спостереження (8)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/fields/:id/observations` | після входу |
| POST | `/api/v1/observations` | після входу |
| GET | `/api/v1/observations/:id` | після входу |
| GET | `/api/v1/observations/:id/comments` | після входу |
| POST | `/api/v1/observations/:id/comments` | після входу |
| POST | `/api/v1/observations/:id/review` | після входу |
| POST | `/api/v1/observations/:id/submit` | після входу |
| GET | `/api/v1/observations/review-queue` | після входу |

### Фото (3)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/photos` | після входу |
| DELETE | `/api/v1/photos/:id` | після входу |
| GET | `/api/v1/photos/:id` | після входу |

### Голосові нотатки (3)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/voice-notes` | після входу |
| DELETE | `/api/v1/voice-notes/:id` | після входу |
| GET | `/api/v1/voice-notes/:id` | після входу |

### Агрокалендар (4)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/calendar-events/:id/done` | після входу |
| GET | `/api/v1/calendar/upcoming` | після входу |
| GET | `/api/v1/crop-cycles/:id/calendar` | після входу |
| GET | `/api/v1/me/calendar.ics` | після входу |

### Сповіщення (9)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/me/notification-permission` | після входу |
| GET | `/api/v1/me/notification-settings` | після входу |
| PUT | `/api/v1/me/notification-settings` | після входу |
| GET | `/api/v1/notifications` | після входу |
| POST | `/api/v1/notifications/:id/done` | після входу |
| POST | `/api/v1/notifications/:id/mute` | після входу |
| POST | `/api/v1/notifications/:id/read` | після входу |
| POST | `/api/v1/notifications/:id/snooze` | після входу |
| POST | `/api/v1/notifications/read-all` | після входу |

### Канали доставки (Web Push, email, Telegram) (15)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/admin/deliveries` | адміністратор |
| POST | `/api/v1/devices` | після входу |
| POST | `/api/v1/hooks/telegram` | без входу |
| GET | `/api/v1/hooks/unsubscribe` | без входу |
| POST | `/api/v1/hooks/unsubscribe` | без входу |
| GET | `/api/v1/hooks/unsubscribe/info` | без входу |
| POST | `/api/v1/me/channels/test` | після входу |
| GET | `/api/v1/me/devices` | після входу |
| POST | `/api/v1/me/devices` | після входу |
| DELETE | `/api/v1/me/devices/:id` | після входу |
| POST | `/api/v1/me/devices/remove` | після входу |
| DELETE | `/api/v1/me/telegram` | після входу |
| GET | `/api/v1/me/telegram` | після входу |
| POST | `/api/v1/me/telegram/link` | після входу |
| GET | `/api/v1/push/vapid-key` | без входу |

### Калькулятори (4)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/calculations` | після входу |
| POST | `/api/v1/calculations` | після входу |
| GET | `/api/v1/calculations/:id` | після входу |
| GET | `/api/v1/calculators` | після входу |

### Звіти (2)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/reports` | після входу |
| GET | `/api/v1/reports/:id` | після входу |

### Погода (3)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/fields/:id/weather` | після входу |
| GET | `/api/v1/fields/:id/weather/at` | після входу |
| GET | `/api/v1/weather` | після входу |

### Супутниковий моніторинг (4)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/fields/:id/satellite` | після входу |
| POST | `/api/v1/fields/:id/satellite/refresh` | після входу |
| GET | `/api/v1/satellite` | після входу |
| POST | `/api/v1/satellite/anomalies/:id/review` | після входу |

### Склад (14)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/farms/:id/lots` | після входу |
| POST | `/api/v1/farms/:id/lots` | після входу |
| GET | `/api/v1/farms/:id/movements` | після входу |
| GET | `/api/v1/farms/:id/products` | після входу |
| POST | `/api/v1/farms/:id/products` | після входу |
| GET | `/api/v1/farms/:id/shortfalls` | після входу |
| GET | `/api/v1/fields/:id/trace` | після входу |
| GET | `/api/v1/lots/:id` | після входу |
| POST | `/api/v1/lots/:id/movements` | після входу |
| POST | `/api/v1/movements/:id/reverse` | після входу |
| GET | `/api/v1/products/:id` | після входу |
| PATCH | `/api/v1/products/:id` | після входу |
| POST | `/api/v1/products/:id/allocation-preview` | після входу |
| POST | `/api/v1/shortfalls/:id/resolve` | після входу |

### Техніка (8)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/farms/:id/machinery` | після входу |
| POST | `/api/v1/farms/:id/machinery` | після входу |
| POST | `/api/v1/machine-events/:id/void` | після входу |
| GET | `/api/v1/machinery/:id` | після входу |
| PATCH | `/api/v1/machinery/:id` | після входу |
| POST | `/api/v1/machinery/:id/events` | після входу |
| POST | `/api/v1/machinery/:id/maintenance-plans` | після входу |
| PATCH | `/api/v1/maintenance-plans/:id` | після входу |

### Захист рослин (реєстр ЗЗР, журнал обробок) (13)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/farms/:id/treatments` | після входу |
| GET | `/api/v1/registry` | після входу |
| GET | `/api/v1/registry/by-number/:number` | після входу |
| GET | `/api/v1/registry/editions` | після входу |
| POST | `/api/v1/registry/editions` | після входу |
| DELETE | `/api/v1/registry/editions/:id` | після входу |
| POST | `/api/v1/registry/editions/:id/checked` | після входу |
| GET | `/api/v1/registry/editions/:id/diff` | після входу |
| POST | `/api/v1/registry/editions/:id/import` | після входу |
| POST | `/api/v1/registry/editions/:id/publish` | після входу |
| POST | `/api/v1/registry/editions/:id/review` | після входу |
| GET | `/api/v1/registry/products` | після входу |
| GET | `/api/v1/registry/products/:id` | після входу |

### ШІ-сканер і довідник-визначник (13)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/ai/dataset` | після входу |
| GET | `/api/v1/ai/detections` | після входу |
| POST | `/api/v1/ai/detections` | після входу |
| GET | `/api/v1/ai/detections/:id` | після входу |
| POST | `/api/v1/ai/detections/:id/observation` | після входу |
| GET | `/api/v1/ai/quality` | після входу |
| GET | `/api/v1/ai/status` | після входу |
| GET | `/api/v1/guide` | після входу |
| POST | `/api/v1/guide` | після входу |
| GET | `/api/v1/guide/:id` | після входу |
| PUT | `/api/v1/guide/:id` | після входу |
| POST | `/api/v1/guide/:id/status` | після входу |
| GET | `/api/v1/observations/:id/detections` | після входу |

### Групи й прогрес (6)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/groups` | після входу |
| POST | `/api/v1/groups` | після входу |
| GET | `/api/v1/groups/:id` | після входу |
| POST | `/api/v1/groups/:id/join-code` | після входу |
| DELETE | `/api/v1/groups/:id/members/:userId` | після входу |
| GET | `/api/v1/groups/:id/progress` | після входу |

### Навчальний центр (курси, завдання, огляди) (27)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/assignments/:id` | після входу |
| PATCH | `/api/v1/assignments/:id` | після входу |
| POST | `/api/v1/assignments/:id/fields` | після входу |
| GET | `/api/v1/assignments/:id/students/:userId` | після входу |
| POST | `/api/v1/assignments/:id/submit` | після входу |
| GET | `/api/v1/courses` | після входу |
| POST | `/api/v1/courses` | після входу |
| GET | `/api/v1/courses/:id` | після входу |
| PATCH | `/api/v1/courses/:id` | після входу |
| POST | `/api/v1/courses/:id/groups` | після входу |
| DELETE | `/api/v1/courses/:id/groups/:groupId` | після входу |
| POST | `/api/v1/courses/:id/lessons` | після входу |
| GET | `/api/v1/courses/:id/progress` | після входу |
| GET | `/api/v1/groups/:id/assignments` | після входу |
| POST | `/api/v1/groups/:id/assignments` | після входу |
| GET | `/api/v1/groups/:id/dashboard` | викладач, агроном, керівник, адміністратор |
| GET | `/api/v1/inspections` | після входу |
| POST | `/api/v1/inspections` | після входу |
| GET | `/api/v1/inspections/:id` | після входу |
| PATCH | `/api/v1/inspections/:id` | після входу |
| POST | `/api/v1/inspections/:id/visits` | після входу |
| DELETE | `/api/v1/lessons/:id` | після входу |
| GET | `/api/v1/lessons/:id` | після входу |
| PUT | `/api/v1/lessons/:id` | після входу |
| POST | `/api/v1/lessons/:id/steps/:stepId` | після входу |
| GET | `/api/v1/me/learning` | після входу |
| POST | `/api/v1/submissions/:id/grade` | після входу |

### Довідники з версіями (8)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/reference-editor/:entity` | викладач, агроном, адміністратор |
| GET | `/api/v1/reference-editor/:entity/:id` | викладач, агроном, адміністратор |
| POST | `/api/v1/reference-editor/crop/:id/retire` | адміністратор |
| GET | `/api/v1/reference-editor/revisions` | викладач, агроном, адміністратор |
| POST | `/api/v1/reference-editor/revisions` | викладач, агроном, адміністратор |
| POST | `/api/v1/reference-editor/revisions/:id/publish` | адміністратор |
| POST | `/api/v1/reference-editor/revisions/:id/reject` | викладач, агроном, адміністратор |
| POST | `/api/v1/reference-editor/revisions/:id/review` | викладач, агроном, адміністратор |

### Історія змін (1)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/history/:type/:id` | після входу |

### Офлайн-синхронізація (2)

| Метод | Адреса | Доступ |
|---|---|---|
| POST | `/api/v1/sync/pull` | після входу |
| POST | `/api/v1/sync/push` | після входу |

### Службове (1)

| Метод | Адреса | Доступ |
|---|---|---|
| GET | `/api/v1/meta` | без входу |

<!-- routes:end -->
