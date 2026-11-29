// «Початок роботи» на головній: кілька кроків для щойно налаштованої установки, щоб коледж почав працювати
// без інструкцій. Кожен крок перевіряється за реальними даними й сам позначається виконаним.
// Картка зникає, коли все зроблено, або її можна сховати (на цьому пристрої).
import { useEffect, useState } from 'preact/hooks';
import { useStore } from '../lib/store.js';
import { loadMapsConfig, mapsConfigStore } from '../lib/maps.js';
import { STANDALONE } from '../lib/standalone.js';
import { useApi } from '../lib/api.js';
import { currentProfile, isStaffRole } from '../lib/session.js';
import { Badge, Button, Card } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import type { MyLearning } from './today.js';

export interface StartStep {
  id: string;
  title: string;
  hint: string;
  href: string;
  done: boolean | null; // null — ще завантажується
  optional?: boolean;
}

type StepSource = (ctx: { role: string; fields: number | null }) => StartStep | null;
const extraSteps: StepSource[] = [];
/** Модулі можуть додати власні кроки (наприклад, ключ Google Maps у налаштуваннях). */
export function registerStartStep(s: StepSource): void {
  if (!extraSteps.includes(s)) extraSteps.push(s);
}

const hiddenKey = (uid: string) => `rodiva:start-hidden:${uid}`;
function readHidden(uid: string): boolean {
  try {
    return localStorage.getItem(hiddenKey(uid)) === '1';
  } catch {
    return false;
  }
}

export function GettingStarted({ fields }: { fields: number | null }) {
  const p = currentProfile()!;
  const role = p.user.role;
  const staff = isStaffRole();
  const [hidden, setHidden] = useState(() => readHidden(p.user.id));
  const groups = useApi<{ items: unknown[] }>(staff && !hidden ? '/api/v1/groups' : null);
  const stats = useApi<{ users: number; students: number }>(role === 'admin' && !hidden ? '/api/v1/admin/stats' : null);
  const maps = useStore(mapsConfigStore);
  useEffect(() => {
    if (role === 'admin' && !hidden) void loadMapsConfig();
  }, []);
  const crops = useApi<{ crops: { status: string }[] }>((role === 'admin' || role === 'agronomist') && !hidden ? '/api/v1/reference/crops' : null);
  const learning = useApi<MyLearning>(role === 'student' && p.groups.length && !hidden ? '/api/v1/me/learning' : null);
  if (hidden) return null;

  const hide = () => {
    try {
      localStorage.setItem(hiddenKey(p.user.id), '1');
    } catch {
      /* приватний режим — сховаємо до перезавантаження */
    }
    setHidden(true);
  };

  // Студент без групи: єдиний крок — код від викладача
  if (role === 'student') {
    if (!p.groups.length) {
      return (
        <Card title="Початок роботи" id="start">
          <StepList steps={[{ id: 'join', title: 'Приєднайтеся до своєї групи', hint: 'Введіть код групи, який дав викладач, — і побачите свої поля й завдання.', href: '/groups', done: false }]} />
        </Card>
      );
    }
    const l = learning.data;
    const studentSteps: StartStep[] = [
      { id: 'join', title: 'Приєднайтеся до групи', hint: p.groups.map((g) => g.name).join(', '), href: '/groups', done: true },
      { id: 'field', title: 'Відкрийте своє поле', hint: fields ? 'Межі, культура, агрокалендар і записи — усе на сторінці поля.' : 'Викладач призначить вам поле — воно з’явиться в розділі «Поля».', href: '/fields', done: fields === null ? null : fields > 0 },
      { id: 'obs', title: 'Зробіть перше спостереження', hint: 'Фото й кілька слів про те, що бачите. Без інтернету запис збережеться й надішлеться пізніше.', href: '/observations/new', done: l ? l.records.observations > 0 : null },
      { id: 'learn', title: 'Загляньте в «Навчання»', hint: 'Курси, практичні роботи й огляди полів від викладача.', href: '/learning', done: l ? l.courses.some((c) => c.lessons_done > 0) || l.assignments.some((a) => ['submitted', 'graded'].includes(a.status)) : null, optional: true }
    ];
    if (studentSteps.filter((s) => !s.optional).every((s) => s.done === true)) return null;
    return (
      <Card title="Перші кроки" id="start" actions={<Button small variant="ghost" onClick={hide}>Сховати</Button>}>
        <StepList steps={studentSteps} />
      </Card>
    );
  }
  if (!staff) return null;

  const steps: StartStep[] = [];
  if (role === 'admin') {
    steps.push({ id: 'password', title: 'Змініть стандартний пароль', hint: 'Налаштування → «Пароль» (і за бажанням «Email для входу»). Стандартний пароль знають усі, хто читав інструкцію.', href: '/settings#password', done: !currentProfile()?.user.password_default });
    steps.push({ id: 'access', title: 'Призначайте ролі новим користувачам', hint: 'Викладачі й студенти надсилають запит на доступ зі сторінки входу; ви обираєте, ким вони будуть: Адміністрування → Користувачі → «Запити на доступ».', href: '/admin?tab=users', done: stats.data ? stats.data.users > 1 : null });
    steps.push({ id: 'staff', title: 'Створіть акаунти викладачів і студентів', hint: 'Адміністрування → Користувачі → «Новий акаунт»: email, ім’я, роль і пароль, який ви повідомите людині. Пароль вона потім може змінити на свій.', href: '/admin?tab=users', done: stats.data ? stats.data.users - stats.data.students > 1 : null });
  }
  if (role === 'teacher' || role === 'admin') {
    steps.push({ id: 'group', title: 'Створіть навчальну групу', hint: 'Роздайте код групи на занятті: студенти вкажуть його в запиті на доступ, і адміністратор додасть їх до групи.', href: '/groups', done: groups.data ? groups.data.items.length > 0 : null });
  }
  steps.push({ id: 'field', title: 'Додайте перше поле', hint: 'Обведіть межі на мапі, імпортуйте файл KML/GeoJSON або введіть координати.', href: '/fields/new', done: fields === null ? null : fields > 0 });
  if (role === 'admin' || role === 'agronomist') {
    steps.push({ id: 'crops', title: 'Перевірте довідник культур', hint: 'Строки фаз і вікна збору орієнтовні — агроном звіряє їх із джерелами й затверджує.', href: '/reference', done: crops.data ? !crops.data.crops.some((c) => c.status === 'draft') : null });
  }
  if (role === 'admin' && !STANDALONE) {
    steps.push({ id: 'maps', title: 'Підключіть Google Maps', hint: 'Адміністрування → Налаштування коледжу → ключ Map Tiles API. Без ключа працює безкоштовна мапа.', href: '/admin?tab=settings', done: maps ? maps.provider === 'google' : null, optional: true });
  }
  for (const s of extraSteps) {
    const step = s({ role, fields });
    if (step) steps.push(step);
  }
  const required = steps.filter((s) => !s.optional);
  if (required.every((s) => s.done === true)) return null;
  const left = required.filter((s) => s.done !== true).length;

  return (
    <Card title="Початок роботи" id="start" actions={<Button small variant="ghost" onClick={hide}>Сховати</Button>}>
      <p class="small muted">Кілька кроків, щоб RODIVA запрацювала для вашого коледжу. Залишилось: {left}.</p>
      <StepList steps={steps} />
    </Card>
  );
}

function StepList({ steps }: { steps: StartStep[] }) {
  return (
    <ol class="list start-steps">
      {steps.map((s) => {
        return (
          <li class={s.done ? 'done' : ''}>
            <a class="row-link" href={s.href}>
              <span class={`start-mark${s.done ? ' ok' : ''}`} aria-hidden="true">{s.done ? <Icon name="check" /> : null}</span>
              <span class="grow">
                <span class="title">{s.title}</span>
                {s.optional && <> <Badge>необов’язково</Badge></>}
                <br />
                <span class="small muted">{s.hint}</span>
              </span>
              {s.done ? <Badge tone="ok">зроблено</Badge> : <Icon name="chevron" />}
            </a>
          </li>
        );
      })}
    </ol>
  );
}
