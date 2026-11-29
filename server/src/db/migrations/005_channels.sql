-- RODIVA · 005 · V2: канали сповіщень — Web Push, email, Telegram; черга доставки з повторами (ТЗ §18.2, §31.3–31.4).
CREATE TABLE deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('push', 'email', 'telegram')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'gave_up', 'skipped')),
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (notification_id, channel)
);
CREATE INDEX deliveries_queue_idx ON deliveries (next_attempt_at) WHERE status = 'queued';

CREATE TABLE telegram_links (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  chat_id bigint UNIQUE,
  username text,
  link_code_hash text,
  link_code_expires_at timestamptz,
  linked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE telegram_state (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  update_offset bigint NOT NULL DEFAULT 0,
  bot_username text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO telegram_state (id) VALUES (1);

ALTER TABLE device_tokens ADD COLUMN failures int NOT NULL DEFAULT 0;
