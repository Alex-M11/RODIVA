-- RODIVA · 001 · базова схема етапу MVP (ТЗ §6, §17).
-- Принципи: явні одиниці (value + unit), план і факт окремо, факти append-only,
-- джерела й версії для агрономічних правил, журнал аудиту лише для додавання.

-- ── Identity ────────────────────────────────────────────────────────────────
CREATE TABLE roles (
  code text PRIMARY KEY,
  name text NOT NULL
);
INSERT INTO roles (code, name) VALUES
  ('student', 'Студент'),
  ('teacher', 'Викладач'),
  ('agronomist', 'Агроном / куратор практики'),
  ('manager', 'Керівник навчального господарства'),
  ('admin', 'Адміністратор');

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 2 AND 80),
  role text NOT NULL REFERENCES roles(code),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
  password_hash text NOT NULL,
  -- мінімізація (ТЗ §14.2): рік навчання замість дати народження
  study_year smallint CHECK (study_year BETWEEN 1 AND 6),
  consent_version text,
  consent_at timestamptz,
  photo_training_consent boolean NOT NULL DEFAULT false,
  locale text NOT NULL DEFAULT 'uk',
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email));

CREATE TABLE sessions (
  id text PRIMARY KEY, -- SHA-256 від токена; сам токен зберігається лише в HttpOnly-cookie
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  ip text,
  user_agent text
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE password_resets (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_by uuid REFERENCES users(id)
);

-- ── Організація ────────────────────────────────────────────────────────────
CREATE TABLE farms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('virtual', 'educational', 'real')),
  region text,
  timezone text NOT NULL DEFAULT 'Europe/Kyiv',
  responsible_user_id uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE farm_members (
  farm_id uuid NOT NULL REFERENCES farms(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (farm_id, user_id)
);

CREATE TABLE groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  name text NOT NULL,
  join_code text NOT NULL UNIQUE CHECK (join_code ~ '^[A-Z0-9]{6,12}$'),
  teacher_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);

CREATE TABLE group_members (
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);

-- ── Джерела й довідники (ТЗ §3.3, §27) ─────────────────────────────────────
CREATE TABLE sources (
  id text PRIMARY KEY,
  title text NOT NULL,
  publisher text,
  url text,
  document_date date,
  checked_at date,
  owner text,
  region text,
  applicability text,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crops (
  id text PRIMARY KEY CHECK (id ~ '^[a-z_]{2,40}$'),
  name text NOT NULL,
  name_genitive text,                              -- «озимої пшениці» для текстів календаря
  latin text,
  is_winter boolean NOT NULL DEFAULT false,
  base_temp_c numeric(4,1),
  emergence_days_min int,
  emergence_days_max int,
  emergence_check_days int,
  scouting_interval_days int,
  veg_days_min int,
  veg_days_max int,
  gdd_required numeric(7,1),
  spring_resume text CHECK (spring_resume ~ '^\d{2}-\d{2}$'),
  source_id text REFERENCES sources(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed', 'published', 'retired')),
  version int NOT NULL DEFAULT 1,
  review_note text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (veg_days_min IS NULL OR veg_days_max >= veg_days_min),
  CHECK (emergence_days_min IS NULL OR emergence_days_max >= emergence_days_min)
);

CREATE TABLE varieties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  crop_id text NOT NULL REFERENCES crops(id),
  name text NOT NULL,
  originator text,
  maturity_group text,
  veg_days_min int,
  veg_days_max int,
  gdd_required numeric(7,1),
  registry_ref text,
  source_id text REFERENCES sources(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed', 'published', 'retired')),
  version int NOT NULL DEFAULT 1,
  UNIQUE (crop_id, name)
);

-- ── Поля й сезони ──────────────────────────────────────────────────────────
CREATE TABLE seasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  year int NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  title text NOT NULL,
  start_at date NOT NULL,
  end_at date NOT NULL CHECK (end_at > start_at),
  UNIQUE (farm_id, year)
);

CREATE TABLE fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  boundary jsonb,                                  -- GeoJSON Polygon, WGS 84
  area_ha numeric(12,4) NOT NULL CHECK (area_ha > 0),
  area_source text NOT NULL CHECK (area_source IN ('geometry', 'manual')),
  area_manual_reason text,
  geometry_area_ha numeric(12,4),
  geometry_source text CHECK (geometry_source IN ('drawn', 'gps', 'import', 'demo')),
  geometry_accuracy_m numeric(8,1),
  geometry_updated_at timestamptz,
  crs text NOT NULL DEFAULT 'EPSG:4326',
  centroid_lat double precision,
  centroid_lon double precision,
  soil_type text,
  soil_status text NOT NULL DEFAULT 'unknown' CHECK (soil_status IN ('known', 'unknown', 'simulated')),
  soil_unknown_marked_at timestamptz,             -- явна позначка «дані про ґрунт відсутні» (ТЗ §7.2)
  privacy_level text NOT NULL DEFAULT 'private' CHECK (privacy_level IN ('private', 'coarse')),
  mine_hazard text NOT NULL DEFAULT 'none' CHECK (mine_hazard IN ('none', 'flagged', 'cleared')),
  mine_note text,
  mine_flagged_at timestamptz,
  mine_flagged_by uuid REFERENCES users(id),
  mine_cleared_at timestamptz,
  mine_cleared_by uuid REFERENCES users(id),
  mine_cleared_basis text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  version int NOT NULL DEFAULT 1,
  CHECK (area_source <> 'manual' OR length(coalesce(area_manual_reason, '')) >= 5),
  CHECK (area_source <> 'geometry' OR boundary IS NOT NULL),
  CHECK (mine_hazard <> 'cleared' OR length(coalesce(mine_cleared_basis, '')) >= 5)
);
CREATE INDEX fields_farm_idx ON fields (farm_id);

CREATE TABLE field_assignments (
  field_id uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_by uuid REFERENCES users(id),
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (field_id, user_id)
);

CREATE TABLE field_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('waterlogging', 'compaction', 'erosion', 'stones', 'ruts', 'nonstandard', 'other')),
  geometry jsonb NOT NULL,
  note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  client_event_id uuid UNIQUE
);

CREATE TABLE soil_tests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  sampled_at date NOT NULL,
  lab text,
  source text,
  is_simulated boolean NOT NULL DEFAULT false,
  metrics jsonb NOT NULL DEFAULT '[]',              -- [{name, value, unit, method}]
  note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crop_cycles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id),
  season_id uuid NOT NULL REFERENCES seasons(id),
  crop_id text NOT NULL REFERENCES crops(id),
  variety_id uuid REFERENCES varieties(id),
  predecessor_crop_id text REFERENCES crops(id),
  predecessor_status text CHECK (predecessor_status IN ('known', 'unknown')),   -- NULL — ще не заповнено
  predecessor_note text,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'sown', 'harvested', 'failed', 'archived')),
  technology_note text,
  sowing_date date,
  harvest_from date,
  harvest_to date,
  harvest_method text CHECK (harvest_method IN ('days', 'gdd')),
  harvest_note text,
  crop_ref_version int,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  UNIQUE (field_id, season_id),
  CHECK (predecessor_status <> 'known' OR predecessor_crop_id IS NOT NULL OR length(coalesce(predecessor_note, '')) > 0)
);

-- ── Партії матеріалів і техніка ─────────────────────────────────────────────
CREATE TABLE input_lots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  category text NOT NULL CHECK (category IN ('seed', 'fertilizer', 'pesticide', 'fuel', 'other')),
  name text NOT NULL,
  crop_id text REFERENCES crops(id),
  variety_id uuid REFERENCES varieties(id),
  lot_code text NOT NULL,
  quantity_value numeric(14,3) NOT NULL CHECK (quantity_value >= 0),
  quantity_unit text NOT NULL CHECK (quantity_unit IN ('kg', 't', 'l', 'pcs')),
  declared_germination_pct numeric(5,2) CHECK (declared_germination_pct BETWEEN 0 AND 100),
  purity_pct numeric(5,2) CHECK (purity_pct BETWEEN 0 AND 100),
  tsw_g numeric(8,2) CHECK (tsw_g > 0),
  checked_at date,
  certificate_number text,
  certificate_source text NOT NULL DEFAULT 'none' CHECK (certificate_source IN ('registry', 'paper', 'none')),
  certificate_ref text,
  certificate_checked_at date,
  storage_location text,
  received_at date,
  document_ref text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (farm_id, lot_code),
  CHECK (certificate_source = 'none' OR certificate_checked_at IS NOT NULL)
);

CREATE TABLE machinery (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  type text NOT NULL CHECK (type IN ('tractor', 'seeder', 'sprayer', 'combine', 'spreader', 'cultivator', 'truck', 'other')),
  model text NOT NULL,
  year int CHECK (year BETWEEN 1950 AND 2100),
  asset_code text NOT NULL,
  hours numeric(10,1) NOT NULL DEFAULT 0 CHECK (hours >= 0),
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'maintenance_due', 'broken', 'retired')),
  working_width_m numeric(6,2) CHECK (working_width_m > 0),
  sections int CHECK (sections > 0),
  last_service_at date,
  next_service_hours numeric(10,1),
  next_service_date date,
  notes text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  UNIQUE (farm_id, asset_code)
);

-- ── Фото (ТЗ §15.3) ─────────────────────────────────────────────────────────
CREATE TABLE photos (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  field_id uuid REFERENCES fields(id),
  mime text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  bytes int NOT NULL CHECK (bytes > 0),
  width int,
  height int,
  sha256 text NOT NULL,
  storage_key text NOT NULL UNIQUE,              -- непрогнозоване ім'я поза webroot
  metadata_removed boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- ── Операції: план і факт окремо (ТЗ §7) ────────────────────────────────────
CREATE TABLE operations (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('plan', 'fact')),
  type text NOT NULL CHECK (type IN ('sowing', 'emergence_check', 'protection', 'fertilizing', 'tillage', 'irrigation', 'harvest', 'other')),
  crop_cycle_id uuid NOT NULL REFERENCES crop_cycles(id),
  field_id uuid NOT NULL REFERENCES fields(id),
  plan_id uuid REFERENCES operations(id),
  status text NOT NULL,
  planned_date date,
  performed_from timestamptz,
  performed_to timestamptz,
  operator_name text,
  machinery_id uuid REFERENCES machinery(id),
  machinery_snapshot jsonb,
  seed_lot_id uuid REFERENCES input_lots(id),
  params jsonb NOT NULL DEFAULT '{}',
  area_ha numeric(12,4) CHECK (area_ha > 0),
  weather jsonb,
  problems jsonb NOT NULL DEFAULT '[]',
  notes text,
  photo_ids uuid[] NOT NULL DEFAULT '{}',
  official_doc_ref text,
  readiness jsonb,
  confirmations jsonb NOT NULL DEFAULT '{}',
  supersedes_id uuid REFERENCES operations(id),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  verify_note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  client_event_id uuid UNIQUE,
  device_created_at timestamptz,
  version int NOT NULL DEFAULT 1,
  CHECK (kind <> 'plan' OR planned_date IS NOT NULL),
  CHECK (kind <> 'fact' OR performed_from IS NOT NULL),
  CHECK (kind <> 'plan' OR status IN ('draft', 'ready', 'done', 'cancelled')),
  CHECK (kind <> 'fact' OR status IN ('recorded', 'confirmed', 'rejected')),
  CHECK (performed_to IS NULL OR performed_to >= performed_from)
);
CREATE INDEX operations_cycle_idx ON operations (crop_cycle_id, kind);
CREATE INDEX operations_field_idx ON operations (field_id, created_at DESC);

-- Факт — append-only: змінювати можна лише статус перевірки; виправлення — новим записом (supersedes_id).
CREATE FUNCTION operations_fact_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.kind = 'fact' THEN
    IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.type IS DISTINCT FROM OLD.type
       OR NEW.params IS DISTINCT FROM OLD.params OR NEW.performed_from IS DISTINCT FROM OLD.performed_from
       OR NEW.performed_to IS DISTINCT FROM OLD.performed_to OR NEW.weather IS DISTINCT FROM OLD.weather
       OR NEW.area_ha IS DISTINCT FROM OLD.area_ha OR NEW.field_id IS DISTINCT FROM OLD.field_id
       OR NEW.crop_cycle_id IS DISTINCT FROM OLD.crop_cycle_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.seed_lot_id IS DISTINCT FROM OLD.seed_lot_id OR NEW.machinery_id IS DISTINCT FROM OLD.machinery_id THEN
      RAISE EXCEPTION 'Факт операції не можна змінювати — додайте виправлення новим записом' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER operations_fact_guard BEFORE UPDATE ON operations FOR EACH ROW EXECUTE FUNCTION operations_fact_guard();
CREATE FUNCTION operations_no_delete_fact() RETURNS trigger AS $$
BEGIN
  IF OLD.kind = 'fact' THEN
    RAISE EXCEPTION 'Факт операції не можна видалити' USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER operations_no_delete_fact BEFORE DELETE ON operations FOR EACH ROW EXECUTE FUNCTION operations_no_delete_fact();

CREATE TABLE input_usages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES operations(id),
  input_lot_id uuid NOT NULL REFERENCES input_lots(id),
  quantity_value numeric(14,3) NOT NULL CHECK (quantity_value > 0),
  quantity_unit text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE harvests (
  id uuid PRIMARY KEY,
  crop_cycle_id uuid NOT NULL REFERENCES crop_cycles(id),
  field_id uuid NOT NULL REFERENCES fields(id),
  harvested_on date NOT NULL,
  quantity_value numeric(14,3) NOT NULL CHECK (quantity_value > 0),
  quantity_unit text NOT NULL CHECK (quantity_unit IN ('t', 'kg')),
  moisture_pct numeric(5,2) CHECK (moisture_pct BETWEEN 0 AND 100),
  quality jsonb NOT NULL DEFAULT '{}',
  storage text,
  measurement_source text NOT NULL CHECK (measurement_source IN ('weighbridge', 'combine_monitor', 'estimate', 'other')),
  area_ha numeric(12,4) NOT NULL CHECK (area_ha > 0),
  yield_t_ha numeric(10,3) NOT NULL,
  notes text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  client_event_id uuid UNIQUE
);

-- ── Погодний контекст події (ТЗ §6 WeatherSnapshot, §9.3) ───────────────────
CREATE TABLE weather_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id),
  operation_id uuid REFERENCES operations(id),
  observed_at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('actual', 'forecast', 'manual')),
  metrics jsonb NOT NULL,                          -- {temp_c, precip_mm, wind_ms, humidity_pct, …} з одиницями в назві
  summary text NOT NULL,
  source text NOT NULL,                            -- manual | open-meteo | …
  source_url text,
  fetched_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX weather_snapshots_field_idx ON weather_snapshots (field_id, observed_at DESC);

-- ── Спостереження (ТЗ §5.6, §8) ─────────────────────────────────────────────
CREATE TABLE observations (
  id uuid PRIMARY KEY,
  field_id uuid NOT NULL REFERENCES fields(id),
  crop_cycle_id uuid REFERENCES crop_cycles(id),
  category text NOT NULL,
  symptom text,
  description text NOT NULL,
  bbch smallint CHECK (bbch BETWEEN 0 AND 99),
  severity smallint CHECK (severity BETWEEN 1 AND 5),
  distribution text CHECK (distribution IN ('single', 'patches', 'edges', 'widespread')),
  context jsonb NOT NULL DEFAULT '{}',
  possible_causes jsonb NOT NULL DEFAULT '[]',
  location jsonb,                                  -- GeoJSON Point, лише за дозволом користувача
  location_accuracy_m numeric(8,1),
  photo_ids uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'needs_review' CHECK (status IN ('draft', 'needs_review', 'confirmed', 'rejected')),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  review_note text,
  observed_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  client_event_id uuid UNIQUE,
  version int NOT NULL DEFAULT 1
);
CREATE INDEX observations_field_idx ON observations (field_id, observed_at DESC);
CREATE INDEX observations_review_idx ON observations (status) WHERE status = 'needs_review';

-- ── Агрокалендар і сповіщення (ТЗ §31) ─────────────────────────────────────
CREATE TABLE calendar_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  crop_cycle_id uuid NOT NULL REFERENCES crop_cycles(id) ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES fields(id),
  type text NOT NULL,
  title text NOT NULL,
  planned_from date NOT NULL,
  planned_to date NOT NULL CHECK (planned_to >= planned_from),
  method text NOT NULL CHECK (method IN ('fact', 'days', 'gdd', 'interval')),
  is_forecast boolean NOT NULL DEFAULT false,
  source_id text REFERENCES sources(id),
  note text,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'done', 'cancelled')),
  done_at timestamptz,
  done_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calendar_events_cycle_idx ON calendar_events (crop_cycle_id, planned_from);

CREATE TABLE notification_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings jsonb NOT NULL,
  permission_prompted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1
);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category text NOT NULL,
  type text NOT NULL,
  title text NOT NULL,
  body text,
  field_id uuid REFERENCES fields(id),
  crop_id text,
  event_id uuid REFERENCES calendar_events(id) ON DELETE SET NULL,
  link text,
  fire_at timestamptz NOT NULL,
  is_critical boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'sent', 'read', 'done', 'suppressed', 'digested', 'cancelled')),
  suppressed_reason text,
  delivered_at timestamptz,
  read_at timestamptz,
  dedupe_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, dedupe_key)
);
CREATE INDEX notifications_due_idx ON notifications (fire_at) WHERE status = 'scheduled';
CREATE INDEX notifications_user_idx ON notifications (user_id, fire_at DESC);

CREATE TABLE device_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('web', 'android', 'ios')),
  token text NOT NULL,
  keys jsonb,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (user_id, token)
);

-- ── Калькулятори (ТЗ §5.7) ──────────────────────────────────────────────────
CREATE TABLE calculations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  field_id uuid REFERENCES fields(id),
  calculator text NOT NULL,
  method_version text NOT NULL,
  inputs jsonb NOT NULL,
  outputs jsonb NOT NULL,
  source_id text,
  title text,
  created_at timestamptz NOT NULL DEFAULT now(),
  client_event_id uuid UNIQUE
);

-- ── Аудит (ТЗ §21.3) — лише додавання ──────────────────────────────────────
CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid,
  actor_role text,
  action text NOT NULL,
  object_type text,
  object_id text,
  before_json jsonb,
  after_json jsonb,
  ip text,
  user_agent text,
  session_ref text
);
CREATE INDEX audit_logs_at_idx ON audit_logs (at DESC);
CREATE INDEX audit_logs_object_idx ON audit_logs (object_type, object_id);
CREATE FUNCTION audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Журнал аудиту лише для додавання' USING ERRCODE = 'P0001';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

-- ── Синхронізація (ТЗ §19) ──────────────────────────────────────────────────
CREATE TABLE sync_receipts (
  client_event_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity text NOT NULL,
  entity_id uuid,
  status text NOT NULL CHECK (status IN ('applied', 'conflict', 'rejected')),
  response jsonb,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- ── Права користувача (ТЗ §14.3) ────────────────────────────────────────────
CREATE TABLE privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('export', 'correction', 'deletion')),
  note text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id),
  resolution_note text
);
