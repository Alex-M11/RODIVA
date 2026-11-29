// ШІ-консультант: розмова з моделлю, яку підключив адміністратор (Gemini або власна модель коледжу).
// Ключ — лише на сервері; користувач бачить, які дані про поле підуть моделі; розмова живе лише в цій вкладці.
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { errorMessage, fieldErrors, get, patch, post, useApi } from '../lib/api.js';
import { useLocation } from '../lib/router.js';
import { currentProfile, logoutHooks } from '../lib/session.js';
import { onlineStore } from '../lib/online.js';
import { useStore } from '../lib/store.js';
import { STANDALONE } from '../lib/standalone.js';
import { parseRich, type Block, type ChatTurn, type Inline, CONSULTANT_LIMITS, GEMINI_MODELS } from '../../../shared/src/consultant.js';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, PageHead, Select, Spinner, TextArea, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { SpeakButton } from '../components/speak.js';

interface Status {
  available_here: boolean;
  enabled: boolean;
  allowed: boolean;
  audience: 'all' | 'staff';
  provider: 'off' | 'gemini' | 'openai';
  provider_label: string;
  external: string | null;
  model: string | null;
  daily_limit: number;
  used_24h: number;
}

// ── Показ відповіді (без HTML) ──────────────────────────────────────────────
function Inl({ parts }: { parts: Inline[] }) {
  return <>{parts.map((p) => (p.t === 'b' ? <strong>{p.s}</strong> : p.t === 'i' ? <em>{p.s}</em> : p.t === 'code' ? <code>{p.s}</code> : p.s))}</>;
}

export function RichText({ text }: { text: string }) {
  const blocks: Block[] = parseRich(text);
  return (
    <div class="rich">
      {blocks.map((b) =>
        b.kind === 'h' ? <p class="rich-h"><strong><Inl parts={b.inl} /></strong></p>
          : b.kind === 'p' ? <p><Inl parts={b.inl} /></p>
            : b.kind === 'ul' ? <ul>{b.items.map((i) => <li><Inl parts={i} /></li>)}</ul>
              : <ol start={b.start}>{b.items.map((i) => <li><Inl parts={i} /></li>)}</ol>
      )}
    </div>
  );
}

// ── Розмова зберігається лише в пам’яті вкладки (і лише для поточного користувача) ──
interface Msg extends ChatTurn { id: number; truncated?: boolean; error?: boolean }
let memory: { userId: string; fieldId: string; msgs: Msg[] } | null = null;
let msgSeq = 0;
// вихід — розмова зникає з пам’яті вкладки
logoutHooks.push(async () => {
  memory = null;
});

const SUGGESTIONS = [
  'Що варто перевірити на полі цього тижня?',
  'Як відрізнити септоріоз від бурої іржі на пшениці?',
  'Поясни фази BBCH для кукурудзи простими словами',
  'Які попередники найкращі для озимої пшениці й чому?'
];

export function ConsultantPage() {
  const me = currentProfile()!;
  const loc = useLocation();
  const online = useStore(onlineStore);
  const status = useApi<Status>(STANDALONE ? null : '/api/v1/consultant/status');
  const fields = useApi<{ items: Array<{ id: string; name: string }> }>(STANDALONE ? null : '/api/v1/fields');
  const initialField = loc.query.get('field') ?? (memory?.userId === me.user.id ? memory.fieldId : '');
  const [fieldId, setFieldId] = useState(initialField);
  const [msgs, setMsgs] = useState<Msg[]>(memory?.userId === me.user.id ? memory.msgs : []);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [ctx, setCtx] = useState<{ text: string; field_name: string } | null>(null);
  const [usage, setUsage] = useState<{ used: number; limit: number } | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    memory = { userId: me.user.id, fieldId, msgs };
  }, [msgs, fieldId]);
  useEffect(() => {
    setCtx(null);
    if (!fieldId || STANDALONE) return;
    get<{ text: string; field_name: string }>(`/api/v1/consultant/context?field_id=${encodeURIComponent(fieldId)}`).then(setCtx).catch(() => setCtx(null));
  }, [fieldId]);
  useEffect(() => {
    if (status.data) setUsage({ used: status.data.used_24h, limit: status.data.daily_limit });
  }, [status.data]);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end', behavior: 'smooth' });
  }, [msgs.length, busy]);

  if (STANDALONE) {
    return (
      <div>
        <PageHead title="ШІ-консультант" />
        <Alert tone="info">
          ШІ-консультант працює у версії, запущеній лаунчером RODIVA: ключ доступу до моделі зберігається на сервері коледжу й не
          потрапляє в браузер. У версії-файлі скористайтеся визначником і довідниками.
        </Alert>
      </div>
    );
  }
  if (status.loading && !status.data) return <Spinner />;
  if (!status.data) return <ErrorBox error={status.error} onRetry={status.reload} />;
  const s = status.data;

  const send = async (q: string) => {
    const question = q.trim();
    if (!question || busy) return;
    const history: Msg[] = [...msgs.filter((m) => !m.error), { id: ++msgSeq, role: 'user', text: question }];
    // історія — останні повідомлення в межах ліміту запиту
    let turns = history.map(({ role, text: t }) => ({ role, text: t }));
    while (turns.length > CONSULTANT_LIMITS.maxMessages || turns.reduce((a, t) => a + t.text.length, 0) > CONSULTANT_LIMITS.maxTotalChars) turns = turns.slice(2);
    setMsgs(history);
    setText('');
    setBusy(true);
    try {
      const r = await post<{ reply: string; truncated: boolean; used_24h: number; daily_limit: number }>('/api/v1/consultant/chat', { messages: turns, field_id: fieldId || null });
      setMsgs([...history, { id: ++msgSeq, role: 'assistant', text: r.reply, truncated: r.truncated }]);
      setUsage({ used: r.used_24h, limit: r.daily_limit });
    } catch (e) {
      setMsgs([...history, { id: ++msgSeq, role: 'assistant', text: errorMessage(e), error: true }]);
    } finally {
      setBusy(false);
    }
  };

  const fieldOptions = [{ value: '', label: 'Без поля — загальне питання' }, ...(fields.data?.items ?? []).map((f) => ({ value: f.id, label: f.name }))];
  const isAdmin = me.user.role === 'admin';

  return (
    <div class="consultant">
      <PageHead title="ШІ-консультант" actions={msgs.length ? <Button small variant="ghost" icon="trash" onClick={() => setMsgs([])}>Нова розмова</Button> : undefined} />
      {!s.enabled ? (
        <Empty icon="chat">
          ШІ-консультанта ще не підключено.{' '}
          {isAdmin ? <>Підключіть його в <a href="/admin?tab=settings#consultant">«Адміністрування → Налаштування коледжу»</a> — Google Gemini або власну модель коледжу.</> : 'Зверніться до адміністратора RODIVA.'}
        </Empty>
      ) : !s.allowed ? (
        <Alert tone="info">У цьому коледжі ШІ-консультант доступний викладачам і агроному. Скористайтеся визначником або запитайте викладача.</Alert>
      ) : (
        <>
          <Alert tone="warn" icon="info">
            Відповіді ШІ — навчальна підказка, не рішення: перевіряйте їх у полі й з агрономом. Препарати й норми — лише з
            Державного реєстру (розділ <a href="/registry">«Захист рослин»</a>) і етикетки. Не пишіть імен, телефонів та інших персональних даних.
          </Alert>
          <div class="consultant-head">
            <Select label="Поле для контексту" value={fieldId} onChange={setFieldId} options={fieldOptions} />
            <p class="small muted">
              {s.external ? <>Питання обробляє <strong>{s.external}</strong>{s.model ? ` (${s.model})` : ''}.</> : <>Питання обробляє власна модель коледжу{s.model ? ` (${s.model})` : ''} — дані не виходять за межі мережі коледжу.</>}{' '}
              {usage && <>Сьогодні: {usage.used} з {usage.limit} відповідей.</>}
            </p>
          </div>
          {ctx && (
            <details class="howto">
              <summary>Що ШІ дізнається про поле «{ctx.field_name}»</summary>
              <pre class="small" style="white-space:pre-wrap">{ctx.text}</pre>
              <p class="small muted">Назва поля, координати, кадастровий номер, імена й нотатки моделі не передаються.</p>
            </details>
          )}
          <div class="chat" role="log" aria-live="polite" aria-label="Розмова з ШІ-консультантом">
            {!msgs.length && (
              <div class="chat-empty">
                <p class="muted">Поставте питання про культури, фази розвитку, живлення чи захист рослин. Наприклад:</p>
                <div class="chip-row">
                  {SUGGESTIONS.map((q) => <button type="button" class="chip" onClick={() => void send(q)} disabled={!online}>{q}</button>)}
                </div>
              </div>
            )}
            {msgs.map((m) => (
              <div class={`bubble ${m.role === 'user' ? 'me' : 'ai'}${m.error ? ' error' : ''}`} key={m.id}>
                <span class="sr-only">{m.role === 'user' ? 'Ви:' : 'ШІ:'}</span>
                {m.role === 'user' || m.error ? <p>{m.text}</p> : <RichText text={m.text} />}
                {m.truncated && <p class="small muted">Відповідь обрізано за довжиною — попросіть «продовж».</p>}
                {m.role === 'assistant' && !m.error && (
                  <div class="bubble-actions">
                    <SpeakButton text={m.text} />
                    <Button small variant="ghost" icon="copy" onClick={() => void navigator.clipboard?.writeText(m.text).then(() => toast('Скопійовано'), () => toast('Не вдалося скопіювати', 'error'))}>Копіювати</Button>
                  </div>
                )}
              </div>
            ))}
            {busy && <div class="bubble ai"><Spinner label="ШІ думає…" /></div>}
            <div ref={endRef} />
          </div>
          <form class="chat-input" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
            <TextArea label="Ваше питання" value={text} onInput={setText} rows={2} maxLength={CONSULTANT_LIMITS.maxMessageChars}
              hint={!online ? 'Немає з’єднання з сервером — надішліть, коли з’єднання повернеться.' : undefined} />
            <Button type="submit" variant="primary" icon="chat" busy={busy} disabled={!online || !text.trim() || (usage ? usage.used >= usage.limit : false)}>Надіслати</Button>
          </form>
        </>
      )}
    </div>
  );
}

// Enter надсилає (Shift+Enter — новий рядок): обробник на рівні документа, щоб не змінювати спільний TextArea
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !t || t.tagName !== 'TEXTAREA' || !t.closest('.chat-input')) return;
    e.preventDefault();
    (t.closest('form') as HTMLFormElement | null)?.requestSubmit();
  });
}

// ── Налаштування (адміністратор) ─────────────────────────────────────────────
interface AdminView {
  available_here: boolean;
  provider: 'off' | 'gemini' | 'openai';
  model: string;
  base_url: string | null;
  key_set: boolean;
  key_masked: string | null;
  key_source: 'settings' | 'env' | null;
  key_unreadable: boolean;
  audience: 'all' | 'staff';
  student_daily: number;
  staff_daily: number;
  photos: boolean;
  adults_confirmed: boolean;
  providers: Array<{ id: string; label: string; external: string | null }>;
}

export function ConsultantSettingsCard() {
  const { data, loading, error, reload, setData } = useApi<AdminView>(STANDALONE ? null : '/api/v1/admin/consultant');
  if (STANDALONE) return null;
  if (loading && !data) return <Card title="ШІ-консультант" id="consultant"><Spinner /></Card>;
  if (!data) return <Card title="ШІ-консультант" id="consultant"><ErrorBox error={error} onRetry={reload} /></Card>;
  return <ConsultantForm view={data} onSaved={setData} />;
}

function ConsultantForm({ view, onSaved }: { view: AdminView; onSaved: (v: AdminView) => void }) {
  const [provider, setProvider] = useState(view.provider);
  const [model, setModel] = useState(view.model || (view.provider === 'openai' ? '' : GEMINI_MODELS[0]));
  const [baseUrl, setBaseUrl] = useState(view.base_url ?? 'http://localhost:11434/v1');
  const [key, setKey] = useState('');
  const [audience, setAudience] = useState(view.audience);
  const [studentDaily, setStudentDaily] = useState(String(view.student_daily));
  const [staffDaily, setStaffDaily] = useState(String(view.staff_daily));
  const [photos, setPhotos] = useState(view.photos);
  const [adults, setAdults] = useState(view.adults_confirmed);
  const [busy, setBusy] = useState(false);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ tone: 'ok' | 'danger'; text: ComponentChildren } | null>(null);

  const save = async (opts: { removeKey?: boolean } = {}) => {
    setBusy(true);
    setErrs({});
    setMsg(null);
    try {
      const body: Record<string, unknown> = { provider, audience, student_daily: Number(studentDaily), staff_daily: Number(staffDaily), photos: provider === 'gemini' && photos, adults_confirmed: adults };
      if (provider !== 'off') body.model = model.trim();
      if (provider === 'openai') body.base_url = baseUrl.trim();
      if (key.trim()) body.key = key.trim();
      if (opts.removeKey) body.key = null;
      const r = await patch<AdminView & { test: { ms: number; model: string; sample: string } | null }>('/api/v1/admin/consultant', body);
      onSaved(r);
      setKey('');
      setMsg({ tone: 'ok', text: r.test ? <>Збережено. Пробний запит: відповідь за {(r.test.ms / 1000).toFixed(1)} с — «{r.test.sample}»</> : 'Збережено.' });
      toast(provider === 'off' ? 'ШІ-консультанта вимкнено' : 'ШІ-консультант готовий: меню «ШІ-консультант»');
    } catch (e) {
      const fe = fieldErrors(e);
      setErrs(fe);
      setMsg({ tone: 'danger', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const ext = view.providers.find((p) => p.id === provider)?.external;
  return (
    <Card title="ШІ-консультант" id="consultant">
      <p>
        {view.provider === 'off' ? <Badge>вимкнено</Badge> : <Badge tone="ok">працює</Badge>}{' '}
        Студенти й викладачі ставлять агрономічні питання; ШІ відповідає з урахуванням культури, фази й ґрунту обраного поля.
        Ключ зберігається на сервері зашифрованим і в браузер не передається.
      </p>
      {view.key_unreadable && <Alert tone="warn">Збережений ключ не вдається розшифрувати (змінено APP_SECRET) — введіть ключ заново.</Alert>}
      <Select label="Модель" value={provider} onChange={(v) => { setProvider(v); if (v === 'gemini' && !GEMINI_MODELS.includes(model)) setModel(GEMINI_MODELS[0]); if (v === 'openai' && GEMINI_MODELS.includes(model)) setModel(''); }}
        options={view.providers.map((p) => ({ value: p.id as AdminView['provider'], label: p.label }))} />
      {provider !== 'off' && (
        <>
          {ext ? (
            <Alert tone="info">
              Питання й узагальнений опис поля (культура, фаза, ґрунт, попередники, область — без назв, координат і людей) надсилаються
              до <strong>{ext}</strong>. Для навчального закладу оберіть платний рівень Gemini API: на безкоштовному Google може
              використовувати запити для покращення своїх продуктів.
            </Alert>
          ) : (
            <Alert tone="ok">Власна модель працює на комп’ютері чи сервері коледжу — питання не виходять за межі вашої мережі.</Alert>
          )}
          {provider === 'openai' && (
            <TextInput label="Адреса сервера моделі" value={baseUrl} onInput={setBaseUrl} error={errs.base_url} placeholder="http://localhost:11434/v1"
              hint="Ollama: http://адреса:11434/v1 · LM Studio: http://адреса:1234/v1" />
          )}
          <TextInput label="Назва моделі" value={model} onInput={setModel} error={errs.model} placeholder={provider === 'gemini' ? GEMINI_MODELS[0] : 'llama3.1:8b'}
            hint={provider === 'gemini' ? `Рекомендовані Google для нових проєктів: ${GEMINI_MODELS.join(', ')}` : 'Як у списку моделей вашого сервера (ollama list)'} />
          <TextInput label={view.key_set ? `Новий ключ API (зараз: ${view.key_masked}${view.key_source === 'env' ? ', зі змінної середовища' : ''})` : provider === 'gemini' ? 'Ключ Gemini API' : 'Ключ доступу (якщо сервер його вимагає)'}
            value={key} onInput={(v) => setKey(v.trim())} error={errs.key} autocomplete="off" type="password" maxLength={300} />
          <Select label="Хто може користуватися" value={audience} onChange={setAudience} error={errs.audience}
            options={[{ value: 'staff', label: 'Лише персонал (викладачі, агроном, керівник)' }, { value: 'all', label: 'Усі: студенти, викладачі, агроном' }]} />
          {provider === 'gemini' && audience === 'all' && (
            <>
              <Alert tone="warn">
                Умови Gemini API дозволяють користувачів лише від 18 років. Якщо серед студентів є неповнолітні, залиште «Лише персонал»
                або підключіть власну модель коледжу.
              </Alert>
              <Checkbox label="Підтверджую: усім студентам, які користуються RODIVA, виповнилося 18 років" checked={adults} onChange={setAdults} />
            </>
          )}
          <div class="grid-2">
            <TextInput label="Відповідей на добу для студента" type="number" inputMode="numeric" min={0} max={1000} value={studentDaily} onInput={setStudentDaily} error={errs.student_daily} />
            <TextInput label="Відповідей на добу для персоналу" type="number" inputMode="numeric" min={0} max={5000} value={staffDaily} onInput={setStaffDaily} error={errs.staff_daily} />
          </div>
          {provider === 'gemini' && (
            <Checkbox label="Розпізнавати фото в ШІ-сканері через Gemini" checked={photos} onChange={setPhotos}
              hint="Фото надсилаються без EXIF і GPS; модель обирає лише з записів визначника RODIVA, результат — гіпотеза, яку підтверджує агроном." />
          )}
        </>
      )}
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <Button variant="primary" busy={busy} onClick={() => void save()}>{provider === 'off' ? 'Зберегти' : 'Перевірити й зберегти'}</Button>
        {view.key_source === 'settings' && provider !== 'gemini' && <Button variant="ghost" disabled={busy} onClick={() => void save({ removeKey: true })}>Прибрати ключ</Button>}
      </div>
      <details class="howto">
        <summary>Як підключити</summary>
        <p><strong>Google Gemini</strong> (≈ 5 хвилин):</p>
        <ol>
          <li>Відкрийте <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer external">Google AI Studio → API keys</a> під акаунтом Google коледжу й натисніть «Create API key».</li>
          <li>Для роботи зі студентами підключіть білінг (платний рівень): дані платного рівня Google не використовує для навчання своїх моделей. Встановіть бюджет і ліміти в Google Cloud Console.</li>
          <li>Вставте ключ вище й натисніть «Перевірити й зберегти». Ключ ніколи не потрапляє в браузери студентів.</li>
        </ol>
        <p><strong>Власна модель коледжу</strong> (без передавання даних назовні): встановіть <a href="https://ollama.com/download" target="_blank" rel="noopener noreferrer external">Ollama</a> на комп’ютер
          з RODIVA чи окремий сервер, виконайте <code>ollama pull llama3.1:8b</code> (або іншу модель з підтримкою української) і вкажіть адресу <code>http://localhost:11434/v1</code>.
          Потрібно ≈ 8 ГБ вільної пам’яті; відповіді повільніші, ніж у хмарі.</p>
      </details>
    </Card>
  );
}

export function ConsultantLink({ fieldId }: { fieldId: string }) {
  const { data } = useApi<Status>(STANDALONE ? null : '/api/v1/consultant/status');
  if (!data?.allowed) return null;
  return (
    <a class="btn small" href={`/consultant?field=${encodeURIComponent(fieldId)}`}>
      <Icon name="chat" /> Запитати ШІ-консультанта
    </a>
  );
}
