-- RODIVA · 015 · Без позначок мінної небезпеки.
-- RODIVA — навчальний агропроєкт: позначки «мінна небезпека» на полях і блокування робіт за ними прибрано
-- (рішення замовника, жовтень 2026). Проблемні зони всередині поля (перезволоження, ерозія тощо) лишаються.
-- Разом зі стовпцями PostgreSQL прибирає й обмеження, що на них посилаються (CHECK, FK).
ALTER TABLE fields
  DROP COLUMN IF EXISTS mine_hazard,
  DROP COLUMN IF EXISTS mine_note,
  DROP COLUMN IF EXISTS mine_flagged_at,
  DROP COLUMN IF EXISTS mine_flagged_by,
  DROP COLUMN IF EXISTS mine_cleared_at,
  DROP COLUMN IF EXISTS mine_cleared_by,
  DROP COLUMN IF EXISTS mine_cleared_basis;

-- джерело «мапа мінної небезпеки» з довідника прибираємо, якщо на нього ніщо не посилається
DELETE FROM sources WHERE id = 'dsns-mine-map'
  AND NOT EXISTS (SELECT 1 FROM crops WHERE source_id = 'dsns-mine-map')
  AND NOT EXISTS (SELECT 1 FROM varieties WHERE source_id = 'dsns-mine-map')
  AND NOT EXISTS (SELECT 1 FROM calendar_events WHERE source_id = 'dsns-mine-map')
  AND NOT EXISTS (SELECT 1 FROM guide_entries WHERE source_id = 'dsns-mine-map' OR threshold_source_id = 'dsns-mine-map');
