-- RODIVA · 003 · MFA для високих ролей (ТЗ §15.2, Додаток Г).
-- Секрет TOTP зберігається зашифрованим (AES-256-GCM ключем із APP_SECRET), коди відновлення — лише хешами.
ALTER TABLE users ADD COLUMN mfa_secret_enc text;
ALTER TABLE users ADD COLUMN mfa_pending_enc text;
ALTER TABLE users ADD COLUMN mfa_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN mfa_recovery jsonb NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN mfa_last_step bigint;
ALTER TABLE sessions ADD COLUMN mfa_verified_at timestamptz;
