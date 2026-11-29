-- RODIVA · 008 · V2: навчальний центр (курси з кроками, прогрес, перевірка), практичні роботи з
-- доказами з реальних записів і оцінюванням за критеріями, завдання на огляд поля за маршрутом.
-- ТЗ §5.13, §12.1, §3 (сценарій 2), §32.1 «Завдання на огляд поля».
CREATE TABLE courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  summary text,
  author_id uuid NOT NULL REFERENCES users(id),
  farm_id uuid REFERENCES farms(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  version int NOT NULL DEFAULT 1,
  source_note text,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE course_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  position int NOT NULL,
  title text NOT NULL,
  steps jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX course_lessons_course_idx ON course_lessons (course_id, position);

CREATE TABLE course_groups (
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  assigned_by uuid REFERENCES users(id),
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (course_id, group_id)
);

CREATE TABLE lesson_progress (
  lesson_id uuid NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_version int NOT NULL,
  completed_steps jsonb NOT NULL DEFAULT '[]',
  answers jsonb NOT NULL DEFAULT '{}',
  results jsonb NOT NULL DEFAULT '{}',
  quiz_score int,
  quiz_max int,
  reflection text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (lesson_id, user_id)
);

CREATE TABLE assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('sowing_campaign', 'observations', 'calculation', 'inspection', 'free')),
  title text NOT NULL,
  description text,
  params jsonb NOT NULL DEFAULT '{}',
  criteria jsonb NOT NULL DEFAULT '[]',
  max_score int NOT NULL DEFAULT 100 CHECK (max_score BETWEEN 1 AND 1000),
  starts_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz,
  required boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'closed')),
  inspection_task_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1
);
CREATE INDEX assignments_group_idx ON assignments (group_id, status);

-- закріплене за студентом поле (напр., для «Посівної кампанії»)
CREATE TABLE assignment_fields (
  assignment_id uuid NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES fields(id),
  PRIMARY KEY (assignment_id, user_id)
);

CREATE TABLE submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id uuid NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'submitted', 'returned', 'graded')),
  answer text,
  evidence jsonb NOT NULL DEFAULT '{}',
  submitted_at timestamptz,
  score numeric(7,2),
  criteria_scores jsonb NOT NULL DEFAULT '{}',
  feedback text,
  graded_by uuid REFERENCES users(id),
  graded_at timestamptz,
  history jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  UNIQUE (assignment_id, user_id)
);

CREATE TABLE inspection_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid REFERENCES groups(id) ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES fields(id),
  title text NOT NULL,
  instructions text,
  points jsonb NOT NULL CHECK (jsonb_typeof(points) = 'array' AND jsonb_array_length(points) BETWEEN 1 AND 50),
  due_date date,
  required boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE assignments ADD CONSTRAINT assignments_inspection_fk FOREIGN KEY (inspection_task_id) REFERENCES inspection_tasks(id);

CREATE TABLE inspection_assignees (
  task_id uuid NOT NULL REFERENCES inspection_tasks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, user_id)
);

CREATE TABLE inspection_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES inspection_tasks(id) ON DELETE CASCADE,
  point_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL CHECK (status IN ('visited', 'skipped')),
  observation_id uuid REFERENCES observations(id),
  skip_reason text,
  lat double precision,
  lon double precision,
  accuracy_m double precision,
  distance_m double precision,
  note text,
  visited_at timestamptz NOT NULL,
  client_event_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, point_id, user_id),
  CHECK (status <> 'skipped' OR skip_reason IS NOT NULL)
);
