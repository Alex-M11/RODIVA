// Доступність (налаштування + заява) і політика конфіденційності — доступні й без входу.
import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { prefsStore, resetPrefs, setPrefs } from '../lib/prefs.js';
import { useStore } from '../lib/store.js';
import { session } from '../lib/session.js';
import { Button, Card, Checkbox, Select } from '../components/ui.js';
import { Logo } from '../components/icons.js';
import { useSetupStatus } from './setup.js';

export function PublicFrame({ title, children }: { title: string; children: ComponentChildren }) {
  const s = useStore(session);
  useEffect(() => {
    document.title = `${title} · RODIVA`;
  }, [title]);
  if (s.status === 'auth') {
    return (
      <div>
        <div class="page-head"><h1 id="page-title" tabIndex={-1}>{title}</h1></div>
        {children}
      </div>
    );
  }
  return (
    <main id="main" class="container" style="padding:16px;max-width:900px">
      <p><a href="/login" class="brand" style="display:inline-flex"><Logo /> RODIVA</a></p>
      <h1 id="page-title" tabIndex={-1}>{title}</h1>
      {children}
      <p><a href="/login">← До входу</a></p>
    </main>
  );
}

const iwOn = () => document.querySelector('meta[name="rodiva-inclusiveweb"]')?.getAttribute('content') === 'on';

export function AccessibilityPage() {
  const p = useStore(prefsStore);
  return (
    <PublicFrame title="Доступність">
      <div class="grid-2">
        <Card title="Налаштування відображення" id="a11y-settings">
          <Select label="Тема" value={p.theme} onChange={(v) => setPrefs({ theme: v as any })} options={[{ value: 'system', label: 'Як у системі' }, { value: 'light', label: 'Світла' }, { value: 'dark', label: 'Темна' }]} />
          <Select label="Розмір тексту" value={p.textSize} onChange={(v) => setPrefs({ textSize: v as any })} options={[{ value: 'md', label: 'Звичайний' }, { value: 'lg', label: 'Великий' }, { value: 'xl', label: 'Дуже великий' }]} />
          <Checkbox checked={p.fieldMode} onChange={(v) => setPrefs({ fieldMode: v })} label="Польовий режим (великі кнопки, контраст на сонці)" />
          <Checkbox checked={p.highContrast} onChange={(v) => setPrefs({ highContrast: v })} label="Підвищений контраст меж і другорядного тексту" />
          <Checkbox checked={p.readableFont} onChange={(v) => setPrefs({ readableFont: v })} label="Читабельний шрифт і збільшені інтервали" />
          <Checkbox checked={p.underlineLinks} onChange={(v) => setPrefs({ underlineLinks: v })} label="Підкреслювати всі посилання" />
          <Checkbox checked={p.reduceMotion} onChange={(v) => setPrefs({ reduceMotion: v })} label="Менше анімації" />
          <Button onClick={resetPrefs}>Скинути налаштування</Button>
          <p class="small muted" style="margin-top:8px">Налаштування зберігаються на цьому пристрої.</p>
        </Card>
        <Card title="Панель доступності InclusiveWeb" id="iw">
          {iwOn() ? (
            <p>На сайті підключено панель доступності InclusiveWeb: кнопка панелі в куті екрана відкриває додаткові інструменти (контраст, розмір шрифту, озвучення тощо). Вона доповнює вбудовані налаштування RODIVA.</p>
          ) : (
            <p>Панель InclusiveWeb у цьому розгортанні не підключено. Адміністратор може ввімкнути її змінною <code>INCLUSIVEWEB_ID</code>. Вбудовані налаштування ліворуч працюють завжди, також офлайн.</p>
          )}
        </Card>
      </div>
      <Card title="Заява про доступність" id="statement">
        <p>RODIVA прагне відповідати рівню <strong>AA</strong> стандарту <strong>WCAG 2.2</strong> (і ДСТУ EN 301 549 для вебзастосунків).</p>
        <h3>Що зроблено</h3>
        <ul>
          <li>Повна робота з клавіатури, видимий фокус, посилання «Перейти до основного вмісту», логічний порядок заголовків.</li>
          <li>Підписи для всіх полів форм; помилки пов’язані з полями й оголошуються програмам зчитування з екрана.</li>
          <li>Контраст тексту не нижче 4,5:1 (перевіряється автоматичним аудитом), окремі світла, темна й польова теми.</li>
          <li>Розмір цілей дотику не менше 44×44 px (у польовому режимі — 56 px).</li>
          <li>Вміст масштабується до 400 % і працює на ширині 320 px без горизонтального прокручування.</li>
          <li>Карта — допоміжна: усі дії з полями доступні списком і кнопками; кольори на карті дублюються текстом.</li>
          <li>Повідомлення про стан (синхронізація, збереження) оголошуються через live-регіони.</li>
          <li>Графіки (NDVI, звіти) мають таблицю значень; зони поля підписані числом і назвою частини, а не лише кольором.</li>
          <li>Голосова нотатка — лише доповнення: опис спостереження завжди вводиться текстом.</li>
        </ul>
        <h3>Відомі обмеження</h3>
        <ul>
          <li>Малювання меж поля на карті потребує вказівного пристрою або GPS; альтернативи — імпорт меж з файла GeoJSON/KML («Поля → Імпорт меж») або введення площі вручну з причиною.</li>
          <li>Тайли карти (OpenStreetMap / Esri) надаються сторонніми сервісами й не мають текстового опису.</li>
        </ul>
        <p>Знайшли бар’єр? Напишіть адміністратору коледжу — ми виправимо його в найближчому оновленні.</p>
      </Card>
    </PublicFrame>
  );
}

/** Реквізити з «Адміністрування → Налаштування коледжу → Захист персональних даних». */
function PrivacyController() {
  const p = useSetupStatus()?.privacy;
  if (!p || (!p.officer && !p.contact)) {
    return <p class="small muted">Володілець даних: {p?.controller ?? 'заклад освіти, що використовує RODIVA'}. Контакти відповідальної особи ще не вказано — зверніться до адміністратора коледжу.</p>;
  }
  return (
    <ul class="list">
      {p.controller && <li><strong>Володілець даних:</strong> {p.controller}</li>}
      {p.officer && <li><strong>Відповідальна особа:</strong> {p.officer}</li>}
      {p.contact && <li><strong>Контакти для запитів:</strong> {p.contact}</li>}
      {p.address && <li><strong>Адреса:</strong> {p.address}</li>}
    </ul>
  );
}

function PrivacyRetention() {
  const r = useSetupStatus()?.privacy?.retention;
  return <p class="small">{r ? <><strong>Строки зберігання:</strong> {r}</> : 'Строк зберігання: навчальні дані — на час навчання та строк, визначений політикою коледжу; журнали безпеки — обмежений строк. Після нього дані видаляються або знеособлюються.'}</p>;
}

export function PrivacyPage() {
  return (
    <PublicFrame title="Політика конфіденційності">
      <Card title="Коротко" id="short">
        <p>RODIVA обробляє лише дані, потрібні для навчання й польової практики (Закон України «Про захист персональних даних», принцип мінімізації). Дані не продаються й не використовуються для реклами.</p>
        <PrivacyController />
      </Card>
      <Card title="Які дані й навіщо" id="data">
        <div class="table-wrap">
          <table>
            <thead><tr><th scope="col">Категорія</th><th scope="col">Приклад</th><th scope="col">Навіщо</th><th scope="col">Захист</th></tr></thead>
            <tbody>
              <tr><th scope="row">Акаунт</th><td>ім’я, email, рік навчання</td><td>вхід, групи</td><td>мінімізація; дату народження не збираємо</td></tr>
              <tr><th scope="row">Навчальні дані</th><td>записи, роботи, оцінки</td><td>навчання, прогрес</td><td>доступ лише ролям, журнал доступу</td></tr>
              <tr><th scope="row">Фото</th><td>фото поля, рослин</td><td>спостереження, ШІ-підказки</td><td>метадані EXIF/GPS видаляються; доступ за правами до поля</td></tr>
              <tr><th scope="row">Геодані</th><td>межі полів, геоточки</td><td>карта, погода</td><td>точні координати не публікуються; геоточка — лише з дозволу</td></tr>
              <tr><th scope="row">Аудит</th><td>IP, пристрій, дії</td><td>безпека</td><td>обмежений адмін-доступ, журнал лише для додавання</td></tr>
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="Інтеграції" id="integrations">
        <ul>
          <li><strong>Погода</strong> (Open-Meteo): передаються лише приблизні координати центру поля.</li>
          <li><strong>ШІ-розпізнавання</strong>: фото надсилається зовнішньому сервісу лише якщо адміністратор його ввімкнув; фото без EXIF. Використання фото для дотренування моделі — тільки за окремою згодою (вимкнено за замовчуванням).</li>
          <li><strong>ШІ-консультант</strong>: працює, лише якщо адміністратор його підключив — до Google Gemini (хмара; лише для користувачів від 18 років) або до власної моделі коледжу. Передаються ваше питання й узагальнений опис обраного поля (культура, фаза, ґрунт, попередники, область) — без назви поля, координат, кадастрового номера, імен і нотаток. Розмова не зберігається на сервері (лише факт запиту для щоденного ліміту) і зникає після виходу чи перезавантаження сторінки.</li>
          <li><strong>Озвучування</strong> («Прослухати»): текст читає голос вашого пристрою — нікуди не надсилається.</li>
          <li><strong>Мапа Google</strong>: якщо підключена, Google отримує запити фрагментів мапи для ділянки, яку ви переглядаєте, — без ваших даних і cookie RODIVA.</li>
          <li><strong>Сповіщення</strong> (Web Push, email, Telegram): лише за вашим вибором; кожен лист має посилання для відписки.</li>
          <li><strong>Супутникові знімки</strong> (каталог STAC): запит містить межі поля без персональних даних.</li>
          <li><strong>InclusiveWeb</strong> (панель доступності): якщо підключена, завантажується зі стороннього сервера.</li>
        </ul>
      </Card>
      <Card title="Ваші права" id="rights">
        <ul>
          <li>Завантажити свої дані (Налаштування → Мої дані).</li>
          <li>Подати запит на виправлення або видалення — його опрацьовує адміністратор за політикою коледжу.</li>
          <li>Відкликати необов’язкові дозволи: геолокація, сповіщення, використання фото для ШІ.</li>
          <li>Завершити сесії на загублених пристроях.</li>
        </ul>
        <PrivacyRetention />
      </Card>
    </PublicFrame>
  );
}
