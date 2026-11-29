-- RODIVA · 004 · V2: кеш погоди, погодні попередження, журнал фонових завдань (ТЗ §11.1, §16, §31.2).
CREATE TABLE weather_cache (
  key text PRIMARY KEY,                 -- forecast:49.80:30.10 / archive:49.80:30.10:2026-09-25
  kind text NOT NULL CHECK (kind IN ('forecast', 'archive')),
  lat numeric(7,4) NOT NULL,
  lon numeric(7,4) NOT NULL,
  source text NOT NULL,
  request_url text NOT NULL,
  payload jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE TABLE weather_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('frost')),
  valid_for date NOT NULL,
  value_c numeric(5,1) NOT NULL,
  critical boolean NOT NULL DEFAULT false,
  text text NOT NULL,
  source text NOT NULL,
  forecast_fetched_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (field_id, kind, valid_for)
);

ALTER TABLE crop_cycles ADD COLUMN gdd_checked_at timestamptz;
ALTER TABLE crop_cycles ADD COLUMN gdd_accumulated numeric(7,1);

CREATE TABLE job_runs (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'error', 'skipped')),
  stats jsonb,
  error text
);
CREATE INDEX job_runs_name_idx ON job_runs (name, started_at DESC);
