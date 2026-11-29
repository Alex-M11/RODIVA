// Погода в клієнті (ТЗ §5.11, §11.1): вкладка поля, віджет головної, автозаповнення погоди у факті операції.
import { useState } from 'preact/hooks';
import { ApiError, errorMessage, get, useApi } from '../lib/api.js';
import { fmtDate, fmtDateTime, fmtRelative } from '../lib/format.js';
import { Alert, Badge, Button, Card, Empty, ErrorBox, KV, SourceButton, Spinner } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import type { FieldTabProps } from './field-detail.js';
import type { WeatherState } from './fact-form.js';
import { fromLocalInput } from '../lib/format.js';

interface WeatherResp {
  source: { title: string; url: string; note: string; fetched_at: string; stale: boolean; error: string | null; age_minutes: number };
  location: { lat: number; lon: number; precision_note: string };
  horizon_days: number;
  today: string;
  current: any;
  daily: any[];
  hourly: any[];
  indicators: {
    frost: Array<{ date: string; tmin_c: number; critical: boolean; text: string }>;
    frost_notified: any[];
    spray: { windows: Array<{ from: string; to: string; hours: number }>; hours: Array<{ time: string; ok: boolean; reasons: string[] }>; limits: any; source: { title: string; url: string; note: string }; disclaimer: string };
    gdd: { crop_name: string; crop_name_genitive?: string | null; base_temp_c: number; required: number; accumulated: number | null; checked_at: string | null; harvest_method: string | null; sowing_date: string } | null;
  };
}

const t = (v: number | null | undefined, unit = '°C') => (v === null || v === undefined ? '—' : `${v.toLocaleString('uk-UA')} ${unit}`);
const hm = (s: string) => s.slice(11, 16);
const dm = (s: string) => `${s.slice(8, 10)}.${s.slice(5, 7)}`;

function SourceLine({ s }: { s: WeatherResp['source'] }) {
  return (
    <p class="small muted">
      Джерело: {s.title} · отримано {fmtDateTime(s.fetched_at)} ({fmtRelative(s.fetched_at)})
      {s.stale && <> · <Badge tone="warn">збережена копія — метеосервіс недоступний</Badge></>}
      {' '}<SourceButton title={s.title} url={s.url} note={s.note} />
    </p>
  );
}

export function WeatherTab({ field }: FieldTabProps) {
  const [refresh, setRefresh] = useState(0);
  const { data, loading, error, reload } = useApi<WeatherResp>(`/api/v1/fields/${field.id}/weather${refresh ? '?refresh=1' : ''}`, [refresh]);
  if (!field.boundary) return <Empty icon="map">У поля немає меж — погоду неможливо прив’язати до місця.</Empty>;
  if (loading && !data) return <Spinner label="Завантаження погоди…" />;
  if (!data) return <ErrorBox error={error} onRetry={reload} />;
  const { current, daily, hourly, indicators: ind } = data;
  const actual = daily.filter((d) => d.kind === 'actual');
  const forecast = daily.filter((d) => d.kind === 'forecast');
  return (
    <div>
      <div class="row between">
        <SourceLine s={data.source} />
        <Button small icon="refresh" onClick={() => setRefresh((x) => x + 1)}>Оновити</Button>
      </div>
      {ind.frost.length > 0 && (
        <Alert tone={ind.frost.some((f) => f.critical) ? 'danger' : 'warn'} title="Заморозки в прогнозі">
          <ul>{ind.frost.map((f) => <li>{dm(f.date)}: {f.text}</li>)}</ul>
          <p class="small">Це прогноз (горизонт {data.horizon_days} днів), а не факт. Рішення — за агрономом з урахуванням локальних умов.</p>
        </Alert>
      )}
      <div class="grid-2">
        <Card title="Зараз (модельні дані)" id="w-now">
          {current ? (
            <KV items={[
              ['Температура', t(current.temp_c)],
              ['Вітер', `${t(current.wind_ms, 'м/с')}${current.gust_ms ? `, пориви ${t(current.gust_ms, 'м/с')}` : ''}`],
              ['Опади', t(current.precip_mm, 'мм')],
              ['Вологість повітря', t(current.humidity_pct, '%')],
              ['Стан', current.text]
            ]} />
          ) : <p class="muted">Немає поточних даних.</p>}
          <p class="small muted" style="margin-top:8px">{data.location.precision_note}</p>
        </Card>
        <Card title="Розрахункові індикатори" id="w-ind">
          {ind.gdd ? (
            <div>
              <p><strong>Сума ефективних температур (GDD)</strong> для {(ind.gdd.crop_name_genitive ?? ind.gdd.crop_name).toLowerCase()}, база {ind.gdd.base_temp_c} °C:</p>
              {ind.gdd.accumulated !== null ? (
                <>
                  <div class="progress" role="progressbar" aria-valuemin={0} aria-valuemax={Number(ind.gdd.required)} aria-valuenow={Number(ind.gdd.accumulated)} aria-label="Накопичено GDD">
                    <span style={`width:${Math.min(100, (Number(ind.gdd.accumulated) / Number(ind.gdd.required)) * 100)}%`} />
                  </div>
                  <p class="small">Накопичено {ind.gdd.accumulated} з {ind.gdd.required} °C·діб від посіву {fmtDate(ind.gdd.sowing_date)} (без зимового спокою). Перераховано {ind.gdd.checked_at ? fmtRelative(ind.gdd.checked_at) : '—'}.</p>
                </>
              ) : <p class="small muted">Розрахунок виконується щотижня фоновим завданням.</p>}
              <p class="small muted">Вікно збору {ind.gdd.harvest_method === 'gdd' ? 'уточнено за GDD' : 'поки що — за тривалістю вегетації'}. Значення потреби — навчальні, з довідника.</p>
            </div>
          ) : <p class="muted">Для поточної культури немає даних GDD або посів ще не зафіксовано.</p>}
        </Card>
      </div>
      <Card title="Вікно для обприскування (інформаційно)" id="w-spray">
        <Alert tone="info">{ind.spray.disclaimer}</Alert>
        {ind.spray.windows.length ? (
          <ul>{ind.spray.windows.map((w) => <li>{dm(w.from)} {hm(w.from)} – {w.to.slice(0, 10) === w.from.slice(0, 10) ? '' : `${dm(w.to)} `}{hm(w.to)}: {w.hours} год придатних умов (за погодинним прогнозом)</li>)}</ul>
        ) : <p>У найближчі 48 год придатних вікон (≥ 2 год поспіль) немає.</p>}
        <details>
          <summary>Погодинно (48 год) і критерії</summary>
          <p class="small">Вітер {ind.spray.limits.windMinMs}–{ind.spray.limits.windMaxMs} м/с, пориви ≤ {ind.spray.limits.gustMaxMs} м/с, {ind.spray.limits.tempMinC}–{ind.spray.limits.tempMaxC} °C, вологість ≥ {ind.spray.limits.humidityMinPct} %, без опадів 2 год.</p>
          <div class="table-wrap" role="region" aria-label="Погодинна оцінка умов" tabIndex={0}>
            <table>
              <thead><tr><th scope="col">Час</th><th scope="col">°C</th><th scope="col">Вітер, м/с</th><th scope="col">Опади, мм</th><th scope="col">Оцінка</th></tr></thead>
              <tbody>{ind.spray.hours.map((h, i) => (
                <tr><th scope="row">{dm(h.time)} {hm(h.time)}</th><td>{hourly[i]?.temp_c ?? '—'}</td><td>{hourly[i]?.wind_ms ?? '—'}</td><td>{hourly[i]?.precip_mm ?? '—'}</td>
                  <td>{h.ok ? <span class="ok-text">придатно</span> : <span class="small">{h.reasons.join('; ')}</span>}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </details>
        <SourceButton title={ind.spray.source.title} url={ind.spray.source.url} note={ind.spray.source.note} />
      </Card>
      <div class="grid-2">
        <Card title={`Фактична погода (${actual.length} дн.)`} id="w-actual">
          <DailyTable rows={actual} />
        </Card>
        <Card title={`Прогноз на ${forecast.length} дн.`} id="w-forecast" actions={<Badge tone="forecast">прогноз</Badge>}>
          <DailyTable rows={forecast} />
          <p class="small muted">Точність прогнозу знижується з горизонтом. Критичні рішення не приймаються лише на основі прогнозу.</p>
        </Card>
      </div>
    </div>
  );
}

function DailyTable({ rows }: { rows: any[] }) {
  return (
    <div class="table-wrap" role="region" aria-label="Погода по днях" tabIndex={0}>
      <table>
        <thead><tr><th scope="col">Дата</th><th scope="col">Мін/макс, °C</th><th scope="col">Опади, мм</th><th scope="col">Вітер макс, м/с</th><th scope="col">Стан</th></tr></thead>
        <tbody>{rows.map((d) => (
          <tr><th scope="row">{dm(d.date)}</th><td class={d.tmin_c !== null && d.tmin_c <= 0 ? 'danger-text' : ''}>{d.tmin_c ?? '—'} / {d.tmax_c ?? '—'}</td><td>{d.precip_mm ?? '—'}</td><td>{d.wind_max_ms ?? '—'}</td><td>{d.text}</td></tr>
        ))}</tbody>
      </table>
    </div>
  );
}

export function WeatherWidget() {
  const fields = useApi<{ items: any[] }>('/api/v1/fields');
  const f = fields.data?.items.find((x) => x.current_cycle?.status === 'sown' && x.boundary) ?? fields.data?.items.find((x) => x.boundary);
  const w = useApi<WeatherResp>(f ? `/api/v1/fields/${f.id}/weather` : null);
  return (
    <Card title="Погода" id="weather-widget" actions={f && <a class="small" href={`/fields/${f.id}?tab=weather`}>Детально</a>}>
      {!f ? <p class="muted">Немає полів з межами.</p> : w.loading ? <Spinner /> : !w.data ? <p class="muted">{w.error?.message ?? 'Погода недоступна'}</p> : (
        <div>
          <p class="stat"><span class="value">{t(w.data.current?.temp_c)}</span><span class="label">{f.name} · {w.data.current?.text} · вітер {t(w.data.current?.wind_ms, 'м/с')}</span></p>
          {w.data.indicators.frost.length > 0 && <p class="danger-text"><Icon name="thermometer" size={16} /> {w.data.indicators.frost[0].text} ({dm(w.data.indicators.frost[0].date)})</p>}
          <p class="small muted">{w.data.source.stale ? 'Збережена копія · ' : ''}оновлено {fmtRelative(w.data.source.fetched_at)}</p>
        </div>
      )}
    </Card>
  );
}

/** Кнопка у формі факту: погода з метеосервісу на час операції (з позначкою джерела). */
export function WeatherFill({ field, at, onFill }: { field: any; at: string; onFill: (w: WeatherState) => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (!field.boundary) return null;
  const fill = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await get<any>(`/api/v1/fields/${field.id}/weather/at?time=${encodeURIComponent(fromLocalInput(at))}`);
      onFill({
        source: 'provider', temp: r.temp_c?.toString() ?? '', wind: r.wind_ms?.toString() ?? '', precip: r.precip_mm?.toString() ?? '',
        humidity: r.humidity_pct?.toString() ?? '', conditions: r.conditions ?? '', observedAt: r.observed_at, providerRef: r.provider_ref
      });
      setMsg(`Заповнено: ${r.source}, ${r.note}${r.stale ? ' (збережена копія)' : ''}. Перевірте й за потреби виправте за спостереженням у полі.`);
    } catch (e) {
      setMsg(e instanceof ApiError && e.offline ? 'Немає мережі — внесіть погоду вручну.' : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style="margin-bottom:12px">
      <Button small icon="cloud" busy={busy} onClick={fill}>Підтягнути з метеосервісу на час операції</Button>
      {msg && <p class="small" role="status">{msg}</p>}
    </div>
  );
}
