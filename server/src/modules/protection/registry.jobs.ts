// Нагадування щодо реєстру (ТЗ §9.1, §27.1): давно не звіряли з офіційним джерелом; препарат на
// складі втратив чинну реєстрацію або зник із чинної редакції.
import { one, query, type Queryable } from '../../db/pool.js';
import { dateInTz } from '../../../../shared/src/dates.js';
import { registrationValidOn } from '../../../../shared/src/protection.js';
import { notifyUsers } from '../notifications/notify.js';
import { resourceRecipients } from '../inventory/inventory.service.js';
import { currentEdition } from './registry.service.js';

export const REGISTRY_STALE_DAYS = 45;

export async function registryJob(db: Queryable, now = new Date()): Promise<Record<string, number>> {
  const stats = { stale: 0, stock: 0 };
  const today = dateInTz(now, 'Europe/Kyiv');
  const week = Math.floor(Date.parse(today + 'T00:00:00Z') / (7 * 86400000));
  const admins = (await query<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' AND status = 'active'`, [], db)).map((r) => r.id);
  const ed = await currentEdition(db);
  const age = ed?.checked_at ? Math.floor((Date.parse(today) - Date.parse(ed.checked_at)) / 86400000) : null;
  if (!ed || (age !== null && age > REGISTRY_STALE_DAYS)) {
    stats.stale += await notifyUsers(db, admins, {
      category: 'system',
      type: 'registry_stale',
      title: ed ? `Реєстр ЗЗР не звіряли ${age} днів` : 'Немає чинної редакції реєстру ЗЗР',
      body: ed ? `Чинна редакція: «${ed.title}», перевірено ${ed.checked_at}. Звірте з офіційним джерелом і оновіть дату перевірки або опублікуйте нову редакцію.` : 'Журнал обробок не може звіряти препарати з реєстром. Імпортуйте й опублікуйте редакцію.',
      link: '/registry?tab=editions',
      dedupeKey: `registry_stale:${ed?.id ?? 'none'}:${week}`
    });
  }
  if (!ed) return stats;
  const stock = await query<{ id: string; farm_id: string; name: string; registry_number: string }>(
    `SELECT id, farm_id, name, registry_number FROM products WHERE category = 'pesticide' AND registry_number IS NOT NULL AND archived_at IS NULL`,
    [],
    db
  );
  for (const p of stock) {
    const rp = await one<{ status: 'active' | 'expired' | 'revoked'; valid_until: string | null }>('SELECT status, valid_until FROM registry_products WHERE edition_id = $1 AND registration_number = $2', [ed.id, p.registry_number], db);
    const valid = rp ? registrationValidOn(rp, today) : { valid: false, reason: 'номера немає в чинній редакції реєстру' };
    if (valid.valid) continue;
    stats.stock += await notifyUsers(db, await resourceRecipients(db, p.farm_id), {
      category: 'resources',
      type: 'stock_registry_invalid',
      title: `Препарат на складі без чинної реєстрації: ${p.name}`,
      body: `№ ${p.registry_number}: ${valid.reason}. Не використовуйте його для обробок; оформіть повернення чи утилізацію за правилами.`,
      link: `/inventory?tab=stock`,
      dedupeKey: `stock_registry:${p.id}:${ed.id}`
    });
  }
  return stats;
}
