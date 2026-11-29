-- RODIVA · 009 · V2: довідник-визначник шкідників, хвороб і бур’янів; ШІ-сканер у режимі «підказка»
-- (моделі з версіями, розпізнавання з top-3, підтвердження агрономом); коментарі до спостережень.
-- ТЗ §5.17, §30, §32.1, Додаток (ai_models, ai_detections), §27.3 «ШІ пропонує — людина вирішує».

CREATE TABLE guide_entries (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,63}$'),
  kind text NOT NULL CHECK (kind IN ('pest', 'disease', 'weed')),
  name text NOT NULL,
  latin text NOT NULL,
  aliases text[] NOT NULL DEFAULT '{}',
  crops text[] NOT NULL DEFAULT '{}',
  traits text[] NOT NULL DEFAULT '{}',
  summary text NOT NULL,
  features text NOT NULL,
  confusions text,
  harm text,
  timing text,
  threshold text,
  threshold_source_id text REFERENCES sources(id),
  ipm text NOT NULL,
  regulated boolean NOT NULL DEFAULT false,
  illustration jsonb,
  photo_ids uuid[] NOT NULL DEFAULT '{}',
  -- demo — навчальний зміст, ще не перевірений агрономом коледжу; reviewed — перевірено; retired — не показується
  status text NOT NULL DEFAULT 'demo' CHECK (status IN ('demo', 'reviewed', 'retired')),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  source_id text REFERENCES sources(id),
  updated_by uuid REFERENCES users(id),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX guide_entries_kind_idx ON guide_entries (kind) WHERE status <> 'retired';

-- Об’єкт спостереження з визначника: користувач обирає як підказку, агроном підтверджує або виправляє.
ALTER TABLE observations ADD COLUMN guide_id text REFERENCES guide_entries(id);
-- Агроном попросив уточнення (фото зблизька, інший ярус) — до відповіді автора запис позначено в черзі.
ALTER TABLE observations ADD COLUMN info_requested_at timestamptz;

CREATE TABLE ai_models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('demo', 'kindwise', 'http')),
  task text NOT NULL CHECK (task IN ('pest', 'disease', 'weed', 'any')),
  name text NOT NULL,
  version text NOT NULL,
  classes_ref text,
  metrics_json jsonb NOT NULL DEFAULT '{}',
  released_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'testing', 'retired')),
  UNIQUE (provider, task, name, version)
);

CREATE TABLE ai_detections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  field_id uuid REFERENCES fields(id),
  observation_id uuid REFERENCES observations(id),
  model_id uuid NOT NULL REFERENCES ai_models(id),
  task text NOT NULL CHECK (task IN ('pest', 'disease', 'weed', 'unknown')),
  photo_id uuid NOT NULL REFERENCES photos(id),
  quality jsonb NOT NULL DEFAULT '{}',
  top_k_json jsonb NOT NULL DEFAULT '[]',
  confidence numeric(5,4),
  recognized boolean NOT NULL DEFAULT false,
  threshold numeric(4,3) NOT NULL,
  user_choice text,
  status text NOT NULL DEFAULT 'hint' CHECK (status IN ('hint', 'failed', 'needs_review', 'confirmed', 'corrected', 'rejected')),
  verified_class text REFERENCES guide_entries(id),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  training_consent boolean NOT NULL DEFAULT false,
  error text,
  duration_ms int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_detections_user_idx ON ai_detections (user_id, created_at DESC);
CREATE INDEX ai_detections_obs_idx ON ai_detections (observation_id) WHERE observation_id IS NOT NULL;
CREATE INDEX ai_detections_model_idx ON ai_detections (model_id, status);

CREATE TABLE observation_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  observation_id uuid NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL DEFAULT 'comment' CHECK (kind IN ('comment', 'request_info')),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX observation_comments_obs_idx ON observation_comments (observation_id, created_at);
