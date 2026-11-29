// Агрокалендар на сервері: генерація подій після факту посіву і планування нагадувань (ТЗ §31).
import { one, query, type Queryable } from '../../db/pool.js';
import { buildCalendar, sowingSummary, type CropCalendarParams, type HarvestWindow, type CalendarEventDraft } from '../../../../shared/src/agrocalendar.js';
import { categoryForEvent } from '../../../../shared/src/notifications.js';
import { dateInTz, zonedTimeToUtc } from '../../../../shared/src/dates.js';
import { fieldRecipients } from '../access.js';
import { notifyUsers } from '../notifications/notify.js';

export const REMINDER_TIME = '08:00';

export async function cropParams(db: Queryable, cropId: string, varietyId: string | null): Promise<CropCalendarParams> {
  const c = await one(
    `SELECT c.*, s.title AS source_title FROM crops c LEFT JOIN sources s ON s.id = c.source_id WHERE c.id = $1`,
    [cropId],
    db
  );
  if (!c) throw new Error(`Невідома культура ${cropId}`);
  const vr = varietyId ? await one('SELECT * FROM varieties WHERE id = $1', [varietyId], db) : null;
  const vegMin = vr?.veg_days_min ?? c.veg_days_min;
  const vegMax = vr?.veg_days_max ?? c.veg_days_max;
  return {
    cropId: c.id,
    cropName: c.name,
    cropNameGenitive: c.name_genitive,
    isWinter: c.is_winter,
    emergenceDays: c.emergence_days_min !== null ? [c.emergence_days_min, c.emergence_days_max] : null,
    emergenceCheckDays: c.emergence_check_days,
    scoutingIntervalDays: c.scouting_interval_days,
    vegDays: vegMin !== null && vegMin !== undefined && vegMax !== null && vegMax !== undefined ? [vegMin, vegMax] : null,
    gddRequired: vr?.gdd_required ?? c.gdd_required,
    baseTempC: c.base_temp_c,
    springResume: c.spring_resume,
    sourceId: (vr?.veg_days_min ? vr?.source_id : null) ?? c.source_id,
    sourceTitle: c.source_title ?? '',
    contentStatus: c.status,
    version: c.version
  };
}

const REMINDER_TEXT: Partial<Record<CalendarEventDraft['type'], (field: string) => { title: string; body?: string }>> = {
  emergence_check: (f) => ({ title: `Час перевірити сходи на полі ${f}`, body: 'Підрахуйте рослини на облікових точках і вкажіть методику.' }),
  scouting: (f) => ({ title: `Плановий огляд поля ${f}: шкідники, хвороби, бур’яни` }),
  vegetation_resume: (f) => ({ title: `Огляд після перезимівлі на полі ${f}`, body: 'Оцініть стан посівів після зими; строк орієнтовний.' }),
  harvest_approach_14: (f) => ({ title: `До орієнтовного збору на полі ${f} — 14 днів`, body: 'Вікно збору — прогноз. Плануйте техніку й перевірку стиглості.' }),
  harvest_approach_3: (f) => ({ title: `До орієнтовного збору на полі ${f} — 3 дні` }),
  harvest_window: (f) => ({ title: `Почалося орієнтовне вікно збору на полі ${f}`, body: 'Перевірте стиглість і вологість зерна. Рішення про початок збору приймає агроном.' })
};

interface CycleCtx {
  id: string;
  field_id: string;
  field_name: string;
  crop_id: string;
  variety_id: string | null;
  sowing_date: string;
  timezone: string;
  crop_name: string;
}

async function loadCycle(db: Queryable, cycleId: string): Promise<CycleCtx> {
  const c = await one<CycleCtx>(
    `SELECT cc.id, cc.field_id, f.name AS field_name, cc.crop_id, cc.variety_id, cc.sowing_date, fm.timezone, cr.name AS crop_name
       FROM crop_cycles cc JOIN fields f ON f.id = cc.field_id JOIN farms fm ON fm.id = f.farm_id JOIN crops cr ON cr.id = cc.crop_id
      WHERE cc.id = $1`,
    [cycleId],
    db
  );
  if (!c || !c.sowing_date) throw new Error('Цикл без дати посіву');
  return c;
}

async function scheduleEventReminders(db: Queryable, cycle: CycleCtx, events: Array<CalendarEventDraft & { id: string }>, recipients: string[], now: Date): Promise<void> {
  const today = dateInTz(now, cycle.timezone);
  for (const e of events) {
    const tmpl = REMINDER_TEXT[e.type];
    if (!tmpl || e.plannedFrom < today) continue;
    const t = tmpl(cycle.field_name);
    await notifyUsers(db, recipients, {
      category: categoryForEvent(e.type),
      type: e.type,
      title: t.title,
      body: t.body ?? null,
      fieldId: cycle.field_id,
      cropId: cycle.crop_id,
      eventId: e.id,
      link: `/fields/${cycle.field_id}?tab=calendar`,
      fireAt: zonedTimeToUtc(e.plannedFrom, REMINDER_TIME, cycle.timezone),
      dedupeKey: `event:${e.id}`
    });
  }
}

/** Повна генерація календаря після факту посіву. Повторний посів (виправлення) перебудовує календар. */
export async function generateCalendar(db: Queryable, cycleId: string, actorId: string, factId: string, now = new Date()): Promise<{ harvest: HarvestWindow | null; summary: string; events: number }> {
  const cycle = await loadCycle(db, cycleId);
  const params = await cropParams(db, cycle.crop_id, cycle.variety_id);
  const { events, harvest } = buildCalendar(cycle.sowing_date, cycle.field_name, params);

  // попередні (заплановані) нагадування цього циклу скасовуються, події перебудовуються
  await query(
    `UPDATE notifications SET status = 'cancelled' WHERE status = 'scheduled' AND event_id IN (SELECT id FROM calendar_events WHERE crop_cycle_id = $1)`,
    [cycleId],
    db
  );
  await query(`DELETE FROM calendar_events WHERE crop_cycle_id = $1 AND status = 'scheduled'`, [cycleId], db);

  const inserted: Array<CalendarEventDraft & { id: string }> = [];
  for (const e of events) {
    const row = await one<{ id: string }>(
      `INSERT INTO calendar_events (crop_cycle_id, field_id, type, title, planned_from, planned_to, method, is_forecast, source_id, note, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [cycleId, cycle.field_id, e.type, e.title, e.plannedFrom, e.plannedTo, e.method, e.isForecast, e.sourceId, e.note ?? null, e.type === 'sowing' ? 'done' : 'scheduled'],
      db
    );
    inserted.push({ ...e, id: row!.id });
  }
  await query(
    `UPDATE crop_cycles SET harvest_from = $2, harvest_to = $3, harvest_method = $4, harvest_note = $5, crop_ref_version = $6, updated_at = now() WHERE id = $1`,
    [cycleId, harvest?.from ?? null, harvest?.to ?? null, harvest?.method === 'gdd' ? 'gdd' : harvest ? 'days' : null, harvest?.note ?? null, params.version],
    db
  );

  const recipients = [...new Set([...(await fieldRecipients(db, cycle.field_id)), actorId])];
  const summary = sowingSummary(params.cropNameGenitive ?? params.cropName, cycle.field_name, cycle.sowing_date, harvest);
  await notifyUsers(db, recipients, {
    category: 'sowing_harvest',
    type: 'sowing_recorded',
    title: `Посів зафіксовано: поле ${cycle.field_name}`,
    body: summary,
    fieldId: cycle.field_id,
    cropId: cycle.crop_id,
    link: `/fields/${cycle.field_id}?tab=calendar`,
    dedupeKey: `sowing:${cycleId}:${factId}`
  });
  await scheduleEventReminders(db, cycle, inserted, recipients, now);
  return { harvest, summary, events: inserted.length };
}

/** Уточнення вікна збору (наприклад, за GDD): оновлюються лише події збору та їхні нагадування. */
export async function applyHarvestWindow(db: Queryable, cycleId: string, window: HarvestWindow, now = new Date()): Promise<boolean> {
  const cycle = await loadCycle(db, cycleId);
  const cur = await one<{ harvest_from: string | null; harvest_to: string | null; harvest_method: string | null }>(
    'SELECT harvest_from, harvest_to, harvest_method FROM crop_cycles WHERE id = $1',
    [cycleId],
    db
  );
  if (cur && cur.harvest_from === window.from && cur.harvest_to === window.to && cur.harvest_method === window.method) return false;
  const params = await cropParams(db, cycle.crop_id, cycle.variety_id);
  const { events } = buildCalendar(cycle.sowing_date, cycle.field_name, params, window);
  const harvestTypes = ['harvest_approach_14', 'harvest_approach_3', 'harvest_window'];
  await query(
    `UPDATE notifications SET status = 'cancelled' WHERE status = 'scheduled'
        AND event_id IN (SELECT id FROM calendar_events WHERE crop_cycle_id = $1 AND type = ANY($2) AND status = 'scheduled')`,
    [cycleId, harvestTypes],
    db
  );
  await query(`DELETE FROM calendar_events WHERE crop_cycle_id = $1 AND type = ANY($2) AND status = 'scheduled'`, [cycleId, harvestTypes], db);
  const inserted: Array<CalendarEventDraft & { id: string }> = [];
  for (const e of events.filter((x) => harvestTypes.includes(x.type))) {
    const row = await one<{ id: string }>(
      `INSERT INTO calendar_events (crop_cycle_id, field_id, type, title, planned_from, planned_to, method, is_forecast, source_id, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9) RETURNING id`,
      [cycleId, cycle.field_id, e.type, e.title, e.plannedFrom, e.plannedTo, e.method, e.sourceId, e.note ?? null],
      db
    );
    inserted.push({ ...e, id: row!.id });
  }
  await query(
    `UPDATE crop_cycles SET harvest_from = $2, harvest_to = $3, harvest_method = $4, harvest_note = $5, updated_at = now(), version = version + 1 WHERE id = $1`,
    [cycleId, window.from, window.to, window.method === 'gdd' ? 'gdd' : 'days', window.note],
    db
  );
  const recipients = await fieldRecipients(db, cycle.field_id);
  await scheduleEventReminders(db, cycle, inserted, recipients, now);
  return true;
}

/** Після збору врожаю майбутні огляди й нагадування про збір скасовуються (події лишаються в історії як скасовані). */
export async function closeCalendarAfterHarvest(db: Queryable, cycleId: string, actorId: string): Promise<void> {
  await query(
    `UPDATE notifications SET status = 'cancelled' WHERE status = 'scheduled' AND event_id IN (SELECT id FROM calendar_events WHERE crop_cycle_id = $1)`,
    [cycleId],
    db
  );
  await query(
    `UPDATE calendar_events SET status = CASE WHEN type = 'harvest_window' THEN 'done' ELSE 'cancelled' END,
            done_at = CASE WHEN type = 'harvest_window' THEN now() ELSE done_at END,
            done_by = CASE WHEN type = 'harvest_window' THEN $2::uuid ELSE done_by END, updated_at = now()
      WHERE crop_cycle_id = $1 AND status = 'scheduled'`,
    [cycleId, actorId],
    db
  );
}
