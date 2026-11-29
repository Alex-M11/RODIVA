-- RODIVA · 018 · Запити на доступ і головний адміністратор за замовчуванням.
-- Новий користувач не отримує роль сам: він надсилає адміністратору запит (ім'я, email, власний пароль,
-- за бажанням — хто він і код групи), а адміністратор вирішує, ким він буде: студентом, викладачем,
-- адміністратором тощо. Доки запит не підтверджено, акаунта немає — вхід пояснює, що запит розглядається.
CREATE TABLE IF NOT EXISTS access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 2 AND 80),
  password_hash text NOT NULL,
  study_year smallint CHECK (study_year BETWEEN 1 AND 6),
  join_code text,
  note text CHECK (note IS NULL OR length(note) <= 500),
  consent_version text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decision_note text,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL
);
-- один відкритий запит на email
CREATE UNIQUE INDEX IF NOT EXISTS access_requests_pending_uq ON access_requests (lower(email)) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS access_requests_status_idx ON access_requests (status, created_at);

-- Пароль за замовчуванням (головний адміністратор admin@rodiva.local): RODIVA нагадує змінити його.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_is_default boolean NOT NULL DEFAULT false;
