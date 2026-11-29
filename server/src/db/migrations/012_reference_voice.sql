-- V2: редактор довідників із версіями (ТЗ §6, §27.2 content governance) і голосові нотатки до
-- спостережень (польова фіксація без набору тексту).

-- Пропозиції змін довідника: автор (викладач/агроном) → перевірка іншою людиною → публікація адміністратором
CREATE TABLE reference_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity text NOT NULL CHECK (entity IN ('crop', 'source')),
  entity_id text NOT NULL CHECK (entity_id ~ '^[a-z0-9_.-]{2,60}$'),
  base_version int,                                   -- від якої версії запропоновано (NULL — новий запис)
  data jsonb NOT NULL,                                -- повний запропонований запис
  note text NOT NULL CHECK (length(note) BETWEEN 3 AND 1000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed', 'published', 'rejected')),
  author_id uuid NOT NULL REFERENCES users(id),
  reviewer_id uuid REFERENCES users(id),
  reviewed_at timestamptz,
  publisher_id uuid REFERENCES users(id),
  published_at timestamptz,
  published_version int,
  reject_note text CHECK (length(reject_note) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'reviewed' OR reviewer_id IS NOT NULL),
  CHECK (status <> 'published' OR (publisher_id IS NOT NULL AND published_version IS NOT NULL))
);
CREATE INDEX reference_revisions_entity ON reference_revisions (entity, entity_id, created_at DESC);
CREATE INDEX reference_revisions_status ON reference_revisions (status);

-- Опубліковані версії (знімки): оновлення не переписує минулого — старі цикли посилаються на свою версію
CREATE TABLE reference_history (
  id bigserial PRIMARY KEY,
  entity text NOT NULL CHECK (entity IN ('crop', 'source')),
  entity_id text NOT NULL,
  version int NOT NULL CHECK (version > 0),
  data jsonb NOT NULL,
  status text NOT NULL,
  revision_id uuid REFERENCES reference_revisions(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity, entity_id, version)
);

CREATE FUNCTION reference_history_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Опубліковану версію довідника не можна змінити чи видалити';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reference_history_no_change BEFORE UPDATE OR DELETE ON reference_history
  FOR EACH ROW EXECUTE FUNCTION reference_history_immutable();

-- Голосові нотатки
CREATE TABLE voice_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  field_id uuid REFERENCES fields(id) ON DELETE SET NULL,
  mime text NOT NULL CHECK (mime IN ('audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav')),
  bytes integer NOT NULL CHECK (bytes > 0 AND bytes <= 3145728),
  duration_s numeric(6,1) CHECK (duration_s > 0 AND duration_s <= 180),
  sha256 text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  transcript text CHECK (length(transcript) <= 4000),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX voice_notes_owner ON voice_notes (owner_id, created_at DESC);

ALTER TABLE observations ADD COLUMN voice_note_ids uuid[] NOT NULL DEFAULT '{}';
