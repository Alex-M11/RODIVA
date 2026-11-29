// Групи (ТЗ §12, §5.13): викладач створює групу з кодом, бачить прогрес; студент приєднується за кодом.
import { useState } from 'preact/hooks';
import { errorMessage, post, useApi } from '../lib/api.js';
import { currentProfile, hasRole, loadSession } from '../lib/session.js';
import { fmtDate, fmtRelative } from '../lib/format.js';
import { Alert, Badge, Button, Card, Empty, ErrorBox, PageHead, Select, Sheet, Spinner, TextInput, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { groupExtras } from './group-extras.js';

export function GroupsPage() {
  const p = currentProfile()!;
  const { data, loading, error, reload } = useApi<{ items: any[] }>('/api/v1/groups');
  const [creating, setCreating] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const join = async () => {
    setBusy(true);
    try {
      const r = await post<{ group: { name: string } }>('/api/v1/groups/join', { code: code.trim().toUpperCase() });
      toast(`Ви приєдналися до групи «${r.group.name}»`);
      setCode('');
      reload();
      await loadSession();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <PageHead title="Групи" actions={hasRole('teacher', 'admin') && <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>Нова група</Button>} />
      <ErrorBox error={error} onRetry={reload} />
      {loading ? <Spinner /> : !data?.items.length ? <Empty icon="users">Груп поки немає.</Empty> : (
        <Card title="Мої групи" id="groups">
          <ul class="list">
            {data.items.map((g) => (
              <li>
                <a class="row-link" href={p.user.role === 'student' ? '/learning' : `/groups/${g.id}`}>
                  <Icon name="users" />
                  <span class="grow"><span class="title">{g.name}</span><br /><span class="small muted">{g.farm_name} · викладач: {g.teacher_name} · учасників: {g.members}</span></span>
                  {g.join_code && <Badge tone="info">код {g.join_code}</Badge>}
                </a>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {p.user.role === 'student' && (
        <Card title="Приєднатися до групи" id="join">
          <div class="search-row">
            <TextInput label="Код групи від викладача" value={code} onInput={setCode} />
            <Button variant="primary" busy={busy} disabled={code.trim().length < 6} onClick={join}>Приєднатися</Button>
          </div>
        </Card>
      )}
      {creating && <CreateGroup onClose={() => setCreating(false)} onDone={reload} />}
    </div>
  );
}

function CreateGroup({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const p = currentProfile()!;
  const [name, setName] = useState('');
  const [farm, setFarm] = useState(p.farms.find((f) => f.type !== 'virtual')?.id ?? p.farms[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Sheet title="Нова група" onClose={onClose}>
      {err && <Alert tone="danger">{err}</Alert>}
      <TextInput label="Назва групи" value={name} onInput={setName} required />
      <Select label="Навчальне господарство" value={farm} onChange={setFarm} options={p.farms.map((f) => ({ value: f.id, label: f.name }))} />
      <div class="row end">
        <Button onClick={onClose}>Скасувати</Button>
        <Button variant="primary" busy={busy} disabled={name.trim().length < 2} onClick={async () => {
          setBusy(true);
          try {
            const g = await post<{ join_code: string }>('/api/v1/groups', { name, farm_id: farm });
            toast(`Групу створено. Код для студентів: ${g.join_code}`);
            onDone();
            onClose();
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}>Створити</Button>
      </div>
    </Sheet>
  );
}

export function GroupDetailPage({ id }: { id: string }) {
  const g = useApi<{ group: any; members: any[] }>(`/api/v1/groups/${id}`);
  const prog = useApi<{ items: any[]; kpi: { students: number; active_week: number; active_share_pct: number } }>(`/api/v1/groups/${id}/progress`);
  if (g.loading) return <Spinner />;
  if (!g.data) return <ErrorBox error={g.error} onRetry={g.reload} />;
  const { group, members } = g.data;
  return (
    <div>
      <PageHead title={group.name} back={{ href: '/groups', label: 'Групи' }} actions={<Button small icon="refresh" onClick={async () => { try { const r = await post<{ join_code: string }>(`/api/v1/groups/${id}/join-code`); toast(`Новий код: ${r.join_code}`); g.reload(); } catch (e) { toast(errorMessage(e), 'error'); } }}>Новий код</Button>}>
        <p>Код приєднання: <strong class="mono">{group.join_code}</strong></p>
      </PageHead>
      {prog.data && (
        <div class="grid-3">
          <Card title="Студентів" id="k1"><p class="stat"><span class="value">{prog.data.kpi.students}</span></p></Card>
          <Card title="Активні за тиждень" id="k2"><p class="stat"><span class="value">{prog.data.kpi.active_week}</span><span class="label">≥1 польовий запис</span></p></Card>
          <Card title="Частка активних" id="k3"><p class="stat"><span class="value">{prog.data.kpi.active_share_pct} %</span></p><div class="progress" aria-hidden="true"><span style={`width:${prog.data.kpi.active_share_pct}%`} /></div></Card>
        </div>
      )}
      <Card title="Прогрес студентів" id="progress">
        {prog.loading ? <Spinner /> : (
          <div class="table-wrap" role="region" aria-label="Прогрес студентів" tabIndex={0}>
            <table>
              <thead><tr><th scope="col">Студент</th><th scope="col">Спостереження (підтв./відх.)</th><th scope="col">Плани</th><th scope="col">Факти</th><th scope="col">Розрахунки</th><th scope="col">Остання активність</th><th scope="col">Поля</th></tr></thead>
              <tbody>
                {(prog.data?.items ?? []).map((r) => {
                  const m = members.find((x) => x.id === r.id);
                  return (
                    <tr>
                      <th scope="row">{r.display_name}{r.active_week && <> <Badge tone="ok">активний</Badge></>}</th>
                      <td>{r.observations} ({r.observations_confirmed}/{r.observations_rejected})</td>
                      <td>{r.plans}</td>
                      <td>{r.facts}</td>
                      <td>{r.calculations}</td>
                      <td>{r.last_activity ? fmtRelative(r.last_activity) : '—'}</td>
                      <td>{m?.fields?.join(', ') ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {groupExtras.map((X) => <X groupId={id} group={group} members={members} />)}
      <p class="small muted">Учасники з {fmtDate(group.created_at)}.</p>
    </div>
  );
}
