// Фонова перевірка ресурсів господарства: запаси нижче мінімуму, строки придатності, планове ТО.
// Повтори не дублюються (dedupe_key), категорія «Техніка і склад» вимикається користувачем.
import { query, type Queryable } from '../../db/pool.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { EPS, expiryStatus, stockStatus } from '../../../../shared/src/inventory.js';
import { serviceDue } from '../../../../shared/src/machinery.js';
import { convert, convertible, type Unit } from '../../../../shared/src/units.js';
import { notifyUsers } from '../notifications/notify.js';
import { resourceRecipients } from './inventory.service.js';
import { refreshMachine } from '../machinery/machinery.service.js';

export async function resourcesJob(db: Queryable, now = new Date()): Promise<Record<string, number>> {
  const stats = { low_stock: 0, expiry: 0, maintenance: 0 };
  const farms = await query<{ id: string; timezone: string }>('SELECT id, timezone FROM farms', [], db);
  for (const farm of farms) {
    const recipients = await resourceRecipients(db, farm.id);
    if (!recipients.length) continue;
    const today = dateInTz(now, farm.timezone);
    const week = Math.floor(Date.parse(today + 'T00:00:00Z') / (7 * 86400000));

    const products = await query<{ id: string; name: string; unit: Unit; min_stock_value: number }>(
      'SELECT id, name, unit, min_stock_value::float8 AS min_stock_value FROM products WHERE farm_id = $1 AND archived_at IS NULL AND min_stock_value IS NOT NULL',
      [farm.id],
      db
    );
    for (const p of products) {
      const lots = await query<{ balance: number; unit: Unit }>('SELECT b.balance::float8 AS balance, b.unit FROM lot_balances b WHERE b.product_id = $1', [p.id], db);
      const bal = lots.reduce((s, l) => s + (convertible(l.unit, p.unit) ? convert({ value: l.balance, unit: l.unit }, p.unit).value : 0), 0);
      const st = stockStatus(bal, p.min_stock_value);
      if (st === 'ok') continue;
      stats.low_stock += await notifyUsers(db, recipients, {
        category: 'resources',
        type: 'stock_low',
        title: st === 'out' ? `Закінчився матеріал: ${p.name}` : `Запас нижче мінімуму: ${p.name}`,
        body: `Залишок ${Math.round(bal * 10) / 10} ${p.unit}, мінімум ${p.min_stock_value} ${p.unit}.`,
        link: `/inventory/products/${p.id}`,
        dedupeKey: `stock_low:${p.id}:${week}`
      });
    }

    const lots = await query<{ id: string; lot_code: string; name: string; expires_at: string; balance: number; unit: string }>(
      `SELECT l.id, l.lot_code, l.name, l.expires_at, b.balance::float8 AS balance, l.quantity_unit AS unit
         FROM input_lots l JOIN lot_balances b ON b.lot_id = l.id WHERE l.farm_id = $1 AND l.expires_at IS NOT NULL AND b.balance > $2`,
      [farm.id, EPS],
      db
    );
    for (const l of lots) {
      const ex = expiryStatus(l.expires_at, today);
      if (ex !== 'soon' && ex !== 'expired') continue;
      stats.expiry += await notifyUsers(db, recipients, {
        category: 'resources',
        type: 'lot_expiry',
        title: ex === 'expired' ? `Минув строк придатності: ${l.name}, партія ${l.lot_code}` : `Спливає строк придатності: ${l.name}, партія ${l.lot_code}`,
        body: `Строк до ${l.expires_at}, на залишку ${l.balance} ${l.unit}. ${ex === 'expired' ? 'Партія не використовується в розподілі FIFO — оформіть списання.' : 'Використайте першою або сплануйте списання.'}`,
        link: `/inventory/lots/${l.id}`,
        dedupeKey: `lot_expiry:${l.id}:${ex}`
      });
    }

    const machines = await query<{ id: string; model: string; asset_code: string }>('SELECT id, model, asset_code FROM machinery WHERE farm_id = $1 AND retired_at IS NULL', [farm.id], db);
    for (const m of machines) {
      const state = await refreshMachine(db, m.id, farm.timezone);
      if (!state) continue;
      const plans = await query<{ id: string; title: string; due_date: string | null; due_hours: number | null }>(
        `SELECT id, title, due_date, due_hours::float8 AS due_hours FROM maintenance_plans WHERE machinery_id = $1 AND status = 'planned'`,
        [m.id],
        db
      );
      for (const p of plans) {
        const due = serviceDue(p, state.hours, today);
        if (due === 'ok') continue;
        stats.maintenance += await notifyUsers(db, recipients, {
          category: 'resources',
          type: 'maintenance_due',
          title: `${due === 'overdue' ? 'Прострочено' : 'Наближається'} ${p.title.toLowerCase()}: ${m.model} (${m.asset_code})`,
          body: [p.due_date ? `Строк: ${p.due_date}.` : '', p.due_hours !== null ? `За мотогодинами: ${p.due_hours} (зараз ${state.hours}).` : ''].filter(Boolean).join(' '),
          link: `/machinery/${m.id}`,
          dedupeKey: `maint:${p.id}:${due}`
        });
      }
    }
  }
  return stats;
}
