-- RODIVA · 017 · Криптографічний ланцюжок журналу аудиту.
-- Кожен запис audit_logs «запечатується» по черзі: hash = HMAC-SHA256(ключ, попередній hash + вміст запису).
-- Ключ виводиться з APP_SECRET і в базі не зберігається, тож той, хто має доступ лише до бази (копія, дамп,
-- прямий SQL з вимкненими тригерами), не може непомітно змінити, видалити чи переставити записи:
-- перевірка в «Адміністрування → Безпека» це покаже. Самі печатки теж лише для додавання.
CREATE TABLE IF NOT EXISTS audit_chain (
  seq bigint PRIMARY KEY,                               -- 1, 2, 3… порядок запечатування
  log_id bigint NOT NULL UNIQUE REFERENCES audit_logs(id),
  prev_hash text NOT NULL,
  hash text NOT NULL,
  key_id text NOT NULL,                                 -- відбиток ключа: інший — APP_SECRET змінено
  sealed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER audit_chain_no_update BEFORE UPDATE OR DELETE ON audit_chain FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

-- Кадастровий номер ділянки (формат 10:2:3:4 цифри) — для персоналу, студентам не показується.
ALTER TABLE fields ADD COLUMN IF NOT EXISTS cadastral_number text;

-- ШІ-сканер може працювати через Google Gemini (ключ ШІ-консультанта, вмикає адміністратор)
ALTER TABLE ai_models DROP CONSTRAINT IF EXISTS ai_models_provider_check;
ALTER TABLE ai_models ADD CONSTRAINT ai_models_provider_check CHECK (provider IN ('demo', 'kindwise', 'http', 'gemini'));
