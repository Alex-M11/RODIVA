// Розширення сторінок спостережень: об’єкт із визначника у формі, блок ШІ-підказки в записі
// й коментарі агронома ↔ автора (ТЗ §2, §30.2). Текст коментарів виводиться лише як текст.
import { useEffect, useState } from 'preact/hooks';
import { errorMessage, post, useApi } from '../lib/api.js';
import { useLocation } from '../lib/router.js';
import { fmtDateTime, fmtRelative } from '../lib/format.js';
import { Alert, Badge, Button, Card, Checkbox, Select, Spinner, TextArea, toast } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { GuideImage, useGuide } from '../components/guide.js';
import { DETECTION_STATUS_TEXT, GUIDE_KINDS } from '../../../shared/src/guide.js';
import type { ObservationDetailExtraProps, ObservationExtraProps } from './observation-extras.js';
import type { Detection } from './scanner.js';

const isGuideKind = (c: string) => GUIDE_KINDS.some((k) => k.id === c);

/** У формі спостереження: «що це» з визначника (як підказка автора) і швидкі переходи до визначника та сканера. */
export function GuideObjectExtra({ fieldId, category, ext, setExt }: ObservationExtraProps) {
  const loc = useLocation();
  const guide = useGuide();
  const fromQuery = loc.query.get('guide_id');
  useEffect(() => {
    if (fromQuery && ext.guide_id === undefined) setExt({ ...ext, guide_id: fromQuery });
  }, [fromQuery]);
  useEffect(() => {
    if (!isGuideKind(category) && ext.guide_id) {
      const { guide_id: _g, ...rest } = ext;
      setExt(rest);
    }
  }, [category]);
  if (!isGuideKind(category)) return null;
  const options = (guide.data?.items ?? []).filter((e) => e.kind === category).map((e) => ({ value: e.id, label: e.name }));
  const current = (guide.data?.items ?? []).find((e) => e.id === ext.guide_id);
  return (
    <div class="guide-extra">
      <Select label="Що це, на вашу думку (необов’язково)" value={ext.guide_id ?? ''} onChange={(v) => setExt({ ...ext, guide_id: v || null })} placeholder="Не знаю — визначить агроном" options={options}
        hint="Це лише ваша підказка — остаточно визначає агроном" />
      {current && <div class="row"><GuideImage entry={current} size="sm" /><a href={`/identifier/${current.id}`} target="_blank" rel="noopener">Ознаки «{current.name}» у визначнику ↗</a></div>}
      <p class="small">
        <a href={`/identifier?kind=${category}`} target="_blank" rel="noopener"><Icon name="book" size={16} /> Визначник за ознаками</a>
        {' · '}
        <a href={`/scanner?task=${category}${fieldId ? `&field_id=${fieldId}` : ''}`}><Icon name="scan" size={16} /> Розпізнати за фото (ШІ)</a>
      </p>
    </div>
  );
}

/** У записі: об’єкт із визначника, гіпотези ШІ з версією моделі, підтвердження чи виправлення агрономом. */
export function ObservationAiBlock({ observation: o }: ObservationDetailExtraProps) {
  const guide = useGuide();
  const dets = useApi<{ items: Detection[] }>(o.has_ai ? `/api/v1/observations/${o.id}/detections` : null);
  if (!o.guide_id && !o.has_ai) return null;
  const entry = (guide.data?.items ?? []).find((e) => e.id === o.guide_id);
  return (
    <Card title="Об’єкт і ШІ-підказка" id="ai">
      {entry ? (
        <div class="row" style="align-items:flex-start">
          <GuideImage entry={entry} size="sm" />
          <div class="grow">
            <strong><a href={`/identifier/${entry.id}`}>{entry.name}</a></strong> <i class="small muted">{entry.latin}</i>{' '}
            {o.status === 'confirmed' ? <Badge tone="ok">підтверджено агрономом</Badge> : o.status === 'rejected' ? <Badge tone="danger">запис відхилено</Badge> : <Badge tone="warn">припущення автора</Badge>}
            <p class="small">{entry.summary} <a href={`/identifier/${entry.id}#ipm`}>IPM-заходи</a></p>
          </div>
        </div>
      ) : o.guide_name ? <p>{o.guide_name}</p> : <p class="muted">Об’єкт ще не визначено.</p>}
      {dets.loading && !dets.data ? <Spinner /> : dets.data?.items.map((d) => (
        <div class="ai-detection">
          <h3 class="small">ШІ-підказка · {d.model.name} {d.model.version}{d.model.demo ? ' (демо-модель)' : ''} · {fmtDateTime(d.created_at)}</h3>
          {d.hypotheses.length ? (
            <ol class="small">
              {d.hypotheses.map((h) => (
                <li>
                  {h.guide_id ? <a href={`/identifier/${h.guide_id}`}>{h.name}</a> : h.name} — {Math.round(h.confidence * 100)} %
                  {d.user_choice === h.guide_id && <> <Badge>вибір автора</Badge></>}
                  {d.verified_class && d.verified_class === h.guide_id && <> <Badge tone="ok">висновок агронома</Badge></>}
                </li>
              ))}
            </ol>
          ) : <p class="small muted">ШІ не дав гіпотез.</p>}
          <p class="small muted">
            {d.recognized ? `Вище порогу ${Math.round(d.threshold * 100)} %` : `Нижче порогу ${Math.round(d.threshold * 100)} % — «не вдалося розпізнати»`}
            {d.user_choice === 'unsure' && ' · автор не впевнений'} · стан: {DETECTION_STATUS_TEXT[d.status] ?? d.status}
            {d.verified_by_name && ` · перевірив ${d.verified_by_name}`}{d.status === 'corrected' && d.verified_name ? ` (визначено: ${d.verified_name})` : ''}
          </p>
        </div>
      ))}
    </Card>
  );
}

interface CommentsData {
  items: Array<{ id: string; kind: 'comment' | 'request_info'; body: string; created_at: string; author_name: string; author_role: string; mine: boolean }>;
  can_comment: boolean;
  can_request_info: boolean;
  info_requested_at: string | null;
}

const ROLE_TEXT: Record<string, string> = { agronomist: 'агроном', teacher: 'викладач', admin: 'адміністратор', manager: 'керівник', student: 'студент' };

export function ObservationComments({ observation: o, reload, me }: ObservationDetailExtraProps) {
  const c = useApi<CommentsData>(`/api/v1/observations/${o.id}/comments`);
  const [text, setText] = useState('');
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    try {
      await post(`/api/v1/observations/${o.id}/comments`, { body: text, kind: ask ? 'request_info' : 'comment' });
      setText('');
      setAsk(false);
      c.reload();
      reload();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const data = c.data;
  return (
    <Card title={`Коментарі${data?.items.length ? ` (${data.items.length})` : ''}`} id="comments">
      {data?.info_requested_at && (o.created_by === me?.user.id
        ? <Alert tone="warn" title="Агроном просить уточнення">Дайте відповідь у коментарі (за потреби — додайте нове спостереження з фото зблизька).</Alert>
        : <Alert tone="info" title="Очікує уточнення від автора">Запис позначено в черзі перевірки, доки автор не відповість.</Alert>)}
      {c.loading && !data ? <Spinner /> : !data?.items.length ? <p class="muted">Коментарів ще немає.</p> : (
        <ol class="comments">
          {data.items.map((m) => (
            <li class={m.mine ? 'mine' : ''}>
              <div class="small"><strong>{m.author_name}</strong> <span class="muted">· {ROLE_TEXT[m.author_role] ?? m.author_role} · <time dateTime={m.created_at} title={fmtDateTime(m.created_at)}>{fmtRelative(m.created_at)}</time></span>
                {m.kind === 'request_info' && <> <Badge tone="warn">просить уточнення</Badge></>}</div>
              <p class="comment-body">{m.body}</p>
            </li>
          ))}
        </ol>
      )}
      {data?.can_comment && (
        <div>
          <TextArea label="Ваш коментар" value={text} onInput={setText} rows={3} maxLength={2000} />
          {data.can_request_info && <Checkbox checked={ask} onChange={setAsk} label="Попросити автора уточнити (позначка в черзі перевірки)" />}
          <div class="row end"><Button variant="primary" busy={busy} disabled={text.trim().length < 2} onClick={send}>Надіслати</Button></div>
        </div>
      )}
    </Card>
  );
}
