# Застосунки RODIVA: Windows, macOS, Linux, Android, iOS

Кожен застосунок — це **автономна версія RODIVA** (`index.html`: клієнт, сервер API і база MiniSQL в одній
сторінці; див. [docs/STANDALONE.md](../docs/STANDALONE.md)) у власній програмі. Вона працює без сервера й без
інтернету: дані зберігаються на пристрої, інтернет потрібен лише для мапи, погоди й супутникових знімків.
Для спільної роботи групи кожен застосунок **підключається до сервера RODIVA коледжу** (лаунчер `RODIVA-…-LAN`):
тоді дані, акаунти й ролі — спільні, як у браузері (див. «Сервер коледжу» нижче).

| Платформа | Технологія | Що отримуєте | Де |
|---|---|---|---|
| Windows 10/11 (x64, ARM) | Electron | інсталятор `RODIVA-…-Windows-Setup-x64.exe` і переносна `…-Windows-Portable.exe` | `apps/desktop` |
| macOS 11+ (Intel і Apple Silicon) | Electron | `RODIVA-…-macOS.dmg` (і `.zip`) | `apps/desktop` |
| Linux (x64, ARM64) | Electron | `RODIVA-…-Linux-x86_64.AppImage`, `…-Linux-amd64.deb` | `apps/desktop` |
| Android 7+ | Capacitor | `RODIVA-…-Android.apk` (і `.aab` для Google Play) | `apps/mobile` |
| iPhone, iPad (iOS 15+) | Capacitor | `RODIVA-…-iOS.ipa` (App Store / TestFlight) або непідписаний `.ipa` | `apps/mobile` |

## Що додають застосунки до автономної версії

Код RODIVA не дублюється: усі застосунки збираються з того самого `dist/standalone/index.html`
(`apps/scripts/prepare-web.mjs`). У вебчастині змінено лише тексти картки «Дані на цьому пристрої»
(`web/src/pages/local-data.tsx`, прапорець `APP` у `web/src/lib/standalone.ts`).

**Комп’ютер (Electron, `apps/desktop/src/main.ts`):**
- окреме вікно RODIVA з українським меню; одна копія програми (дані — в одному вікні, як в одній вкладці);
- постійне сховище в папці даних програми, а не в браузері; перед закриттям вікна останні зміни зберігаються;
- звіти, CSV/XLSX, `.ics`, резервні копії — звичайне вікно «Зберегти як»; друк — системний діалог;
- фото й звіти «в новому вікні» — окремим вікном; зовнішні посилання («Маршрут до поля», джерела) — у браузері;
- мікрофон для голосових нотаток і геолокація — лише для сторінки RODIVA (на macOS — із системним запитом).

**Телефон (Capacitor, `apps/mobile/src/native.ts` + плагін `apps/mobile/plugins/rodiva-native`):**
- завантаження файлів → системне «Зберегти як» (Android) або меню «Поділитися» → «Зберегти у Файли» (iOS);
- фото чи звіт «у новому вікні» → програма телефона (галерея, таблиці) або Quick Look на iPhone;
- «Друк / PDF» → системний друк Android / AirPrint;
- «Де я», «Я на полі» → нативна геолокація з дозволом телефона;
- «Прослухати» на Android → синтез мовлення телефона (у WebView Android немає Web Speech API);
- фото з камери, голосові нотатки з мікрофона, кнопка «Назад» Android, збереження даних під час згортання;
- вміст не заходить під рядок стану, виріз камери й панель жестів (`src/native.css`).

## Сервер коледжу

- **Комп’ютер:** меню «RODIVA → Сервер коледжу…» (або посилання «Підключитися до сервера коледжу» на першому екрані) →
  адреса (`192.168.1.20:8443`, `https://…`; без `https` — лише для `localhost`). Для сертифіката RODIVA коледжу
  програма до першого запиту показує відбиток SHA-256 і питає «Довіряти серверу?»; відбиток запам’ятовується
  (`connection.json` у папці даних програми) — інший сертифікат за тією ж адресою не приймається. Вікно програми
  відкриває сторінки сервера напряму; cookie сесії — з позначкою Secure.
- **Телефон:** «Налаштування → Сервер коледжу» → адреса `https://…`. Запити до сервера йдуть через нативний HTTP
  (`RodivaNative.httpRequest`, без обмежень CORS); сертифікат RODIVA коледжу треба встановити в системі телефона
  (Android довіряє встановленим користувачем сертифікатам — `network_security_config.xml`, iOS — «Довіра
  сертифікатам»). Сесія — у сховищі застосунку.
- «Працювати без сервера» повертає дані на пристрої (вони не зникали). Перевірки: `test/server.mjs` (комп’ютер) і
  `test/remote.mjs` (телефон) зі справжнім сервером: `RODIVA_TEST_SERVER=https://127.0.0.1:8443 …`.

## Як отримати готові файли (рекомендовано): GitHub Actions

Для всіх платформ збірку робить [`.github/workflows/apps.yml`](../.github/workflows/apps.yml) — на серверах GitHub з
Windows, macOS і Linux (macOS потрібен для iOS і `.dmg`).

1. Завантажте проєкт RODIVA у свій репозиторій на GitHub (можна приватний).
2. **Actions → «Застосунки RODIVA» → Run workflow.** Через 15–25 хв у результатах запуску (Artifacts) будуть
   `RODIVA-Windows`, `RODIVA-macOS`, `RODIVA-Linux`, `RODIVA-Android`, `RODIVA-iOS`.
3. Для випуску створіть тег `v0.5.1` (`git tag v0.5.1 && git push --tags`) — файли додадуться до чернетки
   GitHub Release.

Без секретів збираються **непідписані** версії — їх можна встановлювати й перевіряти, але:
- Windows SmartScreen попередить «Невідомий видавець» → «Докладніше» → «Однаково запустити»;
- macOS: перший запуск — правою кнопкою на RODIVA → «Відкрити» (або `xattr -cr /Applications/RODIVA.app`);
- Android: `…-Android-test.apk` встановлюється з файла (дозвольте «Встановлення з невідомих джерел»), але не в Google Play;
- iOS: `…-iOS-unsigned.ipa` треба підписати своїм Apple ID (Sideloadly, AltStore) — iPhone не встановлює непідписані програми.

## Підпис і магазини (секрети репозиторію)

GitHub → Settings → Secrets and variables → Actions → New repository secret:

| Секрет | Для чого |
|---|---|
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` | підписаний `.apk` і `.aab` для Google Play. Ключ: `keytool -genkeypair -v -keystore rodiva-release.jks -alias rodiva -keyalg RSA -keysize 4096 -validity 10000`, потім `base64 -w0 rodiva-release.jks`. **Збережіть ключ і паролі** — без них оновлення в Google Play неможливі |
| `IOS_CERT_P12_BASE64`, `IOS_CERT_PASSWORD`, `IOS_PROVISION_PROFILE_BASE64`, `IOS_TEAM_ID` | `.ipa` для App Store / TestFlight (потрібен Apple Developer Program, 99 $/рік): сертифікат «Apple Distribution» (.p12) і профіль App Store для `ua.rodiva.app`. Змінна `IOS_EXPORT_METHOD` (Variables) — `app-store-connect` (типово) або `ad-hoc` |
| `MAC_CERT_P12_BASE64`, `MAC_CERT_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | підпис «Developer ID Application» і нотаризація `.dmg` — macOS відкриває програму без попереджень |
| `WIN_CERT_PFX_BASE64`, `WIN_CERT_PASSWORD` | підпис коду Windows (без попередження SmartScreen) |

Ідентифікатори: Android/iOS — `ua.rodiva.app` (`apps/mobile/capacitor.config.json`), комп’ютер — `ua.rodiva.desktop`
(`apps/desktop/package.json`). Якщо в коледжу є власний домен, замініть їх **до першої публікації** (потім змінити не можна),
а також `homepage` і `author.email` у `apps/desktop/package.json`.

## Збірка на своєму комп’ютері

Спершу в корені проєкту: `npm install` (потрібен Node.js 22.12+).

### Комп’ютер

```bash
cd apps/desktop
npm install
npm start              # запустити RODIVA у вікні (розробка)
npm run dist           # інсталятори для поточної системи → apps/desktop/release/
npm run dist:win       # або окремо: dist:win, dist:mac (лише на macOS), dist:linux
xvfb-run -a node test/smoke.mjs   # перевірка зібраної програми (на Windows/macOS — без xvfb-run)
```

### Android (потрібні Android Studio або Android SDK і JDK 21)

```bash
cd apps/mobile
npm install
npm run android        # вебчастина → cap sync → налаштування проєкту → відкрити в Android Studio
# або без Android Studio:
npm run sync && cd android && ./gradlew assembleDebug    # app/build/outputs/apk/debug/app-debug.apk
```
Підписаний реліз: створіть `apps/mobile/android/keystore.properties` (`storeFile`, `storePassword`, `keyAlias`,
`keyPassword`; файл не потрапляє в git) і `./gradlew assembleRelease bundleRelease`.

### iPhone / iPad (потрібні macOS і Xcode 26+)

```bash
cd apps/mobile
npm install
npm run ios            # відкриє ios/App/App.xcodeproj; у Xcode: Signing & Capabilities → ваша Team → Run
```

### Значки й заставки

`npm run icons` у `apps/mobile` малює їх з `web/public/icons/icon.svg` (`apps/scripts/make-icons.mjs`) і
генерує всі розміри для Android та iOS; значок для комп’ютера — `apps/desktop/build/icon.png`.

### Перевірки

- `apps/desktop/test/smoke.mjs` — зібрана програма для комп’ютера: перше налаштування, демо-дані, вхід,
  резервна копія файлом, зовнішні посилання, вікно перегляду, дані після перезапуску (7 перевірок).
- `apps/mobile/test/glue.mjs` — вебчастина застосунку для телефона в Chromium з імітацією Capacitor: файли,
  друк, посилання, геолокація, «Прослухати» без speechSynthesis, «Назад», збереження під час згортання (11 перевірок).
  Нативний код Android/iOS перевіряє збірка в GitHub Actions.

## Будова

```
apps/
  scripts/prepare-web.mjs     dist/standalone/index.html → desktop/app, mobile/www (+ native.ts, native.css)
  scripts/make-icons.mjs      значки й заставки з web/public/icons/icon.svg
  desktop/                    Electron: src/main.ts, build/ (значок, entitlements macOS), test/smoke.mjs
  mobile/                     Capacitor: capacitor.config.json, src/native.ts, src/native.css,
                              android/, ios/ (нативні проєкти), plugins/rodiva-native (Java + Swift),
                              scripts/patch-native.mjs (дозволи, версія, підпис), test/glue.mjs
```

Версія застосунків береться з `package.json` у корені (0.5.1 → Android versionCode / iOS build 501).

## Обмеження

- Дані кожного застосунку — лише на цьому пристрої (як і в `index.html`). Перенесення між пристроями —
  резервна копія у файл («Налаштування → Дані на цьому пристрої»). Видалення застосунку видаляє його дані.
- Push-сповіщення, листи й Telegram — лише в серверній версії.
- Геолокація на комп’ютері залежить від служб розташування системи (Windows: «Розташування» в налаштуваннях
  конфіденційності; macOS: «Служби локації»). На Linux «Де я» може не працювати — мапа й решта функцій працюють.
- «Прослухати» потребує українського голосу в системі (Android: «Синтез мовлення Google» → українська).
