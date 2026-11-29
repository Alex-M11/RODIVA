// Доступ у навчальному контурі (ТЗ §13): студент — свої дані й курси/завдання своїх груп;
// викладач — групи, курси, завдання; агроном/керівник господарства — перегляд груп господарства.
import { one, query, type Queryable } from '../../db/pool.js';
import { forbidden, notFound, type AuthUser } from '../../http/core.js';

export const EDITOR_ROLES = ['teacher', 'agronomist', 'admin'] as const;
export const isEditor = (u: AuthUser) => (EDITOR_ROLES as readonly string[]).includes(u.role);

export interface GroupRow {
  id: string;
  farm_id: string;
  name: string;
  teacher_id: string;
}

/** Група: read — учасник, викладач групи, персонал господарства, адмін; teach — викладач групи або адмін. */
export async function getGroupAccess(db: Queryable, user: AuthUser, groupId: string, mode: 'read' | 'teach' = 'read'): Promise<{ group: GroupRow; isTeacher: boolean; isMember: boolean }> {
  const g = await one<GroupRow>('SELECT id, farm_id, name, teacher_id FROM groups WHERE id = $1 AND archived_at IS NULL', [groupId], db);
  if (!g) throw notFound('Групу не знайдено');
  const isTeacher = user.role === 'admin' || g.teacher_id === user.id;
  const isMember = Boolean(await one('SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, user.id], db));
  const staff = ['agronomist', 'manager', 'teacher'].includes(user.role) && Boolean(await one('SELECT 1 FROM farm_members WHERE farm_id = $1 AND user_id = $2', [g.farm_id, user.id], db));
  if (!isTeacher && !isMember && !staff) throw notFound('Групу не знайдено');
  if (mode === 'teach' && !isTeacher) throw forbidden('Це може зробити викладач групи');
  return { group: g, isTeacher, isMember };
}

export async function studentGroupIds(db: Queryable, userId: string): Promise<string[]> {
  return (await query<{ group_id: string }>('SELECT group_id FROM group_members WHERE user_id = $1', [userId], db)).map((r) => r.group_id);
}

export async function groupStudentIds(db: Queryable, groupId: string): Promise<string[]> {
  return (await query<{ user_id: string }>(`SELECT gm.user_id FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = $1 AND u.status = 'active'`, [groupId], db)).map((r) => r.user_id);
}
