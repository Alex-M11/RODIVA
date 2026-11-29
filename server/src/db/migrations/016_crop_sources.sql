-- RODIVA · 016 · Джерело для кожного параметра культури.
-- param_sources: { "base_temp_c": { "source_id", "quote", "note" }, "veg_days": {…}, "emergence_check_days": { "rule" }, … }
-- Стартові значення з перевіреними джерелами додає застосунок (server/src/db/reference.ts) під час старту:
-- незмінені культури попередніх версій (версія 1, чернетка, без param_sources) оновлюються, решта не чіпається.
ALTER TABLE crops ADD COLUMN IF NOT EXISTS param_sources jsonb;
