-- RODIVA · 013 · Посилення незмінності (перевірка безпеки перед релізом, ТЗ Додаток Г, §15.1 Insider misuse).
-- 1) Факт операції: змінювати можна лише перевірку (статус, хто й коли перевірив, коментар перевірки);
--    усе інше — примітки, проблеми, фото, оператор тощо — лише виправленням новим записом.
-- 2) Редакція реєстру ЗЗР: опубліковану не можна повернути в чернетку (інакше її зміст знову можна було б
--    редагувати) чи видалити; виведена з дії лишається такою.

CREATE OR REPLACE FUNCTION operations_fact_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.kind = 'fact' THEN
    IF (to_jsonb(NEW) - ARRAY['status', 'verified_by', 'verified_at', 'verify_note', 'updated_at', 'version'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'verified_by', 'verified_at', 'verify_note', 'updated_at', 'version']) THEN
      RAISE EXCEPTION 'Факт операції не можна змінювати — додайте виправлення новим записом' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE FUNCTION registry_edition_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('published', 'retired') THEN
      RAISE EXCEPTION 'Опубліковану редакцію реєстру не можна видалити' USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'published' AND NEW.status NOT IN ('published', 'retired') THEN
    RAISE EXCEPTION 'Опубліковану редакцію реєстру не можна повернути в чернетку — створіть нову редакцію' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'retired' AND NEW.status IS DISTINCT FROM 'retired' THEN
    RAISE EXCEPTION 'Виведену з дії редакцію реєстру не можна повернути' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER registry_editions_guard BEFORE UPDATE OR DELETE ON registry_editions FOR EACH ROW EXECUTE FUNCTION registry_edition_guard();
