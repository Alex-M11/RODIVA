-- RODIVA · 007 · V2: довідник державного реєстру пестицидів і агрохімікатів з редакціями,
-- статусом і датою перевірки (ТЗ §9.1, §27.1–27.2); журнал обробок звіряється з реєстром.
CREATE TABLE registry_editions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  source_url text,
  published_at date,
  checked_at date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed', 'published', 'retired')),
  is_demo boolean NOT NULL DEFAULT false,
  notes text,
  created_by uuid REFERENCES users(id),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  published_by uuid REFERENCES users(id),
  activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('published', 'retired') OR (checked_at IS NOT NULL AND published_by IS NOT NULL))
);
-- одна чинна редакція
CREATE UNIQUE INDEX registry_one_published ON registry_editions ((true)) WHERE status = 'published';

CREATE TABLE registry_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  edition_id uuid NOT NULL REFERENCES registry_editions(id),
  registration_number text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'pesticide' CHECK (kind IN ('pesticide', 'agrochemical')),
  product_class text NOT NULL CHECK (product_class IN ('herbicide', 'fungicide', 'insecticide', 'seed_treatment', 'desiccant', 'growth_regulator', 'agrochemical', 'other')),
  active_substances jsonb NOT NULL DEFAULT '[]',
  formulation text,
  registrant text,
  valid_until date,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
  hazard_class text,
  label_url text,
  restrictions text,
  UNIQUE (edition_id, registration_number)
);
CREATE INDEX registry_products_name_idx ON registry_products (edition_id, lower(name));

CREATE TABLE registry_uses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES registry_products(id) ON DELETE CASCADE,
  crop_id text REFERENCES crops(id),
  crop_text text NOT NULL,
  target text NOT NULL,
  rate_min numeric(10,4) CHECK (rate_min >= 0),
  rate_max numeric(10,4) CHECK (rate_max >= 0),
  rate_unit text NOT NULL CHECK (rate_unit IN ('l_ha', 'kg_ha')),
  max_applications int CHECK (max_applications > 0),
  phi_days int CHECK (phi_days >= 0),
  timing text,
  CHECK (rate_min IS NULL OR rate_max IS NULL OR rate_min <= rate_max)
);
CREATE INDEX registry_uses_product_idx ON registry_uses (product_id);

-- зміст опублікованої редакції незмінний: на неї посилаються записи журналу обробок
CREATE FUNCTION registry_published_immutable() RETURNS trigger AS $$
DECLARE st text;
BEGIN
  IF TG_TABLE_NAME = 'registry_products' THEN
    SELECT status INTO st FROM registry_editions WHERE id = COALESCE(OLD.edition_id, NEW.edition_id);
  ELSE
    SELECT e.status INTO st FROM registry_editions e JOIN registry_products p ON p.edition_id = e.id WHERE p.id = COALESCE(OLD.product_id, NEW.product_id);
  END IF;
  IF st IN ('published', 'retired') THEN
    RAISE EXCEPTION 'Опубліковану редакцію реєстру не можна змінювати — створіть нову редакцію';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;
CREATE TRIGGER registry_products_lock BEFORE INSERT OR UPDATE OR DELETE ON registry_products FOR EACH ROW EXECUTE FUNCTION registry_published_immutable();
CREATE TRIGGER registry_uses_lock BEFORE INSERT OR UPDATE OR DELETE ON registry_uses FOR EACH ROW EXECUTE FUNCTION registry_published_immutable();

-- складська номенклатура ЗЗР ↔ реєстр (за номером реєстрації: редакції змінюються, номер — ні)
ALTER TABLE products ADD COLUMN registry_number text;
