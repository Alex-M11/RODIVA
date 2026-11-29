-- RODIVA · 010 · Хостинг без постійного диска: вміст фото в базі (PHOTO_STORAGE=database)
-- і службові налаштування, що генеруються під час першого старту (ключі Web Push).
CREATE TABLE photo_blobs (
  storage_key text PRIMARY KEY,
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_settings (
  key text PRIMARY KEY CHECK (key ~ '^[a-z0-9_.]{1,64}$'),
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
