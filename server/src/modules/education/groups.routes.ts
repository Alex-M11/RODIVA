// Групи (ТЗ §12, §13): викладач створює групу з кодом приєднання, бачить прогрес студентів.
import { randomInt } from 'node:crypto';
import { getPool, one, query, tx } from '../../db/pool.js';
import { Router, created, forbidden, idParam, me, notFound, type AuthUser, type Ctx } from '../../http/core.js';
import { v } from '../../../../shared/src/validation.js';
import { audit } from '../audit/audit.js';
import { getFarmFor } from '../access.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newJoinCode(len = 8): string {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

export async function getGroupForTeacher(user: AuthUser, groupId: string, db = getPool()) {
  const g = await one('SELECT * FROM groups WHERE id = $1', [groupId], db);
  if (!g) throw notFound('Групу не знайдено');
  if (user.role === 'admin') return g;
  if (g.teacher_id === user.id) return g;
  if (['agronomist', 'manager'].includes(user.role)) {
    const m = await one('SELECT 1 FROM farm_members WHERE farm_id = $1 AND user_id = $2', [g.farm_id, user.id], db);
    if (m) return g;
  }
  throw notFound('Групу не знайдено');
}

async function listGroups(ctx: Ctx) {
  const user = me(ctx);
  const rows = await query(
    `SELECT g.id, g.name, g.join_code, g.farm_id, f.name AS farm_name, g.teacher_id, t.display_name AS teacher_name, g.created_at,
            (SELECT count(*) FROM group_members gm WHERE gm.group_id = g.id)::int AS members
       FROM groups g JOIN farms f ON f.id = g.farm_id JOIN users t ON t.id = g.teacher_id
      WHERE g.archived_at IS NULL AND (g.teacher_id = $1 OR $2 = 'admin'
         OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = $1)
         OR ($2 IN ('agronomist', 'manager') AND g.farm_id IN (SELECT farm_id FROM farm_members WHERE user_id = $1)))
      ORDER BY g.name`,
    [user.id, user.role]
  );
  // студенту код групи не потрібен
  return { items: user.role === 'student' ? rows.map(({ join_code: _c, ...rest }) => rest) : rows };
}

async function createGroup(ctx: Ctx) {
  const user = me(ctx);
  if (!['teacher', 'admin'].includes(user.role)) throw forbidden('Створювати групи може викладач');
  const b = await ctx.body(v.object({ name: v.string({ min: 2, max: 120 }), farm_id: v.uuid() }));
  return tx(async (db) => {
    const farm = await getFarmFor(db, user, b.farm_id, 'read');
    if (user.role !== 'admin' && !farm.is_member) throw forbidden('Викладач має бути учасником господарства групи');
    let code = newJoinCode();
    for (let i = 0; i < 5 && (await one('SELECT 1 FROM groups WHERE join_code = $1', [code], db)); i++) code = newJoinCode();
    const g = await one('INSERT INTO groups (farm_id, name, join_code, teacher_id) VALUES ($1, $2, $3, $4) RETURNING *', [b.farm_id, b.name, code, user.id], db);
    await audit(db, ctx, { action: 'group.create', objectType: 'group', objectId: g.id, after: { name: b.name, farm_id: b.farm_id } });
    return created(g);
  });
}

async function groupDetail(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const g = await getGroupForTeacher(user, id);
  const members = await query(
    `SELECT u.id, u.display_name, u.study_year, gm.joined_at,
            (SELECT array_agg(f.name ORDER BY f.name) FROM field_assignments fa JOIN fields f ON f.id = fa.field_id WHERE fa.user_id = u.id AND f.farm_id = $2) AS fields
       FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = $1 ORDER BY u.display_name`,
    [id, g.farm_id]
  );
  return { group: g, members };
}

/** Прогрес студентів групи: активність і якість записів (KPI ТЗ §24 — частка студентів з ≥1 записом за тиждень). */
async function groupProgress(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const g = await getGroupForTeacher(user, id);
  const rows = await query(
    `SELECT u.id, u.display_name,
            (SELECT count(*) FROM observations o WHERE o.created_by = u.id)::int AS observations,
            (SELECT count(*) FROM observations o WHERE o.created_by = u.id AND o.status = 'confirmed')::int AS observations_confirmed,
            (SELECT count(*) FROM observations o WHERE o.created_by = u.id AND o.status = 'rejected')::int AS observations_rejected,
            (SELECT count(*) FROM operations o WHERE o.created_by = u.id AND o.kind = 'plan')::int AS plans,
            (SELECT count(*) FROM operations o WHERE o.created_by = u.id AND o.kind = 'fact')::int AS facts,
            (SELECT count(*) FROM calculations c WHERE c.user_id = u.id)::int AS calculations,
            (SELECT max(t) FROM (SELECT max(created_at) AS t FROM observations WHERE created_by = u.id
                                 UNION ALL SELECT max(created_at) FROM operations WHERE created_by = u.id
                                 UNION ALL SELECT max(created_at) FROM calculations WHERE user_id = u.id) z) AS last_activity,
            EXISTS (SELECT 1 FROM observations o WHERE o.created_by = u.id AND o.created_at > now() - interval '7 days')
              OR EXISTS (SELECT 1 FROM operations o WHERE o.created_by = u.id AND o.kind = 'fact' AND o.created_at > now() - interval '7 days') AS active_week
       FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = $1 ORDER BY u.display_name`,
    [id]
  );
  const active = rows.filter((r) => r.active_week).length;
  return { group: { id: g.id, name: g.name }, items: rows, kpi: { students: rows.length, active_week: active, active_share_pct: rows.length ? Math.round((active / rows.length) * 100) : 0 } };
}

async function removeMember(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const uid = idParam(ctx, 'userId');
  const g = await getGroupForTeacher(user, id);
  if (g.teacher_id !== user.id && user.role !== 'admin') throw forbidden();
  await query('DELETE FROM group_members WHERE group_id = $1 AND user_id = $2', [id, uid]);
  await audit(getPool(), ctx, { action: 'group.remove_member', objectType: 'group', objectId: id, after: { user_id: uid } });
  return { ok: true };
}

async function regenerateCode(ctx: Ctx) {
  const user = me(ctx);
  const id = idParam(ctx);
  const g = await getGroupForTeacher(user, id);
  if (g.teacher_id !== user.id && user.role !== 'admin') throw forbidden();
  const code = newJoinCode();
  await query('UPDATE groups SET join_code = $2 WHERE id = $1', [id, code]);
  await audit(getPool(), ctx, { action: 'group.regenerate_code', objectType: 'group', objectId: id });
  return { join_code: code };
}

export function registerGroupRoutes(r: Router): void {
  r.get('/api/v1/groups', listGroups, { auth: true });
  r.post('/api/v1/groups', createGroup, { auth: true });
  r.get('/api/v1/groups/:id', groupDetail, { auth: true });
  r.get('/api/v1/groups/:id/progress', groupProgress, { auth: true });
  r.delete('/api/v1/groups/:id/members/:userId', removeMember, { auth: true });
  r.post('/api/v1/groups/:id/join-code', regenerateCode, { auth: true });
}
