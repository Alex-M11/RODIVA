// RODIVA для Windows, macOS і Linux: автономна версія (index.html — клієнт, сервер API і база MiniSQL в одній
// сторінці) в окремому вікні Electron. Сторінка відкривається з адреси rodiva://app/index.html: так у неї
// постійне сховище (IndexedDB у папці даних застосунку), захищений контекст для мікрофона й геолокації та
// звичайні завантаження файлів з вікном «Зберегти як». Вебчастину готує apps/scripts/prepare-web.mjs.
// Або — «Сервер коледжу»: вікно відкриває спільний сервер RODIVA (лаунчер -LAN чи хостинг), і всі працюють з одними даними.
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell, systemPreferences, type MenuItemConstructorOptions, type Session, type WebContents } from 'electron';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const SCHEME = 'rodiva';
const HOST = 'app';
const ORIGIN = `${SCHEME}://${HOST}`;
const START = `${ORIGIN}/index.html`;
/** Окремий постійний розділ даних: база RODIVA, сесія, налаштування сторінки. */
const PARTITION = 'persist:rodiva';
const INDEX = path.join(app.getAppPath(), 'app', 'index.html');
const isMac = process.platform === 'darwin';

app.setName('RODIVA');
// Windows: значок і сповіщення на панелі завдань належать RODIVA, а не Electron
if (process.platform === 'win32') app.setAppUserModelId('ua.rodiva.desktop');

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

let mainWindow: BrowserWindow | null = null;

// ── сервер коледжу ──────────────────────────────────────────────────────────
interface Connection {
  /** https://192.168.1.20:8443, https://rodiva.example.org або http://localhost:8080 — без шляху */
  serverUrl: string | null;
  /** сертифікат сервера коледжу (власний CA лаунчера), якому користувач довірився: «sha256/…» як у Electron */
  fingerprint: string | null;
}
const CONNECTION_FILE = path.join(app.getPath('userData'), 'connection.json');

function loadConnection(): Connection {
  try {
    const c = JSON.parse(readFileSync(CONNECTION_FILE, 'utf8')) as Connection;
    return { serverUrl: typeof c.serverUrl === 'string' ? c.serverUrl : null, fingerprint: typeof c.fingerprint === 'string' ? c.fingerprint : null };
  } catch {
    return { serverUrl: null, fingerprint: null };
  }
}

let connection = loadConnection();

function saveConnection(c: Connection): void {
  connection = c;
  writeFileSync(CONNECTION_FILE, JSON.stringify(c, null, 2));
}

const startUrl = (): string => (connection.serverUrl ? `${connection.serverUrl}/` : START);

/** Сторінки, яким вікно RODIVA довіряє: вбудована автономна версія й сервер коледжу. */
function trustedOrigin(origin: string): boolean {
  return origin === ORIGIN || (connection.serverUrl !== null && origin === connection.serverUrl);
}

function originOf(url: string): string {
  try {
    const u = new URL(url.startsWith('blob:') ? url.slice(5) : url);
    return u.protocol === `${SCHEME}:` ? `${SCHEME}://${u.host}` : u.origin;
  } catch {
    return '';
  }
}

/** Адреси, які варто спробувати: без схеми — https, а для цього ж комп’ютера ще й http (лаунчер без -LAN). */
function serverCandidates(input: string): string[] {
  const t = String(input ?? '').trim();
  if (!t) throw new Error('Вкажіть адресу сервера');
  if (/^[a-z]+:\/\//i.test(t)) return [normalizeServer(t)];
  const https = normalizeServer(`https://${t}`);
  return /^(localhost|127\.0\.0\.1)(:|\/|$)/.test(t) ? [https, normalizeServer(`http://${t}`)] : [https];
}

function normalizeServer(input: string): string {
  const t = String(input ?? '').trim();
  if (!t) throw new Error('Вкажіть адресу сервера');
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw new Error('Це не схоже на адресу сервера. Приклад: https://192.168.1.20:8443');
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('Потрібна захищена адреса https://… (у мережі коледжу — з портом 8443). Без https працює лише сервер на цьому ж комп’ютері: http://localhost:8080');
  }
  return u.origin;
}

/** Сертифікат сервера: відбиток у форматі Electron (sha256/base64 від DER) і чи довіряє йому загальний перелік центрів. */
function peerCertificate(url: string): Promise<{ fingerprint: string; issuer: string; trusted: boolean }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: u.hostname, port: Number(u.port) || 443, servername: /^[\d.]+$/.test(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false, timeout: 10000 }, () => {
      const cert = sock.getPeerCertificate(true);
      const trusted = sock.authorized;
      sock.end();
      if (!cert?.raw) return reject(new Error('сервер не надав сертифікат'));
      resolve({ fingerprint: `sha256/${createHash('sha256').update(cert.raw).digest('base64')}`, issuer: String(cert.issuer?.CN ?? ''), trusted });
    });
    sock.on('error', reject);
    sock.on('timeout', () => {
      sock.destroy();
      reject(new Error('сервер не відповідає'));
    });
  });
}

async function checkServer(ses: Session, url: string): Promise<void> {
  // перенаправлення не виконуються: сервер RODIVA відповідає на перевірку напряму, а «сервер», що відсилає на іншу
  // адресу, міг би непомітно підмінити програму стороннім сайтом. Додатково — кінцева адреса того самого джерела.
  const redirected = () => new Error(`Сервер ${url} перенаправляє на іншу адресу. Підключіться за точною адресою, яку дав адміністратор.`);
  const r = await ses.fetch(`${url}/api/v1/setup/status`, { headers: { accept: 'application/json' }, redirect: 'manual' }).catch((e: Error) => {
    // Electron у режимі manual скасовує перенаправлення помилкою — запит на іншу адресу не надсилається
    throw /redirect/i.test(e.message) ? redirected() : e;
  });
  if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) throw redirected();
  let finalOrigin = '';
  try {
    finalOrigin = new URL(r.url || url).origin;
  } catch {
    /* порожньо */
  }
  if (finalOrigin !== new URL(url).origin) throw new Error(`Сервер ${url} перенаправляє на іншу адресу (${finalOrigin || 'невідомо'}). Підключіться за адресою, яку дав адміністратор.`);
  let st: { needed?: boolean } | null = null;
  try {
    st = (await r.json()) as { needed?: boolean };
  } catch {
    /* не JSON */
  }
  if (!r.ok || !st || typeof st.needed !== 'boolean') throw new Error(`За адресою ${url} не сервер RODIVA (відповідь ${r.status}).`);
  if (st.needed) throw new Error('На сервері ще не пройдено перше налаштування. Відкрийте RODIVA на комп’ютері коледжу й завершіть його.');
}

/** Підключитися: перевірити, що це RODIVA, за потреби — довіритися сертифікату коледжу, і відкрити сервер у вікні. */
async function connectTo(input: string): Promise<void> {
  const candidates = serverCandidates(input);
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await connectToUrl(candidates[i]);
    } catch (e) {
      if (i === candidates.length - 1 || !/не відповідає/.test((e as Error).message)) throw e;
    }
  }
}

async function connectToUrl(url: string): Promise<void> {
  const ses = session.fromPartition(PARTITION);
  let fingerprint = connection.serverUrl === url ? connection.fingerprint : null;
  if (url.startsWith('https:')) {
    // Довіру вирішуємо ДО першого запиту вікна: Chromium запам’ятовує невдалу перевірку сертифіката.
    let peer;
    try {
      peer = await peerCertificate(url);
    } catch (e) {
      throw new Error(`Сервер ${url} не відповідає (${(e as Error).message}). Перевірте адресу й що комп’ютер з RODIVA ввімкнено.`);
    }
    if (!peer.trusted && peer.fingerprint !== fingerprint) {
      // власний сертифікат RODIVA коледжу (лаунчер -LAN): довіряємо після підтвердження відбитка
      const hex = Buffer.from(peer.fingerprint.slice(7), 'base64').toString('hex').toUpperCase().match(/.{2}/g)!.join(':');
      const choice = await dialog.showMessageBox(mainWindow!, {
        type: 'question',
        title: 'Сертифікат сервера коледжу',
        message: `Довіряти серверу ${url}?`,
        detail:
          `Сервер має власний сертифікат${peer.issuer ? ` («${peer.issuer}»)` : ''}, не від загальновідомого центру — так працює RODIVA в мережі коледжу.\n\n` +
          `Відбиток SHA-256:\n${hex}\n\nЗвірте його з рядком «Відбиток SHA-256 сертифіката сервера» у вікні RODIVA на комп’ютері коледжу (або в адміністратора). Не збігається — натисніть «Скасувати»: хтось може підмінювати сервер. RODIVA запам’ятає саме цей сертифікат.`,
        buttons: ['Довіряти й підключитися', 'Скасувати'],
        // типова дія (Enter) — скасувати: довіра лише після свідомої звірки відбитка
        defaultId: 1,
        cancelId: 1
      });
      if (choice.response !== 0) throw new Error('Підключення скасовано');
    }
    fingerprint = peer.trusted ? null : peer.fingerprint;
  }
  const previous = connection;
  connection = { serverUrl: url, fingerprint };
  installVerifyProc(ses);
  try {
    await checkServer(ses, url);
  } catch (e) {
    connection = previous;
    installVerifyProc(ses);
    throw e;
  }
  saveConnection({ serverUrl: url, fingerprint });
  await ses.clearStorageData({ origin: url, storages: ['serviceworkers', 'cachestorage'] }).catch(() => undefined);
  void mainWindow?.loadURL(startUrl());
}

function disconnect(): void {
  saveConnection({ serverUrl: null, fingerprint: null });
  void mainWindow?.loadURL(`${START}#/login`);
}

ipcMain.on('rodiva:server-url', (e) => {
  e.returnValue = trustedOrigin(originOf(e.senderFrame?.url ?? '')) ? connection.serverUrl : null;
});
ipcMain.handle('rodiva:connect', async (e, url: string) => {
  if (!trustedOrigin(originOf(e.senderFrame?.url ?? ''))) throw new Error('Недозволений запит');
  await connectTo(url);
});
ipcMain.handle('rodiva:disconnect', (e) => {
  if (!trustedOrigin(originOf(e.senderFrame?.url ?? ''))) throw new Error('Недозволений запит');
  disconnect();
});

// ── одна копія програми ─────────────────────────────────────────────────────
// Дані RODIVA працюють лише в одному вікні (як і в одній вкладці браузера), тож друга копія лише показує першу.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.whenReady().then(start, (e) => {
    dialog.showErrorBox('RODIVA не вдалося запустити', String(e?.stack ?? e));
    app.quit();
  });
}

function isAppUrl(url: string): boolean {
  return trustedOrigin(originOf(url));
}

function isExternal(url: string): boolean {
  return /^(https?|mailto|tel):/i.test(url);
}

function openExternal(url: string): void {
  shell.openExternal(url).catch((e) => console.warn('[RODIVA] не вдалося відкрити посилання', url, e));
}

/**
 * Власний сертифікат сервера коледжу — лише той, якому користувач довірився (відбиток збережено). Повторне
 * встановлення скидає запам’ятовані Chromium результати перевірки — після зміни довіри вони вже неактуальні.
 */
function installVerifyProc(ses: Session): void {
  ses.setCertificateVerifyProc((req, callback) => {
    const server = connection.serverUrl ? new URL(connection.serverUrl) : null;
    if (server && connection.fingerprint && req.hostname === server.hostname && req.certificate.fingerprint === connection.fingerprint) return callback(0);
    callback(-3);
  });
}

// ── сесія: сторінка, дозволи, завантаження ───────────────────────────────────
function setupSession(ses: Session): void {
  ses.protocol.handle(SCHEME, async (req) => {
    const { host, pathname } = new URL(req.url);
    if (host !== HOST || (pathname !== '/' && pathname !== '/index.html')) return new Response('Не знайдено', { status: 404 });
    return net.fetch(pathToFileURL(INDEX).toString());
  });

  installVerifyProc(ses);

  // мікрофон (голосові нотатки), геолокація («Де я»), копіювання й повний екран — лише для сторінок RODIVA
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (!trustedOrigin(originOf(details.requestingUrl ?? ''))) return callback(false);
    if (permission === 'media') {
      const media = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
      const audioOnly = media.every((t) => t === 'audio');
      if (!audioOnly) return callback(false);
      if (isMac && systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
        systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
        return;
      }
      return callback(true);
    }
    callback(['geolocation', 'clipboard-sanitized-write', 'fullscreen'].includes(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => trustedOrigin(originOf(origin)) && ['media', 'geolocation', 'clipboard-sanitized-write', 'fullscreen'].includes(permission));

  // звіти, резервні копії, календар .ics — звичайне вікно «Зберегти як» з папкою «Завантаження»
  ses.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({
      title: 'Зберегти файл RODIVA',
      buttonLabel: 'Зберегти',
      defaultPath: path.join(app.getPath('downloads'), item.getFilename())
    });
  });
}

// ── вікна ───────────────────────────────────────────────────────────────────
const webPreferences = {
  partition: PARTITION,
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  spellcheck: true
};

/** Перегляд файлу з RODIVA (фото, звіт) в окремому вікні — як «відкрити в новій вкладці» у браузері. */
function openViewer(url: string): void {
  const viewer = new BrowserWindow({ width: 1000, height: 760, autoHideMenuBar: true, title: 'RODIVA', webPreferences });
  void viewer.loadURL(url);
}

function guard(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    // RODIVA спершу відкриває порожнє вікно, а потім дає йому файл (blob:) — так браузер не блокує спливне вікно
    if (url === 'about:blank' || (url.startsWith('blob:') && isAppUrl(url))) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 1000, height: 760, autoHideMenuBar: true, title: 'RODIVA', webPreferences } };
    }
    if (isExternal(url)) openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (e, url) => {
    if (!url.startsWith('blob:') && isAppUrl(url)) return;
    // головне вікно не залишає RODIVA: файли — в окремому вікні, сайти — у браузері
    if (url.startsWith('blob:') && isAppUrl(url) && contents === mainWindow?.webContents) {
      e.preventDefault();
      openViewer(url);
      return;
    }
    if (isAppUrl(url)) return;
    e.preventDefault();
    if (isExternal(url)) openExternal(url);
  });
  // перенаправлення сервера (HTTP 3xx) не проходить через will-navigate: без цього сторонній сайт міг би відкритися
  // у вікні RODIVA, якщо сервер (чи хтось на шляху) відповість перенаправленням за межі дозволеного джерела
  contents.on('will-redirect', (e, legacyUrl) => {
    const url = (e as unknown as { url?: string }).url ?? legacyUrl;
    if (isAppUrl(url) && !url.startsWith('blob:')) return;
    // не відкриваємо й у браузері: перенаправлення ініціює сервер, а не людина
    e.preventDefault();
    console.warn('[RODIVA] перенаправлення за межі RODIVA заблоковано:', url);
  });
  contents.on('will-attach-webview', (e) => e.preventDefault());
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 360,
    minHeight: 520,
    title: 'RODIVA',
    show: false,
    backgroundColor: '#f6f5f0',
    icon: path.join(app.getAppPath(), 'build', 'icon.png'),
    webPreferences
  });
  win.once('ready-to-show', () => win.show());

  // Перед закриттям — зберегти останні зміни в базі (автономна версія зберігає їх із затримкою 0,4 с)
  let saved = false;
  win.on('close', (e) => {
    if (saved || win.webContents.isCrashed()) return;
    e.preventDefault();
    const save = win.webContents
      .executeJavaScript('globalThis.__RODIVA_LOCAL__ ? globalThis.__RODIVA_LOCAL__.save().then(() => true) : true', true)
      .catch(() => false);
    const timeout = new Promise((r) => setTimeout(r, 5000));
    void Promise.race([save, timeout])
      .then(() => win.webContents.session.flushStorageData())
      .finally(() => {
        saved = true;
        win.close();
      });
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'error',
      title: 'RODIVA',
      message: 'Сторінка RODIVA несподівано закрилася.',
      detail: 'Збережені дані не втрачено. Відкрити RODIVA знову?',
      buttons: ['Відкрити знову', 'Закрити'],
      defaultId: 0,
      cancelId: 1
    });
    if (choice === 0) void win.loadURL(startUrl());
    else win.destroy();
  });

  // сервер коледжу недоступний (комп’ютер вимкнено, інша мережа): пояснити й запропонувати вихід
  win.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || !connection.serverUrl || !url.startsWith(connection.serverUrl)) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      title: 'RODIVA',
      message: 'Сервер коледжу недоступний',
      detail: `${connection.serverUrl}\n${description}\n\nПеревірте, що комп’ютер з RODIVA ввімкнено й запущено, а цей комп’ютер — у мережі коледжу.`,
      buttons: ['Спробувати ще', 'Змінити сервер', 'Працювати без сервера'],
      defaultId: 0,
      cancelId: 0
    });
    if (choice === 0) setTimeout(() => void win.loadURL(startUrl()), 300);
    else if (choice === 1) void win.loadURL(`${START}#/connect`);
    else disconnect();
  });

  void win.loadURL(startUrl());
  return win;
}

/** Перейти на сторінку RODIVA (маршрути в хеші адреси: #/settings). */
/** Перейти на сторінку RODIVA: в автономній версії маршрут — у хеші (#/settings), на сервері — у шляху. */
function go(route: string): void {
  if (!mainWindow) return;
  if (connection.serverUrl && originOf(mainWindow.webContents.getURL()) === connection.serverUrl) void mainWindow.loadURL(`${connection.serverUrl}${route}`);
  else void mainWindow.webContents.executeJavaScript(`location.hash = ${JSON.stringify(route)}`, true);
  mainWindow.show();
}

function showAbout(): void {
  void dialog.showMessageBox({
    type: 'info',
    title: 'Про RODIVA',
    message: `RODIVA ${app.getVersion()}`,
    detail:
      'Навчальна платформа цифрової агрономії: поля на мапі, посів, спостереження, агрокалендар, навчання.\n\n' +
      'Це автономна версія: програма й база даних працюють на цьому комп’ютері, без сервера. ' +
      'Для спільної роботи групи використовуйте серверну версію (лаунчер RODIVA).\n\n' +
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
    buttons: ['Гаразд']
  });
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: 'RODIVA',
            submenu: [
              { label: 'Про RODIVA', click: showAbout },
              { type: 'separator' },
              { role: 'services', label: 'Служби' },
              { type: 'separator' },
              { role: 'hide', label: 'Сховати RODIVA' },
              { role: 'hideOthers', label: 'Сховати інші' },
              { role: 'unhide', label: 'Показати всі' },
              { type: 'separator' },
              { role: 'quit', label: 'Вийти з RODIVA' }
            ]
          } satisfies MenuItemConstructorOptions
        ]
      : []),
    {
      label: 'Файл',
      submenu: [
        { label: 'Сервер коледжу…', click: () => void mainWindow?.loadURL(`${START}#/connect`) },
        { label: 'Налаштування й резервні копії…', click: () => go('/settings') },
        { label: 'Друк…', accelerator: 'CmdOrCtrl+P', click: () => mainWindow?.webContents.print({}) },
        { type: 'separator' },
        isMac ? { role: 'close', label: 'Закрити вікно' } : { role: 'quit', label: 'Вийти' }
      ]
    },
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Скасувати' },
        { role: 'redo', label: 'Повторити' },
        { type: 'separator' },
        { role: 'cut', label: 'Вирізати' },
        { role: 'copy', label: 'Копіювати' },
        { role: 'paste', label: 'Вставити' },
        { role: 'selectAll', label: 'Виділити все' }
      ]
    },
    {
      label: 'Вигляд',
      submenu: [
        { role: 'reload', label: 'Оновити сторінку' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Звичайний розмір' },
        { role: 'zoomIn', label: 'Збільшити' },
        { role: 'zoomOut', label: 'Зменшити' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'На весь екран' },
        { type: 'separator' },
        { role: 'toggleDevTools', label: 'Інструменти розробника' }
      ]
    },
    ...(isMac ? [{ role: 'windowMenu', label: 'Вікно' } satisfies MenuItemConstructorOptions] : []),
    {
      label: 'Довідка',
      role: 'help',
      submenu: [
        { label: 'Початок роботи', click: () => go('/') },
        { label: 'Налаштування й дані', click: () => go('/settings') },
        ...(isMac ? [] : [{ type: 'separator' } satisfies MenuItemConstructorOptions, { label: 'Про RODIVA', click: showAbout }])
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function start(): void {
  setupSession(session.fromPartition(PARTITION));
  app.on('web-contents-created', (_e, contents) => guard(contents));
  buildMenu();
  mainWindow = createWindow();

  app.on('activate', () => {
    if (!mainWindow) mainWindow = createWindow();
  });
}

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
