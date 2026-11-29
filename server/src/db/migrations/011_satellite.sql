-- V2: супутниковий моніторинг (ТЗ §5.12, §11.3, §17 satellite_scenes): метадані сцен, NDVI поля,
-- зони, аномалії «потрібен огляд». Растри не зберігаються — лише метадані й статистика (ризик «обсяг даних»).

CREATE TABLE satellite_scenes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('earth-search', 'stac', 'demo')),
  collection text NOT NULL,
  scene_id text NOT NULL CHECK (length(scene_id) BETWEEN 1 AND 200),
  captured_at timestamptz NOT NULL,
  cloud_pct numeric(5,2) CHECK (cloud_pct BETWEEN 0 AND 100),         -- хмарність усієї сцени (каталог)
  field_cloud_pct numeric(5,2) CHECK (field_cloud_pct BETWEEN 0 AND 100), -- хмари й тіні над полем (SCL)
  valid_pct numeric(5,2) CHECK (valid_pct BETWEEN 0 AND 100),          -- чисті пікселі поля
  quality text NOT NULL CHECK (quality IN ('good', 'partial', 'poor', 'failed', 'pending')),
  ndvi_mean numeric(5,3),
  ndvi_median numeric(5,3),
  ndvi_p10 numeric(5,3),
  ndvi_p90 numeric(5,3),
  ndvi_min numeric(5,3),
  ndvi_max numeric(5,3),
  ndvi_std numeric(5,3),
  pixels_total integer,
  pixels_valid integer,
  zones jsonb,                -- [{id, label, mean, count}] — 3 × 3 частини поля
  meta jsonb NOT NULL DEFAULT '{}'::jsonb, -- супутник, базова лінія обробки, EPSG, посилання на сцену, метод
  error text,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (field_id, scene_id)
);
CREATE INDEX satellite_scenes_field_time ON satellite_scenes (field_id, captured_at DESC);

CREATE TABLE satellite_anomalies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  scene_id uuid NOT NULL REFERENCES satellite_scenes(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('drop', 'zone')),
  zone text CHECK (zone IN ('nw', 'n', 'ne', 'w', 'c', 'e', 'sw', 's', 'se')),
  value numeric(5,3) NOT NULL,
  reference numeric(5,3) NOT NULL,
  delta numeric(5,3) NOT NULL,
  text text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'dismissed')),
  review_note text CHECK (length(review_note) <= 1000),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  observation_id uuid REFERENCES observations(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX satellite_anomalies_unique ON satellite_anomalies (scene_id, kind, COALESCE(zone, ''));
CREATE INDEX satellite_anomalies_field ON satellite_anomalies (field_id, status);

-- Журнал оновлень: хто й коли запитував знімки поля (обмеження частоти, діагностика)
CREATE TABLE satellite_refreshes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  source text NOT NULL CHECK (source IN ('user', 'job')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  result jsonb,
  error text
);
CREATE INDEX satellite_refreshes_field ON satellite_refreshes (field_id, started_at DESC);
