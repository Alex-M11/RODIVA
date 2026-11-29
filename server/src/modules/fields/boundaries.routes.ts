// Експорт меж полів у GeoJSON / KML (ТЗ §11.2): лише поля, до яких користувач має доступ; приховані
// (загрублені) межі одногрупників не експортуються. Імпорт — у клієнті (розбір файлу) через POST /fields.
import { getPool, query } from '../../db/pool.js';
import { Router, badRequest, isUuid, me, rawReply, type Ctx } from '../../http/core.js';
import { fieldAccessSql } from '../access.js';
import { audit } from '../audit/audit.js';
import { toGeoJson, toKml, type ExportField } from '../../../../shared/src/geoimport.js';

async function exportBoundaries(ctx: Ctx) {
  const user = me(ctx);
  const format = ctx.query.get('format') ?? 'geojson';
  if (format !== 'geojson' && format !== 'kml') throw badRequest('Формат: geojson або kml');
  const ids = (ctx.query.get('ids') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (ids.some((x) => !isUuid(x)) || ids.length > 500) throw badRequest('Неправильний перелік полів');
  const rows = await query(
    `SELECT f.id, f.name, f.area_ha, f.boundary, fm.name AS farm,
            (SELECT cr.name FROM crop_cycles cc JOIN crops cr ON cr.id = cc.crop_id WHERE cc.field_id = f.id AND cc.status IN ('planned', 'sown') ORDER BY cc.created_at DESC LIMIT 1) AS crop
       FROM fields f JOIN farms fm ON fm.id = f.farm_id
      WHERE f.boundary IS NOT NULL AND f.archived_at IS NULL AND ${fieldAccessSql('f', '$1', '$2')}
        ${ids.length ? 'AND f.id = ANY($3::uuid[])' : ''}
      ORDER BY f.name`,
    ids.length ? [user.id, user.role, ids] : [user.id, user.role]
  );
  const fields: ExportField[] = rows.map((r) => ({ id: r.id, name: r.name, area_ha: r.area_ha, boundary: r.boundary, crop: r.crop, farm: r.farm }));
  await audit(getPool(), ctx, { action: 'field.export', objectType: 'field', objectId: ids.length === 1 ? ids[0] : null, after: { format, count: fields.length } });
  const stamp = new Date().toISOString().slice(0, 10);
  return format === 'kml'
    ? rawReply(200, toKml(fields), { 'Content-Type': 'application/vnd.google-earth.kml+xml; charset=utf-8', 'Content-Disposition': `attachment; filename="rodiva-fields-${stamp}.kml"` })
    : rawReply(200, toGeoJson(fields), { 'Content-Type': 'application/geo+json; charset=utf-8', 'Content-Disposition': `attachment; filename="rodiva-fields-${stamp}.geojson"` });
}

export function registerBoundaryRoutes(r: Router): void {
  r.get('/api/v1/boundaries/export', exportBoundaries, { auth: true });
}
