// Імпорт користувачів зі списку (Excel або CSV): файл → попередній перегляд (що буде створено, які рядки
// з помилками) → створення акаунтів → список email і паролів для роздачі людям.
import { useState } from 'preact/hooks';
import { errorMessage, post } from '../lib/api.js';
import { readXlsx } from '../lib/xlsx-read.js';
import { Alert, Badge, Button, Checkbox, Select, Sheet, Spinner, toast } from '../components/ui.js';
import { ROLE_TEXT, ROLES, type Role } from '../../../shared/src/domain.js';
import { IMPORT_COLUMNS, IMPORT_MAX_ROWS, parseCsv, tableToRows, type ImportRow } from '../../../shared/src/user-import.js';

interface Item {
  line: number;
  email: string;
  display_name: string;
  role: Role | null;
  group_name: string | null;
  status: 'create' | 'exists' | 'error';
  message: string | null;
  password?: string;
  generated?: boolean;
}

interface Result {
  dry_run: boolean;
  summary: { create: number; exists: number; error: number };
  items: Item[];
}

const csvCell = (s: string) => (/[;"\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

function saveCsv(name: string, rows: string[][]) {
  const text = '﻿' + rows.map((r) => r.map(csvCell).join(';')).join('\r\n') + '\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

export function ImportUsers({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<ImportRow[] | null>(null);
  const [role, setRole] = useState<Role>('student');
  const [mustChange, setMustChange] = useState(false);
  const [preview, setPreview] = useState<Result | null>(null);
  const [done, setDone] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const check = async (r: ImportRow[], defaultRole = role) => {
    setBusy(true);
    setErr(null);
    try {
      setPreview(await post<Result>('/api/v1/admin/users/import', { rows: r, default_role: defaultRole, dry_run: true }));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const pick = async (f: File | null) => {
    setFile(f);
    setRows(null);
    setPreview(null);
    setErr(null);
    if (!f) return;
    try {
      const isXlsx = /\.xlsx$/i.test(f.name) || f.type.includes('spreadsheetml');
      if (/\.xls$/i.test(f.name)) throw new Error('Старий формат .xls не підтримується: в Excel «Файл → Зберегти як → Книга Excel (.xlsx)» або CSV.');
      const table = isXlsx ? await readXlsx(f) : parseCsv(await f.text());
      const parsed = tableToRows(table);
      if (parsed.problem) throw new Error(parsed.problem);
      if (parsed.rows.length > IMPORT_MAX_ROWS) throw new Error(`У файлі ${parsed.rows.length} рядків — за один раз можна до ${IMPORT_MAX_ROWS}. Розділіть список на частини.`);
      setRows(parsed.rows);
      await check(parsed.rows);
    } catch (e) {
      setErr(errorMessage(e));
    }
  };

  const create = async () => {
    if (!rows) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await post<Result>('/api/v1/admin/users/import', { rows, default_role: role, must_change: mustChange, dry_run: false });
      setDone(r);
      toast(`Створено акаунтів: ${r.summary.create}`);
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const created = done?.items.filter((i) => i.status === 'create') ?? [];
  const downloadPasswords = () =>
    saveCsv(`RODIVA-акаунти-${new Date().toISOString().slice(0, 10)}.csv`, [
      ['Email', 'Ім’я', 'Роль', 'Група', 'Пароль'],
      ...created.map((i) => [i.email, i.display_name, i.role ? ROLE_TEXT[i.role] : '', i.group_name ?? '', i.password ?? ''])
    ]);

  return (
    <Sheet title="Імпорт користувачів зі списку" onClose={onClose} wide>
      {done ? (
        <>
          <Alert tone="ok" title={`Створено акаунтів: ${done.summary.create}`}>
            <p>Роздайте людям email і пароль. Після входу кожен зможе змінити пароль на свій у «Налаштуваннях»{mustChange ? ' — RODIVA попросить зробити це одразу' : ''}.</p>
            {done.summary.exists + done.summary.error > 0 && <p class="small">Пропущено: {done.summary.exists} (акаунт уже є), з помилками: {done.summary.error}.</p>}
          </Alert>
          <Alert tone="warn">Паролі показано лише зараз. Збережіть список, роздайте паролі й видаліть файл — не пересилайте його в загальні чати.</Alert>
          <div class="row">
            <Button variant="primary" icon="download" onClick={downloadPasswords}>Завантажити список з паролями (CSV)</Button>
          </div>
          <ItemsTable items={created} showPasswords />
          <div class="row end"><Button onClick={onClose}>Готово</Button></div>
        </>
      ) : (
        <>
          <p class="small">Один рядок — одна людина. Стовпці: <strong>{IMPORT_COLUMNS.join(', ')}</strong> (обов’язкові — Email та Ім’я). Порожній пароль — RODIVA придумає сама й покаже його після імпорту. Роль: студент, викладач, агроном, керівник, адміністратор. Група — назва або код групи (лише для студентів).</p>
          <div class="row" style="margin-bottom:14px">
            <a class="btn small" href="/api/v1/admin/users/import-template" download>Шаблон Excel</a>
            <a class="btn small" href="/api/v1/admin/users/import-template?format=csv" download>Шаблон CSV</a>
          </div>
          <div class="field">
            <label for="import-file">Файл зі списком (.xlsx або .csv)</label>
            <input id="import-file" type="file" accept=".xlsx,.csv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => void pick((e.currentTarget as HTMLInputElement).files?.[0] ?? null)} />
          </div>
          <Select label="Роль для рядків без ролі" value={role} onChange={(v) => { setRole(v as Role); if (rows) void check(rows, v as Role); }} options={ROLES.map((r) => ({ value: r, label: ROLE_TEXT[r] }))} />
          <Checkbox label="Попросити змінити пароль під час першого входу" checked={mustChange} onChange={setMustChange} />
          {err && <Alert tone="danger">{err}</Alert>}
          {busy && <Spinner />}
          {preview && file && (
            <>
              <p role="status">
                У файлі «{file.name}»: <Badge tone="ok">буде створено {preview.summary.create}</Badge>{' '}
                {preview.summary.exists > 0 && <Badge>уже є {preview.summary.exists}</Badge>}{' '}
                {preview.summary.error > 0 && <Badge tone="danger">з помилками {preview.summary.error}</Badge>}
              </p>
              {preview.summary.error > 0 && <p class="small muted">Рядки з помилками буде пропущено. Можна виправити файл і вибрати його знову.</p>}
              <ItemsTable items={[...preview.items].sort((a, b) => (a.status === 'error' ? 0 : 1) - (b.status === 'error' ? 0 : 1) || a.line - b.line)} />
            </>
          )}
          <div class="row end">
            <Button onClick={onClose}>Скасувати</Button>
            <Button variant="primary" busy={busy} disabled={!preview?.summary.create} onClick={create}>
              {preview?.summary.create ? `Створити акаунтів: ${preview.summary.create}` : 'Створити акаунти'}
            </Button>
          </div>
        </>
      )}
    </Sheet>
  );
}

function ItemsTable({ items, showPasswords }: { items: Item[]; showPasswords?: boolean }) {
  if (!items.length) return null;
  return (
    <div class="table-wrap" role="region" aria-label="Рядки списку" tabIndex={0}>
      <table>
        <thead>
          <tr>
            <th scope="col">Рядок</th><th scope="col">Користувач</th><th scope="col">Роль</th><th scope="col">Група</th>
            <th scope="col">{showPasswords ? 'Пароль' : 'Результат'}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr class={i.status === 'error' ? 'row-danger' : undefined}>
              <td>{i.line}</td>
              <th scope="row">{i.display_name || '—'}<br /><span class="small muted">{i.email || '—'}</span></th>
              <td>{i.role ? ROLE_TEXT[i.role] : '—'}</td>
              <td>{i.group_name ?? '—'}</td>
              <td>
                {showPasswords ? (
                  <span class="mono">{i.password}</span>
                ) : (
                  <>
                    {i.status === 'create' ? <Badge tone="ok">буде створено</Badge> : i.status === 'exists' ? <Badge>уже є</Badge> : <Badge tone="danger">помилка</Badge>}
                    {i.message && <div class="small">{i.message}</div>}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
