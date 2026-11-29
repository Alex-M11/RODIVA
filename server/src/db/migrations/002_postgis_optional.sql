-- RODIVA · 002 · PostGIS за наявності (ТЗ §16, §17). Без розширення застосунок рахує площу сам
-- (shared/src/geo.ts), а з PostGIS додатково перевіряє геометрію ST_IsValid і площу на еліпсоїді.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'postgis') THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS postgis;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'PostGIS доступний, але немає прав на CREATE EXTENSION — працюємо без нього';
      RETURN;
    END;
    EXECUTE 'ALTER TABLE fields ADD COLUMN geom geometry(Polygon, 4326)';
    EXECUTE 'CREATE INDEX fields_geom_gix ON fields USING gist (geom)';
    EXECUTE $f$
      CREATE FUNCTION fields_sync_geom() RETURNS trigger AS $t$
      BEGIN
        IF NEW.boundary IS NULL THEN
          NEW.geom := NULL;
        ELSE
          NEW.geom := ST_SetSRID(ST_GeomFromGeoJSON(NEW.boundary::text), 4326);
        END IF;
        RETURN NEW;
      END $t$ LANGUAGE plpgsql
    $f$;
    EXECUTE 'CREATE TRIGGER fields_sync_geom BEFORE INSERT OR UPDATE OF boundary ON fields FOR EACH ROW EXECUTE FUNCTION fields_sync_geom()';
  ELSE
    RAISE NOTICE 'PostGIS недоступний — геометрія зберігається як GeoJSON (jsonb)';
  END IF;
END $$;
