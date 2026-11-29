// Об'єктна авторизація (ТЗ §13, OWASP BOLA/IDOR): кожен запит до поля чи пов'язаного об'єкта
// перевіряє доступ конкретного користувача саме до цього об'єкта. Чуже → 404.
import { one, query, type Queryable } from '../db/pool.js';
import { forbidden, notFound, type AuthUser } from '../http/core.js';
import type { Role } from '../../../shared/src/domain.js';

/**
 * SQL-умова «поле f доступне користувачу» з посиланням на параметр (uuid користувача) і роль.
 * Адмін — усі поля; персонал — поля господарств, де він учасник; будь-хто — призначені йому
 * або створені ним поля.
 */
export function fieldAccessSql(alias: string, userParam: string, roleParam: string): string {
  return `(${roleParam}::text = 'admin'
    OR ${alias}.farm_id IN (SELECT fm.farm_id FROM farm_members fm WHERE fm.user_id = ${userParam}::uuid)
    OR EXISTS (SELECT 1 FROM field_assignments fa WHERE fa.field_id = ${alias}.id AND fa.user_id = ${userParam}::uuid)
    OR ${alias}.created_by = ${userParam}::uuid)`;
}

export interface FieldRow {
  id: string;
  farm_id: string;
  name: string;
  boundary: unknown;
  area_ha: number;
  area_source: 'geometry' | 'manual';
  area_manual_reason: string | null;
  geometry_area_ha: number | null;
  geometry_source: string | null;
  geometry_accuracy_m: number | null;
  geometry_updated_at: string | null;
  crs: string;
  centroid_lat: number | null;
  centroid_lon: number | null;
  soil_type: string | null;
  soil_status: 'known' | 'unknown' | 'simulated';
  soil_unknown_marked_at: string | null;
  privacy_level: 'private' | 'coarse';
  cadastral_number: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  version: number;
  farm_type: 'virtual' | 'educational' | 'real';
  farm_timezone: string;
  farm_name: string;
  is_member: boolean;
  is_assigned: boolean;
}

export const FIELD_SELECT = `
  f.id, f.farm_id, f.name, f.boundary, f.area_ha, f.area_source, f.area_manual_reason, f.geometry_area_ha,
  f.geometry_source, f.geometry_accuracy_m, f.geometry_updated_at, f.crs, f.centroid_lat, f.centroid_lon,
  f.soil_type, f.soil_status, f.soil_unknown_marked_at, f.privacy_level, f.cadastral_number, f.created_by, f.created_at, f.updated_at, f.archived_at, f.version,
  fm.type AS farm_type, fm.timezone AS farm_timezone, fm.name AS farm_name`;

export type FieldMode = 'read' | 'record' | 'manage';

export const STAFF: Role[] = ['teacher', 'agronomist', 'manager', 'admin'];
export const REVIEWERS: Role[] = ['agronomist', 'teacher', 'admin'];

export function isStaff(u: AuthUser): boolean {
  return STAFF.includes(u.role);
}

/**
 * Поле з перевіркою доступу.
 *  - read: перегляд;
 *  - record: польові записи (спостереження, факти) — не на архівному полі;
 *  - manage: зміна меж, архів, призначення — персонал господарства або автор поля.
 */
export async function getFieldFor(db: Queryable, user: AuthUser, fieldId: string, mode: FieldMode = 'read', opts: { forUpdate?: boolean } = {}): Promise<FieldRow> {
  const row = await one<FieldRow>(
    `SELECT ${FIELD_SELECT},
            (f.farm_id IN (SELECT farm_id FROM farm_members WHERE user_id = $2::uuid)) AS is_member,
            EXISTS (SELECT 1 FROM field_assignments fa WHERE fa.field_id = f.id AND fa.user_id = $2::uuid) AS is_assigned
       FROM fields f JOIN farms fm ON fm.id = f.farm_id
      WHERE f.id = $1 AND ${fieldAccessSql('f', '$2', '$3')}
      ${opts.forUpdate ? 'FOR UPDATE OF f' : ''}`,
    [fieldId, user.id, user.role],
    db
  );
  if (!row) throw notFound('Поле не знайдено або у вас немає до нього доступу');
  if (mode === 'record') {
    if (row.archived_at) throw forbidden('Поле в архіві — нові записи не приймаються');
  }
  if (mode === 'manage') {
    const canManage = user.role === 'admin' || (isStaff(user) && row.is_member) || row.created_by === user.id;
    if (!canManage) throw forbidden('Змінювати поле може його автор або працівник господарства');
  }
  return row;
}

/** Доступ до господарства: адмін або учасник; для студента — господарства його груп (лише перегляд). */
export async function getFarmFor(db: Queryable, user: AuthUser, farmId: string, mode: 'read' | 'manage' = 'read'): Promise<{ id: string; name: string; type: string; timezone: string; created_by: string | null; is_member: boolean }> {
  const row = await one(
    `SELECT f.id, f.name, f.type, f.timezone, f.created_by,
            EXISTS (SELECT 1 FROM farm_members m WHERE m.farm_id = f.id AND m.user_id = $2::uuid) AS is_member,
            EXISTS (SELECT 1 FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE g.farm_id = f.id AND gm.user_id = $2::uuid) AS in_group
       FROM farms f WHERE f.id = $1`,
    [farmId, user.id],
    db
  );
  if (!row) throw notFound('Господарство не знайдено');
  const isOwnerVirtual = row.type === 'virtual' && row.created_by === user.id;
  const canRead = user.role === 'admin' || row.is_member || row.in_group || isOwnerVirtual;
  if (!canRead) throw notFound('Господарство не знайдено');
  if (mode === 'manage' && !(user.role === 'admin' || (isStaff(user) && row.is_member) || isOwnerVirtual)) {
    throw forbidden('Керувати даними господарства можуть його працівники');
  }
  return row;
}

/** Цикл культури (поле в сезоні) з перевіркою доступу до поля. */
export async function getCycleFor(db: Queryable, user: AuthUser, cycleId: string, mode: FieldMode = 'read') {
  const c = await one<{ id: string; field_id: string }>('SELECT id, field_id FROM crop_cycles WHERE id = $1', [cycleId], db);
  if (!c) throw notFound('Культуру на полі не знайдено');
  const field = await getFieldFor(db, user, c.field_id, mode);
  const cycle = await one(
    `SELECT cc.*, cr.name AS crop_name, cr.name_genitive AS crop_name_genitive, cr.status AS crop_status, v.name AS variety_name, pc.name AS predecessor_name,
            s.year AS season_year, s.title AS season_title
       FROM crop_cycles cc
       JOIN crops cr ON cr.id = cc.crop_id
       JOIN seasons s ON s.id = cc.season_id
       LEFT JOIN varieties v ON v.id = cc.variety_id
       LEFT JOIN crops pc ON pc.id = cc.predecessor_crop_id
      WHERE cc.id = $1`,
    [cycleId],
    db
  );
  return { cycle, field };
}

/** Хто отримує нагадування по полю: призначені студенти, а якщо їх немає — автор поля. */
export async function fieldRecipients(db: Queryable, fieldId: string): Promise<string[]> {
  const assigned = await query<{ user_id: string }>('SELECT user_id FROM field_assignments WHERE field_id = $1', [fieldId], db);
  if (assigned.length) return assigned.map((r) => r.user_id);
  const owner = await one<{ created_by: string | null }>('SELECT created_by FROM fields WHERE id = $1', [fieldId], db);
  return owner?.created_by ? [owner.created_by] : [];
}
