// Базові компоненти інтерфейсу з урахуванням доступності (підписи, помилки, фокус, клавіатура).
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { createStore, useStore } from '../lib/store.js';
import { unitLabel, type Unit } from '../../../shared/src/units.js';
import { Icon, type IconName } from './icons.js';

export function PageHead({ title, actions, back, children }: { title: string; actions?: ComponentChildren; back?: { href: string; label: string }; children?: ComponentChildren }) {
  useEffect(() => {
    document.title = `${title} · RODIVA`;
  }, [title]);
  return (
    <>
      {back && (
        <nav class="breadcrumbs" aria-label="Навігація назад">
          <a href={back.href}>← {back.label}</a>
        </nav>
      )}
      <div class="page-head">
        <h1 id="page-title" tabIndex={-1}>{title}</h1>
        {actions && <div class="actions">{actions}</div>}
      </div>
      {children}
    </>
  );
}

type BtnProps = JSX.HTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'danger' | 'ghost' | 'outline' | 'default';
  small?: boolean;
  block?: boolean;
  icon?: IconName;
  busy?: boolean;
  type?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
};

export function Button({ variant = 'default', small, block, icon, busy, children, class: cls, type = 'button', disabled, ...rest }: BtnProps) {
  const classes = ['btn', variant !== 'default' ? variant : '', small ? 'small' : '', block ? 'block' : '', cls ?? ''].filter(Boolean).join(' ');
  return (
    <button type={type} class={classes} disabled={disabled || busy} aria-busy={busy ? 'true' : undefined} {...rest}>
      {icon && <Icon name={icon} />}
      {busy ? <span>Зачекайте…</span> : children}
    </button>
  );
}

export function LinkButton({ href, variant = 'default', small, icon, children, ...rest }: { href: string; variant?: BtnProps['variant']; small?: boolean; icon?: IconName; children: ComponentChildren } & JSX.HTMLAttributes<HTMLAnchorElement>) {
  return (
    <a href={href} class={['btn', variant !== 'default' ? variant : '', small ? 'small' : ''].filter(Boolean).join(' ')} {...rest}>
      {icon && <Icon name={icon} />}
      {children}
    </a>
  );
}

export function Card({ title, children, actions, id, class: cls, headingLevel = 2 }: { title?: ComponentChildren; children: ComponentChildren; actions?: ComponentChildren; id?: string; class?: string; headingLevel?: 2 | 3 }) {
  const H = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <section class={`card ${cls ?? ''}`} id={id} aria-labelledby={title && id ? `${id}-title` : undefined}>
      {(title || actions) && (
        <div class="card-head">
          {title && <H id={id ? `${id}-title` : undefined}>{title}</H>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

interface FieldProps {
  label: ComponentChildren;
  hint?: ComponentChildren;
  error?: string | null;
  required?: boolean;
  children: (ids: { id: string; describedBy?: string; invalid: boolean }) => ComponentChildren;
}

/** Обгортка поля форми: підпис, підказка та помилка зв'язані через aria-describedby. */
export function Field({ label, hint, error, required, children }: FieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [hintId, errId].filter(Boolean).join(' ') || undefined;
  return (
    <div class="field">
      <label for={id}>
        {label}
        {required && <span aria-hidden="true"> *</span>}
        {required && <span class="sr-only"> (обов’язково)</span>}
      </label>
      {children({ id, describedBy, invalid: Boolean(error) })}
      {hint && <div class="hint" id={hintId}>{hint}</div>}
      {error && <div class="error-text" id={errId} role="alert">{error}</div>}
    </div>
  );
}

export function TextInput(props: { label: ComponentChildren; value: string; onInput: (v: string) => void; hint?: ComponentChildren; error?: string | null; required?: boolean; type?: string; autocomplete?: string; placeholder?: string; inputMode?: 'text' | 'numeric' | 'decimal' | 'email' | 'tel'; min?: string | number; max?: string | number; step?: string | number; maxLength?: number; disabled?: boolean; name?: string; pattern?: string }) {
  const { label, value, onInput, hint, error, required, type = 'text', ...rest } = props;
  return (
    <Field label={label} hint={hint} error={error} required={required}>
      {({ id, describedBy, invalid }) => (
        <input
          id={id}
          type={type}
          value={value}
          required={required}
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={describedBy}
          onInput={(e) => onInput((e.target as HTMLInputElement).value)}
          {...rest}
        />
      )}
    </Field>
  );
}

export function TextArea(props: { label: ComponentChildren; value: string; onInput: (v: string) => void; hint?: ComponentChildren; error?: string | null; required?: boolean; rows?: number; maxLength?: number; placeholder?: string }) {
  const { label, value, onInput, hint, error, required, ...rest } = props;
  return (
    <Field label={label} hint={hint} error={error} required={required}>
      {({ id, describedBy, invalid }) => (
        <textarea id={id} value={value} required={required} aria-invalid={invalid ? 'true' : undefined} aria-describedby={describedBy} onInput={(e) => onInput((e.target as HTMLTextAreaElement).value)} {...rest} />
      )}
    </Field>
  );
}

export function Select<T extends string>(props: { label: ComponentChildren; value: T | ''; onChange: (v: T) => void; options: Array<{ value: T; label: string; disabled?: boolean }>; hint?: ComponentChildren; error?: string | null; required?: boolean; placeholder?: string; disabled?: boolean }) {
  const { label, value, onChange, options, hint, error, required, placeholder, disabled } = props;
  return (
    <Field label={label} hint={hint} error={error} required={required}>
      {({ id, describedBy, invalid }) => (
        <select id={id} value={value} required={required} disabled={disabled} aria-invalid={invalid ? 'true' : undefined} aria-describedby={describedBy} onChange={(e) => onChange((e.target as HTMLSelectElement).value as T)}>
          {placeholder !== undefined && <option value="">{placeholder}</option>}
          {options.map((o) => (
            <option value={o.value} disabled={o.disabled}>{o.label}</option>
          ))}
        </select>
      )}
    </Field>
  );
}

export function Checkbox({ label, checked, onChange, hint, disabled }: { label: ComponentChildren; checked: boolean; onChange: (v: boolean) => void; hint?: ComponentChildren; disabled?: boolean }) {
  const id = useId();
  return (
    <div>
      <label class="check" for={id}>
        <input id={id} type="checkbox" checked={checked} disabled={disabled} aria-describedby={hint ? `${id}-h` : undefined} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
        <span>{label}{hint && <span class="hint muted" id={`${id}-h`} style="display:block;font-size:.88em">{hint}</span>}</span>
      </label>
    </div>
  );
}

export interface QtyValue {
  value: string;
  unit: Unit;
}

/** Значення з явною одиницею (ТЗ §6.1): без одиниці число не зберігається. */
export function QuantityInput({ label, value, onChange, units, hint, error, required }: { label: ComponentChildren; value: QtyValue; onChange: (v: QtyValue) => void; units: Unit[]; hint?: ComponentChildren; error?: string | null; required?: boolean }) {
  return (
    <Field label={label} hint={hint} error={error} required={required}>
      {({ id, describedBy, invalid }) => (
        <div class="qty">
          <input id={id} type="text" inputMode="decimal" value={value.value} required={required} aria-invalid={invalid ? 'true' : undefined} aria-describedby={describedBy}
            onInput={(e) => onChange({ ...value, value: (e.target as HTMLInputElement).value })} />
          {units.length > 1 ? (
            <select aria-label="Одиниця вимірювання" value={value.unit} onChange={(e) => onChange({ ...value, unit: (e.target as HTMLSelectElement).value as Unit })}>
              {units.map((u) => <option value={u}>{unitLabel(u)}</option>)}
            </select>
          ) : (
            <span class="btn ghost" aria-hidden="true" style="pointer-events:none">{unitLabel(units[0])}</span>
          )}
        </div>
      )}
    </Field>
  );
}

export function qtyOrNull(v: QtyValue): { value: number; unit: Unit } | null {
  if (v.value.trim() === '') return null;
  const n = Number(v.value.replace(',', '.'));
  return Number.isFinite(n) ? { value: n, unit: v.unit } : { value: NaN, unit: v.unit };
}

export function Badge({ tone = 'default', children, title }: { tone?: 'ok' | 'warn' | 'danger' | 'info' | 'forecast' | 'default'; children: ComponentChildren; title?: string }) {
  return <span class={`badge ${tone === 'default' ? '' : tone}`} title={title}>{children}</span>;
}

/**
 * Після невдалого надсилання довгої форми: прокрутити до першого поля з помилкою (або до повідомлення)
 * і поставити на нього фокус — інакше помилка лишається поза екраном і здається, що «нічого не сталося».
 */
export function revealFirstError(root: HTMLElement | null): void {
  setTimeout(() => {
    const el = root?.querySelector<HTMLElement>('[aria-invalid="true"], .error-text') ?? root?.querySelector<HTMLElement>('.alert.danger');
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    const input = el.matches('input, select, textarea') ? el : el.closest('.field')?.querySelector<HTMLElement>('input, select, textarea');
    input?.focus({ preventScroll: true });
  }, 0);
}

export function Alert({ tone = 'info', title, children, icon }: { tone?: 'info' | 'warn' | 'danger' | 'ok'; title?: ComponentChildren; children?: ComponentChildren; icon?: IconName }) {
  const ic: IconName = icon ?? (tone === 'danger' ? 'alert' : tone === 'warn' ? 'alert' : tone === 'ok' ? 'check' : 'info');
  return (
    <div class={`alert ${tone}`} role={tone === 'danger' ? 'alert' : 'note'}>
      <Icon name={ic} />
      <div>
        {title && <p><strong>{title}</strong></p>}
        {children}
      </div>
    </div>
  );
}

export function Spinner({ label = 'Завантаження…' }: { label?: string }) {
  return (
    <div role="status" aria-live="polite">
      <div class="spinner" aria-hidden="true" />
      <span class="sr-only">{label}</span>
    </div>
  );
}

export function Empty({ icon = 'leaf', children }: { icon?: IconName; children: ComponentChildren }) {
  return (
    <div class="empty">
      <Icon name={icon} size={48} />
      <div>{children}</div>
    </div>
  );
}

export function KV({ items }: { items: Array<[ComponentChildren, ComponentChildren]> }) {
  return (
    <dl class="kv">
      {items.map(([k, val]) => (
        <>
          <dt>{k}</dt>
          <dd>{val ?? '—'}</dd>
        </>
      ))}
    </dl>
  );
}

/** Кнопка «Джерело» біля агроданих (ТЗ §20 Data provenance): назва, дата актуальності, посилання. */
export function SourceButton({ title, url, checkedAt, note, version }: { title?: string | null; url?: string | null; checkedAt?: string | null; note?: string | null; version?: string | number | null }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!title) return null;
  return (
    <span>
      <button type="button" class="btn ghost small source-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <Icon name="book" /> Джерело
      </button>
      {open && (
        <div class="source-box" id={id}>
          <div><strong>{title}</strong></div>
          {checkedAt && <div>Дата перевірки: {checkedAt.slice(8, 10)}.{checkedAt.slice(5, 7)}.{checkedAt.slice(0, 4)}</div>}
          {version !== undefined && version !== null && <div>Версія: {String(version)}</div>}
          {note && <div class="muted">{note}</div>}
          {url && <div><a href={url} target="_blank" rel="noopener noreferrer external">Відкрити джерело ↗</a></div>}
        </div>
      )}
    </span>
  );
}

export interface TabDef {
  id: string;
  label: string;
}

/** Вкладки за патерном WAI-ARIA (стрілки ←/→, Home/End). */
export function Tabs({ tabs, active, onChange, label }: { tabs: TabDef[]; active: string; onChange: (id: string) => void; label: string }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  // на вузькому екрані прокрутити лише рядок вкладок (не сторінку), щоб активну було видно
  useEffect(() => {
    const tab = refs.current[active];
    const row = tab?.parentElement;
    if (!tab || !row) return;
    const t = tab.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    row.scrollLeft += t.left - r.left - (r.width - t.width) / 2;
  }, [active, tabs.length]);
  const onKey = (e: KeyboardEvent, idx: number) => {
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = tabs.length - 1;
    if (next >= 0) {
      e.preventDefault();
      onChange(tabs[next].id);
      refs.current[tabs[next].id]?.focus();
    }
  };
  return (
    <div class="tabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => (
        <button
          type="button"
          role="tab"
          id={`tab-${t.id}`}
          aria-selected={t.id === active}
          aria-controls={`panel-${t.id}`}
          tabIndex={t.id === active ? 0 : -1}
          ref={(el) => (refs.current[t.id] = el)}
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => onKey(e as unknown as KeyboardEvent, i)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function TabPanel({ id, children }: { id: string; children: ComponentChildren }) {
  return (
    <div role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} tabIndex={0}>
      {children}
    </div>
  );
}

/** Модальний діалог: фокус усередині, Esc закриває, фокус повертається на ініціатор. */
export function Sheet({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const focusables = () => Array.from(el?.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])') ?? []);
    (focusables()[1] ?? focusables()[0] ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
      if (e.key === 'Tab') {
        const f = focusables();
        if (!f.length) return;
        if (e.shiftKey && document.activeElement === f[0]) {
          e.preventDefault();
          f[f.length - 1].focus();
        } else if (!e.shiftKey && document.activeElement === f[f.length - 1]) {
          e.preventDefault();
          f[0].focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      prev?.focus?.();
    };
  }, []);
  return (
    <div class="sheet-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref} tabIndex={-1} style={wide ? 'max-width:900px' : undefined}>
        <div class="sheet-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" class="btn ghost icon-btn" onClick={onClose} aria-label="Закрити">
            <Icon name="x" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Confirm({ title, text, confirmLabel = 'Підтвердити', danger, onConfirm, onClose }: { title: string; text: ComponentChildren; confirmLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Sheet title={title} onClose={onClose}>
      <div class="stack">
        <div>{text}</div>
        <div class="row end">
          <Button onClick={onClose}>Скасувати</Button>
          <Button variant={danger ? 'danger' : 'primary'} busy={busy} onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
              onClose();
            } finally {
              setBusy(false);
            }
          }}>{confirmLabel}</Button>
        </div>
      </div>
    </Sheet>
  );
}

// ── Повідомлення (toasts) з оголошенням для програм зчитування ─────────────────
interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'error';
}
const toastStore = createStore<Toast[]>([]);
let toastSeq = 0;

export function toast(text: string, tone: 'info' | 'error' = 'info', ms = 5000): void {
  const id = ++toastSeq;
  toastStore.set((t) => [...t, { id, text, tone }]);
  setTimeout(() => toastStore.set((t) => t.filter((x) => x.id !== id)), ms);
}

export function Toasts() {
  const items = useStore(toastStore);
  return (
    <>
      <div class="toasts" aria-live="polite" aria-atomic="false">
        {items.map((t) => (
          <div class={`toast ${t.tone === 'error' ? 'error' : ''}`} role={t.tone === 'error' ? 'alert' : 'status'}>
            <span>{t.text}</span>
            <button type="button" onClick={() => toastStore.set((x) => x.filter((y) => y.id !== t.id))} aria-label="Закрити повідомлення">✕</button>
          </div>
        ))}
      </div>
      <ConfirmHost />
    </>
  );
}

// Підтвердження дії на сторінці замість window.confirm(): зручніше на телефоні, доступне для зчитувачів
// екрана й працює там, де браузерні діалоги заборонені (сторінка, вбудована в інший сайт).
interface ConfirmRequest {
  message: string;
  ok: string;
  danger: boolean;
  resolve: (v: boolean) => void;
}
const confirmStore = createStore<ConfirmRequest | null>(null);

export function askConfirm(message: string, opts: { ok?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    confirmStore.get()?.resolve(false);
    confirmStore.set({ message, ok: opts.ok ?? 'Так', danger: opts.danger ?? false, resolve });
  });
}

function ConfirmHost() {
  const req = useStore(confirmStore);
  if (!req) return null;
  const done = (v: boolean) => {
    confirmStore.set(null);
    req.resolve(v);
  };
  // Confirm після onConfirm викликає й onClose — повторне resolve обіцянки нічого не змінює
  return <Confirm title="Підтвердіть дію" text={req.message} confirmLabel={req.ok} danger={req.danger} onConfirm={() => done(true)} onClose={() => done(false)} />;
}

export function ErrorBox({ error, onRetry }: { error: { message: string; offline?: boolean } | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <Alert tone={error.offline ? 'warn' : 'danger'} title={error.offline ? 'Немає з’єднання' : 'Не вдалося завантажити'}>
      <p>{error.offline ? 'Ці дані ще не збережені на пристрої. Підключіться до мережі й спробуйте знову.' : error.message}</p>
      {onRetry && <Button small icon="refresh" onClick={onRetry}>Спробувати ще раз</Button>}
    </Alert>
  );
}

export function StaleNote({ stale, at }: { stale: boolean; at: string | null }) {
  if (!stale || !at) return null;
  return (
    <p class="small muted" role="note">
      <Icon name="cloudOff" size={16} /> Показано збережену копію від {new Date(at).toLocaleString('uk-UA')} — немає мережі.
    </p>
  );
}

export function useFormErrors() {
  const [errors, setErrors] = useState<Record<string, string>>({});
  return { errors, setErrors, err: (k: string) => errors[k] ?? null };
}
