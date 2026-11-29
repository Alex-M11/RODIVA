// Агрокалендар: події циклу, найближчі дії, позначка «виконано», експорт .ics (ТЗ §31.4).
import { getPool, one, query } from '../../db/pool.js';
import { Router, idParam, intQuery, me, notFound, rawReply, type Ctx } from '../../http/core.js';
import { fieldAccessSql, getCycleFor, getFieldFor } from '../access.js';
import { addDays, todayIso } from '../../../../shared/src/dates.js';
import { audit } from '../audit/audit.js';

async function cycleCalendar(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const { cycle, field } = await getCycleFor(getPool(), user, id, 'read');
  const events = await query(
    `SELECT e.id, e.type, e.title, e.planned_from, e.planned_to, e.method, e.is_forecast, e.source_id, e.note, e.status, e.done_at,
            s.title AS source_title, s.url AS source_url,
            (SELECT json_agg(json_build_object('status', n.status, 'fire_at', n.fire_at, 'reason', n.suppressed_reason))
               FROM notifications n WHERE n.event_id = e.id AND n.user_id = $2) AS my_notifications
       FROM calendar_events e LEFT JOIN sources s ON s.id = e.source_id
      WHERE e.crop_cycle_id = $1 ORDER BY e.planned_from, e.type`,
    [id, user.id]
  );
  const crop = await one(
    `SELECT c.id, c.name, c.status, c.version, c.review_note, s.title AS source_title, s.url AS source_url, s.checked_at
       FROM crops c LEFT JOIN sources s ON s.id = c.source_id WHERE c.id = $1`,
    [cycle.crop_id]
  );
  return {
    cycle: {
      id: cycle.id, field_id: field.id, field_name: field.name, crop_name: cycle.crop_name, crop_name_genitive: cycle.crop_name_genitive, variety_name: cycle.variety_name,
      sowing_date: cycle.sowing_date, harvest_from: cycle.harvest_from, harvest_to: cycle.harvest_to,
      harvest_method: cycle.harvest_method, harvest_note: cycle.harvest_note, status: cycle.status
    },
    crop_reference: crop,
    events
  };
}

async function upcoming(ctx: Ctx) {
  const user = me(ctx);
  const days = intQuery(ctx, 'days', 14, 1, 120);
  const today = todayIso();
  const rows = await query(
    `SELECT e.id, e.type, e.title, e.planned_from, e.planned_to, e.is_forecast, e.status, e.crop_cycle_id, e.field_id, f.name AS field_name
       FROM calendar_events e JOIN fields f ON f.id = e.field_id
      WHERE ${fieldAccessSql('f', '$1', '$2')} AND f.archived_at IS NULL AND e.status = 'scheduled'
        AND e.type <> 'emergence_expected'
        AND e.planned_to >= $3 AND e.planned_from <= $4
      ORDER BY e.planned_from LIMIT 50`,
    [user.id, user.role, addDays(today, -7), addDays(today, days)]
  );
  return { items: rows, today };
}

async function markEventDone(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const e = await one<{ id: string; field_id: string }>('SELECT id, field_id FROM calendar_events WHERE id = $1', [id]);
  if (!e) throw notFound('Подію не знайдено');
  await getFieldFor(getPool(), user, e.field_id, 'record');
  await query(`UPDATE calendar_events SET status = 'done', done_at = now(), done_by = $2, updated_at = now() WHERE id = $1 AND status = 'scheduled'`, [id, user.id]);
  await query(`UPDATE notifications SET status = 'done' WHERE event_id = $1 AND user_id = $2 AND status IN ('scheduled', 'sent', 'read')`, [id, user.id]);
  await audit(getPool(), ctx, { action: 'calendar.done', objectType: 'calendar_event', objectId: id, after: { field_id: e.field_id } });
  return { ok: true };
}

function icsEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Згортання рядків iCalendar до 75 октетів (RFC 5545 §3.1) без розриву UTF-8. */
export function foldIcsLine(line: string): string {
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

async function exportIcs(ctx: Ctx) {
  const user = me(ctx);
  const rows = await query(
    `SELECT e.id, e.type, e.title, e.planned_from, e.planned_to, e.is_forecast, e.note, e.status, e.updated_at
       FROM calendar_events e JOIN fields f ON f.id = e.field_id
      WHERE ${fieldAccessSql('f', '$1', '$2')} AND e.status <> 'cancelled'
      ORDER BY e.planned_from`,
    [user.id, user.role]
  );
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//RODIVA//Agrocalendar//UK',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:RODIVA — агрокалендар',
    'X-WR-TIMEZONE:Europe/Kyiv'
  ];
  for (const e of rows) {
    const end = addDays(e.planned_to, 1).replace(/-/g, '');
    const summary = e.is_forecast ? `${e.title} (прогноз)` : e.title;
    const desc = [e.note, e.is_forecast ? 'Орієнтовна дата — прогноз, буде уточнюватися.' : null, e.status === 'done' ? 'Виконано.' : null].filter(Boolean).join(' ');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${e.id}@rodiva`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${String(e.planned_from).replace(/-/g, '')}`,
      `DTEND;VALUE=DATE:${end}`,
      `SUMMARY:${icsEscape(summary)}`,
      ...(desc ? [`DESCRIPTION:${icsEscape(desc)}`] : []),
      `STATUS:${e.status === 'done' ? 'CONFIRMED' : e.is_forecast ? 'TENTATIVE' : 'CONFIRMED'}`,
      'TRANSP:TRANSPARENT',
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  await audit(getPool(), ctx, { action: 'calendar.export_ics', objectType: 'user', objectId: user.id, after: { events: rows.length } });
  return rawReply(200, lines.map(foldIcsLine).join('\r\n') + '\r\n', {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'attachment; filename="rodiva-agrocalendar.ics"'
  });
}

export function registerCalendarRoutes(r: Router): void {
  r.get('/api/v1/crop-cycles/:id/calendar', cycleCalendar, { auth: true });
  r.get('/api/v1/calendar/upcoming', upcoming, { auth: true });
  r.post('/api/v1/calendar-events/:id/done', markEventDone, { auth: true });
  r.get('/api/v1/me/calendar.ics', exportIcs, { auth: true });
}
