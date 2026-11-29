-- RODIVA · 006 · V2: склад (партії, рух, FIFO, розбіжності) і техніка (мотогодини, планове/виконане ТО,
-- несправності, заправки). ТЗ §5.9, §5.10, §10.1–10.3.

-- ── Номенклатура: «що це» окремо від «яка партія» ─────────────────────────────
CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  category text NOT NULL CHECK (category IN ('seed', 'fertilizer', 'pesticide', 'fuel', 'other')),
  name text NOT NULL,
  crop_id text REFERENCES crops(id),
  variety_id uuid REFERENCES varieties(id),
  unit text NOT NULL CHECK (unit IN ('kg', 'l', 'pcs')),
  min_stock_value numeric(14,3) CHECK (min_stock_value >= 0),
  notes text,
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX products_identity_idx ON products (farm_id, category, lower(name), COALESCE(variety_id, '00000000-0000-0000-0000-000000000000'::uuid));

ALTER TABLE input_lots ADD COLUMN product_id uuid REFERENCES products(id);
ALTER TABLE input_lots ADD COLUMN expires_at date;

-- наявні партії → номенклатура
INSERT INTO products (farm_id, category, name, crop_id, variety_id, unit, created_by)
SELECT DISTINCT ON (farm_id, category, lower(name), COALESCE(variety_id, '00000000-0000-0000-0000-000000000000'::uuid))
       farm_id, category, name, crop_id, variety_id, CASE WHEN quantity_unit = 't' THEN 'kg' ELSE quantity_unit END, created_by
  FROM input_lots ORDER BY farm_id, category, lower(name), COALESCE(variety_id, '00000000-0000-0000-0000-000000000000'::uuid), created_at;
UPDATE input_lots l SET product_id = p.id FROM products p
 WHERE p.farm_id = l.farm_id AND p.category = l.category AND lower(p.name) = lower(l.name)
   AND COALESCE(p.variety_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(l.variety_id, '00000000-0000-0000-0000-000000000000'::uuid);

-- нова партія без явної номенклатури — знайти або створити (сумісність із формою партії Етапу 1)
CREATE FUNCTION input_lots_product() RETURNS trigger AS $$
DECLARE pid uuid;
BEGIN
  IF NEW.product_id IS NULL THEN
    SELECT id INTO pid FROM products
     WHERE farm_id = NEW.farm_id AND category = NEW.category AND lower(name) = lower(NEW.name)
       AND COALESCE(variety_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(NEW.variety_id, '00000000-0000-0000-0000-000000000000'::uuid);
    IF pid IS NULL THEN
      INSERT INTO products (farm_id, category, name, crop_id, variety_id, unit, created_by)
      VALUES (NEW.farm_id, NEW.category, NEW.name, NEW.crop_id, NEW.variety_id, CASE WHEN NEW.quantity_unit = 't' THEN 'kg' ELSE NEW.quantity_unit END, NEW.created_by)
      RETURNING id INTO pid;
    END IF;
    NEW.product_id := pid;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER input_lots_product BEFORE INSERT ON input_lots FOR EACH ROW EXECUTE FUNCTION input_lots_product();
ALTER TABLE input_lots ALTER COLUMN product_id SET NOT NULL;

-- ── Техніка: події (факти) і плани ТО — окремо (ТЗ §10.1) ─────────────────────
ALTER TABLE machinery ADD COLUMN retired_at timestamptz;

CREATE TABLE maintenance_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machinery_id uuid NOT NULL REFERENCES machinery(id),
  kind text NOT NULL DEFAULT 'service' CHECK (kind IN ('service', 'inspection', 'seasonal_prep', 'other')),
  title text NOT NULL,
  due_date date,
  due_hours numeric(10,1) CHECK (due_hours >= 0),
  checklist jsonb NOT NULL DEFAULT '[]',
  notes text,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'done', 'cancelled')),
  done_event_id uuid,
  cancelled_reason text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  CHECK (due_date IS NOT NULL OR due_hours IS NOT NULL),
  CHECK (status <> 'cancelled' OR cancelled_reason IS NOT NULL)
);
CREATE INDEX maintenance_plans_machine_idx ON maintenance_plans (machinery_id, status);

CREATE TABLE machine_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machinery_id uuid NOT NULL REFERENCES machinery(id),
  kind text NOT NULL CHECK (kind IN ('hours_reading', 'service_done', 'fault', 'repair', 'fuel', 'retire', 'return_to_service')),
  occurred_at timestamptz NOT NULL,
  hours_reading numeric(10,1) CHECK (hours_reading >= 0),
  description text,
  severity text CHECK (severity IN ('minor', 'blocking')),
  fault_id uuid REFERENCES machine_events(id),
  plan_id uuid REFERENCES maintenance_plans(id),
  fuel_value numeric(10,2) CHECK (fuel_value > 0),
  fuel_lot_id uuid REFERENCES input_lots(id),
  downtime_hours numeric(8,1) CHECK (downtime_hours >= 0),
  operation_id uuid REFERENCES operations(id),
  performed_by_name text,
  photo_ids uuid[] NOT NULL DEFAULT '{}',
  source text NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'operation', 'import')),
  created_by uuid REFERENCES users(id),
  client_event_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- помилковий запис не видаляється, а позначається недійсним (з причиною й автором)
  voided_at timestamptz,
  voided_reason text,
  voided_by uuid REFERENCES users(id),
  CHECK (voided_at IS NULL OR voided_reason IS NOT NULL),
  CHECK (kind <> 'hours_reading' OR hours_reading IS NOT NULL),
  CHECK (kind <> 'fault' OR (severity IS NOT NULL AND description IS NOT NULL)),
  CHECK (kind <> 'repair' OR fault_id IS NOT NULL),
  CHECK (kind <> 'fuel' OR fuel_value IS NOT NULL),
  CHECK (kind <> 'service_done' OR description IS NOT NULL)
);
CREATE INDEX machine_events_machine_idx ON machine_events (machinery_id, occurred_at DESC);
CREATE UNIQUE INDEX machine_events_one_repair ON machine_events (fault_id) WHERE kind = 'repair' AND voided_at IS NULL;
ALTER TABLE maintenance_plans ADD CONSTRAINT maintenance_plans_done_fk FOREIGN KEY (done_event_id) REFERENCES machine_events(id);

-- журнал техніки — лише додавання; єдина дозволена зміна — одноразово позначити запис недійсним
CREATE FUNCTION machine_events_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
     AND (to_jsonb(NEW) - 'voided_at' - 'voided_reason' - 'voided_by') = (to_jsonb(OLD) - 'voided_at' - 'voided_reason' - 'voided_by') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Запис журналу техніки не можна змінити чи видалити — додайте новий запис';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER machine_events_no_update BEFORE UPDATE OR DELETE ON machine_events FOR EACH ROW EXECUTE FUNCTION machine_events_immutable();

-- наявні дані техніки: початковий показник і заплановане ТО
INSERT INTO machine_events (machinery_id, kind, occurred_at, hours_reading, source, created_by)
SELECT id, 'hours_reading', created_at, hours, 'import', created_by FROM machinery WHERE hours > 0;
INSERT INTO maintenance_plans (machinery_id, kind, title, due_date, due_hours, created_by)
SELECT id, 'service', 'Планове ТО', next_service_date, next_service_hours, created_by FROM machinery
 WHERE next_service_date IS NOT NULL OR next_service_hours IS NOT NULL;

-- ── Рух запасів: єдине джерело залишку ───────────────────────────────────────
ALTER TABLE input_usages ADD COLUMN product_id uuid REFERENCES products(id);
ALTER TABLE input_usages ADD COLUMN allocation text NOT NULL DEFAULT 'manual' CHECK (allocation IN ('manual', 'fifo'));
ALTER TABLE input_usages ADD COLUMN reversed_at timestamptz;
ALTER TABLE input_usages ADD COLUMN reversed_by_operation_id uuid REFERENCES operations(id);
UPDATE input_usages u SET product_id = l.product_id FROM input_lots l WHERE l.id = u.input_lot_id;

CREATE TABLE stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  lot_id uuid NOT NULL REFERENCES input_lots(id),
  kind text NOT NULL CHECK (kind IN ('receipt', 'issue', 'writeoff', 'adjustment', 'reversal', 'fuel')),
  delta_value numeric(14,3) NOT NULL CHECK (delta_value <> 0),
  unit text NOT NULL CHECK (unit IN ('kg', 't', 'l', 'pcs')),
  operation_id uuid REFERENCES operations(id),
  usage_id uuid REFERENCES input_usages(id),
  machine_event_id uuid REFERENCES machine_events(id),
  reverses_id uuid UNIQUE REFERENCES stock_movements(id),
  reason text,
  document_ref text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind NOT IN ('writeoff', 'adjustment', 'reversal') OR reason IS NOT NULL),
  CHECK (kind <> 'reversal' OR reverses_id IS NOT NULL),
  CHECK (kind NOT IN ('issue', 'writeoff', 'fuel') OR delta_value < 0),
  CHECK (kind <> 'receipt' OR delta_value > 0)
);
CREATE INDEX stock_movements_lot_idx ON stock_movements (lot_id, occurred_at);
CREATE INDEX stock_movements_farm_idx ON stock_movements (farm_id, occurred_at DESC);
CREATE INDEX stock_movements_operation_idx ON stock_movements (operation_id) WHERE operation_id IS NOT NULL;

CREATE FUNCTION stock_movements_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Рух запасів не можна змінити чи видалити — оформіть сторно';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER stock_movements_no_update BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION stock_movements_immutable();

-- залишок партії не може стати від'ємним (захист на рівні БД; застосунок перевіряє раніше)
CREATE FUNCTION stock_movements_balance() RETURNS trigger AS $$
DECLARE bal numeric;
BEGIN
  SELECT COALESCE(sum(delta_value), 0) INTO bal FROM stock_movements WHERE lot_id = NEW.lot_id;
  IF bal < -0.0005 THEN
    RAISE EXCEPTION 'Залишок партії не може бути від’ємним (%)', bal USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER stock_movements_balance AFTER INSERT ON stock_movements DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION stock_movements_balance();

-- надходження партії і витрата на операцію пишуть рух автоматично
CREATE FUNCTION input_lots_receipt() RETURNS trigger AS $$
BEGIN
  INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, document_ref, occurred_at, created_by)
  VALUES (NEW.farm_id, NEW.id, 'receipt', NEW.quantity_value, NEW.quantity_unit, NEW.document_ref,
          COALESCE(NEW.received_at::timestamptz, now()), NEW.created_by);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER input_lots_receipt AFTER INSERT ON input_lots FOR EACH ROW EXECUTE FUNCTION input_lots_receipt();

CREATE FUNCTION input_usages_product() RETURNS trigger AS $$
BEGIN
  IF NEW.product_id IS NULL THEN
    SELECT product_id INTO NEW.product_id FROM input_lots WHERE id = NEW.input_lot_id;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER input_usages_product BEFORE INSERT ON input_usages FOR EACH ROW EXECUTE FUNCTION input_usages_product();

CREATE FUNCTION input_usages_issue() RETURNS trigger AS $$
DECLARE l record; o record;
BEGIN
  SELECT farm_id, quantity_unit INTO l FROM input_lots WHERE id = NEW.input_lot_id;
  SELECT performed_from, created_by INTO o FROM operations WHERE id = NEW.operation_id;
  INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, operation_id, usage_id, occurred_at, created_by)
  VALUES (l.farm_id, NEW.input_lot_id, 'issue', -NEW.quantity_value, l.quantity_unit, NEW.operation_id, NEW.id, COALESCE(o.performed_from, now()), o.created_by);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER input_usages_issue AFTER INSERT ON input_usages FOR EACH ROW EXECUTE FUNCTION input_usages_issue();

-- перенесення наявних даних у журнал руху
INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, document_ref, occurred_at, created_by)
SELECT farm_id, id, 'receipt', quantity_value, quantity_unit, document_ref, COALESCE(received_at::timestamptz, created_at), created_by FROM input_lots;
INSERT INTO stock_movements (farm_id, lot_id, kind, delta_value, unit, operation_id, usage_id, occurred_at, created_by)
SELECT l.farm_id, u.input_lot_id, 'issue', -u.quantity_value, l.quantity_unit, u.operation_id, u.id, COALESCE(o.performed_from, u.created_at), o.created_by
  FROM input_usages u JOIN input_lots l ON l.id = u.input_lot_id JOIN operations o ON o.id = u.operation_id;

CREATE VIEW lot_balances AS
SELECT l.id AS lot_id, l.product_id, l.farm_id, COALESCE(sum(m.delta_value), 0)::numeric(14,3) AS balance, l.quantity_unit AS unit
  FROM input_lots l LEFT JOIN stock_movements m ON m.lot_id = l.id
 GROUP BY l.id;

-- витрата, не покрита залишками (запис з поля приймаємо — розбіжність розбирає комірник)
CREATE TABLE material_shortfalls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  farm_id uuid NOT NULL REFERENCES farms(id),
  operation_id uuid NOT NULL REFERENCES operations(id),
  product_id uuid NOT NULL REFERENCES products(id),
  quantity_value numeric(14,3) NOT NULL CHECK (quantity_value > 0),
  unit text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'allocated', 'dismissed', 'reversed')),
  resolution_note text,
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX material_shortfalls_open_idx ON material_shortfalls (farm_id) WHERE status = 'open';
