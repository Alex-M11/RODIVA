// «Адміністрування → Безпека»: справжні перевірки цієї установки, цілісність журналу аудиту
// (ланцюжок печаток HMAC) і контрольний код, який адміністратор зберігає поза комп’ютером RODIVA.
import { useState } from 'preact/hooks';
import { errorMessage, fieldErrors, post, useApi } from '../lib/api.js';
import { fmtDateTime } from '../lib/format.js';
import { Alert, Badge, Button, Card, ErrorBox, Spinner, TextInput, toast } from '../components/ui.js';
import { Icon, type IconName } from '../components/icons.js';

type Level = 'ok' | 'warn' | 'fail' | 'info';
interface Check { id: string; level: Level; title: string; detail: string; fix?: string }
interface Counts { modified: number; deleted: number; gap: number; broken_link: number; truncated: number; other_key: number; late: number }
interface Report {
  ok: boolean;
  checked_at: string;
  total_logs: number;
  sealed: number;
  unsealed: number;
  counts: Counts;
  problems: Array<{ kind: keyof Counts; seq: number; log_id: number | null; at: string | null; sealed_at: string | null; action: string | null }>;
  head: { seq: number; code: string; sealed_at: string } | null;
  head_file: 'none' | 'ok' | 'mismatch' | 'bad_mac' | 'other_key';
}
interface Status { checks: Check[]; last_verify: (Omit<Report, 'problems' | 'total_logs' | 'head_file'>) | null }

const LEVEL: Record<Level, { icon: IconName; tone: 'ok' | 'warn' | 'danger' | 'info'; text: string }> = {
  ok: { icon: 'check', tone: 'ok', text: 'гаразд' },
  warn: { icon: 'alert', tone: 'warn', text: 'увага' },
  fail: { icon: 'x', tone: 'danger', text: 'проблема' },
  info: { icon: 'info', tone: 'info', text: 'довідка' }
};

const KIND: Record<keyof Counts, string> = {
  modified: 'запис змінено після запечатування',
  deleted: 'запис видалено',
  gap: 'пропущено печатку (розрив нумерації)',
  broken_link: 'печатку не пов’язано з попередньою',
  truncated: 'з бази зрізано останні записи разом з печатками',
  other_key: 'запечатано іншим ключем (змінено APP_SECRET)',
  late: 'запечатано пізніше ніж через годину після події (міг бути доданий «заднім числом» або сервер вимикався)'
};

export function SecurityTab() {
  const { data, loading, error, reload } = useApi<Status>('/api/v1/admin/security');
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [codeRes, setCodeRes] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const [codeErr, setCodeErr] = useState<string | null>(null);

  const verify = async () => {
    setBusy(true);
    try {
      const r = await post<Report>('/api/v1/admin/security/verify-audit');
      setReport(r);
      toast(r.ok ? 'Журнал аудиту цілий' : 'Знайдено порушення в журналі аудиту', r.ok ? 'info' : 'error');
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const checkCode = async () => {
    setCodeErr(null);
    setCodeRes(null);
    try {
      const r = await post<{ found: boolean; match: boolean; seq: number; sealed_at: string | null }>('/api/v1/admin/security/check-code', { code });
      setCodeRes(r.match
        ? { tone: 'ok', text: `Збігається: історія до запису № ${r.seq} (${fmtDateTime(r.sealed_at!)}) не змінювалась.` }
        : { tone: 'danger', text: r.found ? `Не збігається: історію до запису № ${r.seq} переписано.` : `Запису № ${r.seq} у журналі немає — історію зрізано або це код іншої установки.` });
    } catch (e) {
      setCodeErr(fieldErrors(e).code ?? errorMessage(e));
    }
  };

  if (loading && !data) return <Spinner />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const lv = report ?? data.last_verify;
  const problems = data.checks.filter((c) => c.level === 'fail' || c.level === 'warn').length;

  return (
    <div class="stack">
      <Card title="Стан безпеки" id="sec-status" actions={<Button small variant="ghost" icon="refresh" onClick={reload}>Оновити</Button>}>
        <p class="small muted">{problems ? `Потребує уваги: ${problems}.` : 'Усе гаразд.'} Перевірки виконуються щоразу, коли ви відкриваєте цю вкладку.</p>
        <ul class="checks">
          {data.checks.map((c) => (
            <li key={c.id}>
              <span class={`badge ${LEVEL[c.level].tone}`} title={LEVEL[c.level].text}><Icon name={LEVEL[c.level].icon} size={16} label={LEVEL[c.level].text} /></span>
              <div>
                <strong>{c.title}</strong>
                <p class="small" style="margin:2px 0 0">{c.detail}</p>
              </div>
              {c.fix && <p class="small muted fix">Що зробити: {c.fix}</p>}
            </li>
          ))}
        </ul>
      </Card>

      <Card title="Цілісність журналу аудиту" id="sec-audit">
        <p>
          Кожен запис журналу «запечатується» по черзі: печатка — HMAC-SHA256 від попередньої печатки й вмісту запису з
          ключем, якого немає в базі. Тому зміну, видалення чи перестановку записів напряму в базі (з копії, дампу, з вимкненими
          захисними тригерами) видно під час перевірки.
        </p>
        <div class="row">
          <Button variant="primary" icon="shield" busy={busy} onClick={() => void verify()}>Перевірити журнал</Button>
          {lv && <span class="small muted">Остання перевірка: {fmtDateTime(lv.checked_at)}</span>}
        </div>
        {lv && (
          <div style="margin-top:12px">
            {lv.ok ? (
              <Alert tone="ok" title="Порушень не знайдено">Запечатано записів: {lv.sealed}{lv.unsealed ? `, ще не запечатано: ${lv.unsealed}` : ''}.{lv.counts.late ? ` Пізно запечатаних: ${lv.counts.late} (див. нижче).` : ''}</Alert>
            ) : (
              <Alert tone="danger" title="Журнал аудиту порушено">
                {(Object.keys(KIND) as Array<keyof Counts>).filter((k) => k !== 'late' && lv.counts[k]).map((k) => <div>{KIND[k]}: {lv.counts[k]}</div>)}
                <p class="small">Збережіть копію папки storage/ для розслідування, змініть паролі адміністраторів і перевірте, хто мав доступ до комп’ютера RODIVA.</p>
              </Alert>
            )}
            {report && report.head_file === 'none' && <p class="small muted">Копії останньої печатки поза базою ще не було (оновлення з попередньої версії чи база перенесена) — її щойно створено.</p>}
            {report && report.problems.length > 0 && (
              <div class="table-wrap" role="region" aria-label="Знайдені порушення" tabIndex={0}>
                <table>
                  <thead><tr><th scope="col">Печатка №</th><th scope="col">Що</th><th scope="col">Запис</th><th scope="col">Подія / запечатано</th></tr></thead>
                  <tbody>
                    {report.problems.map((p) => (
                      <tr>
                        <td>{p.seq}</td>
                        <td>{p.kind === 'late' ? <Badge tone="warn">увага</Badge> : <Badge tone="danger">порушення</Badge>} {KIND[p.kind]}</td>
                        <td class="small mono">{p.log_id ?? '—'}{p.action ? ` · ${p.action}` : ''}</td>
                        <td class="small">{p.at ? fmtDateTime(p.at) : '—'}<br />{p.sealed_at ? fmtDateTime(p.sealed_at) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {lv.head && (
              <div style="margin-top:12px">
                <p><strong>Контрольний код</strong> (останній запис № {lv.head.seq}, {fmtDateTime(lv.head.sealed_at)}):</p>
                <p><span class="code-box">{lv.head.code}</span>{' '}
                  <Button small variant="ghost" icon="copy" onClick={() => void navigator.clipboard?.writeText(lv.head!.code).then(() => toast('Код скопійовано'), () => undefined)}>Копіювати</Button>
                </p>
                <p class="small muted">
                  Запишіть код поза цим комп’ютером (папір, пошта керівнику) разом з датою. Перевірка коду згодом показує, що історія до
                  цього місця не переписана — навіть тим, хто має повний доступ до сервера.
                </p>
              </div>
            )}
          </div>
        )}
        <div class="row" style="align-items:flex-end;margin-top:12px">
          <TextInput label="Перевірити записаний раніше код" value={code} onInput={(v) => { setCode(v); setCodeRes(null); }} placeholder="1532-3fa9c01b77de" error={codeErr} maxLength={40} />
          <Button disabled={code.trim().length < 3} onClick={() => void checkCode()}>Перевірити код</Button>
        </div>
        {codeRes && <Alert tone={codeRes.tone}>{codeRes.text}</Alert>}
      </Card>
    </div>
  );
}
