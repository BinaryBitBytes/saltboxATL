-- Durable stock log, case-insensitive stock identity, actor attribution, and integrity checks.
-- Idempotent. Display SKU/batch/PO values are preserved. Duplicate stock lines merge only
-- when UPC and description match after normalization; otherwise the migration fails.

ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS site_id UUID,
  ADD COLUMN IF NOT EXISTS actor_user_id UUID,
  ADD COLUMN IF NOT EXISTS actor_kind TEXT;

UPDATE inventory_transactions
SET actor_kind = 'system'
WHERE actor_kind IS NULL;

UPDATE inventory_transactions AS txn
SET site_id = loc.site_id
FROM locations AS loc
WHERE txn.site_id IS NULL
  AND txn.location_id = loc.id
  AND loc.site_id IS NOT NULL;

UPDATE inventory_transactions AS txn
SET site_id = loc.site_id
FROM locations AS loc
WHERE txn.site_id IS NULL
  AND txn.destination_location_id = loc.id
  AND loc.site_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS inventory_duplicate_merge_log (
  id UUID PRIMARY KEY,
  keeper_id UUID NOT NULL,
  merged_id UUID NOT NULL,
  division TEXT NOT NULL,
  sku TEXT NOT NULL,
  batch TEXT,
  location_id UUID NOT NULL,
  keeper_quantity INTEGER NOT NULL,
  merged_quantity INTEGER NOT NULL,
  removed_row JSONB,
  merged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes TEXT NOT NULL
);

ALTER TABLE inventory_duplicate_merge_log
  ADD COLUMN IF NOT EXISTS removed_row JSONB;

CREATE TABLE IF NOT EXISTS inventory_items_duplicate_archive (
  LIKE inventory_items INCLUDING DEFAULTS
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_items_duplicate_archive_pkey'
  ) THEN
    ALTER TABLE inventory_items_duplicate_archive
      ADD CONSTRAINT inventory_items_duplicate_archive_pkey PRIMARY KEY (id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS inventory_json_quarantine (
  owner_table TEXT NOT NULL,
  owner_id UUID NOT NULL,
  field_name TEXT NOT NULL,
  payload JSONB NOT NULL,
  error TEXT NOT NULL,
  flagged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_table, owner_id, field_name)
);

CREATE TABLE IF NOT EXISTS inventory_carton_mismatch_flags (
  inventory_item_id UUID PRIMARY KEY,
  sku TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  carton_quantity INTEGER NOT NULL,
  flagged_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Trim stored identity fields. Do not change display case or strip leading zeros.
UPDATE inventory_items
SET
  sku = trim(sku),
  batch = NULLIF(trim(batch), ''),
  upc = NULLIF(trim(upc), '')
WHERE sku <> trim(sku)
   OR batch IS DISTINCT FROM NULLIF(trim(batch), '')
   OR upc IS DISTINCT FROM NULLIF(trim(upc), '');

UPDATE purchase_orders
SET purchase_order_number = trim(purchase_order_number)
WHERE purchase_order_number <> trim(purchase_order_number);

DO $$
DECLARE
  po_duplicates INTEGER;
  conflict_report TEXT;
  duplicate_groups INTEGER;
BEGIN
  SELECT count(*) INTO po_duplicates
  FROM (
    SELECT division, lower(trim(purchase_order_number)) AS po_key
    FROM purchase_orders
    GROUP BY division, lower(trim(purchase_order_number))
    HAVING count(*) > 1
  ) AS dups;
  IF po_duplicates > 0 THEN
    RAISE EXCEPTION
      '022_data_integrity: % purchase-order number group(s) collide case-insensitively. Resolve them before migrating.',
      po_duplicates;
  END IF;

  SELECT string_agg(report, E'\n') INTO conflict_report
  FROM (
    SELECT format(
      'division=%s sku=%s batch=%s location=%s upc_values=%s descriptions=%s ids=%s',
      division,
      lower(trim(sku)),
      lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))),
      location_id,
      string_agg(DISTINCT COALESCE(upc, ''), ','),
      string_agg(DISTINCT COALESCE(description, ''), ' | '),
      string_agg(id::text, ',')
    ) AS report
    FROM inventory_items
    GROUP BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
    HAVING count(*) > 1
       AND (
         count(DISTINCT COALESCE(upc, '')) > 1
         OR count(DISTINCT COALESCE(description, '')) > 1
         OR count(DISTINCT COALESCE(license_plate_number, '')) > 1
       )
  ) AS conflicts;

  IF conflict_report IS NOT NULL THEN
    RAISE EXCEPTION
      '022_data_integrity: duplicate stock lines have conflicting UPC, description, or license plate values:%s',
      E'\n' || conflict_report;
  END IF;

  SELECT count(*) INTO duplicate_groups
  FROM (
    SELECT 1
    FROM inventory_items
    GROUP BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
    HAVING count(*) > 1
  ) AS dups;

  IF duplicate_groups > 0 THEN
    RAISE NOTICE
      '022_data_integrity: merging % exact-match duplicate stock-line group(s).',
      duplicate_groups;
  END IF;
END $$;

WITH ranked AS (
  SELECT
    id,
    division,
    sku,
    batch,
    location_id,
    quantity,
    ROW_NUMBER() OVER (
      PARTITION BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
      ORDER BY updated_at NULLS LAST, id
    ) AS rank,
    SUM(quantity) OVER (
      PARTITION BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
    ) AS merged_quantity
  FROM inventory_items
),
keepers AS (
  SELECT * FROM ranked WHERE rank = 1
)
UPDATE inventory_items AS item
SET
  quantity = keepers.merged_quantity,
  version = item.version + 1
FROM keepers
WHERE item.id = keepers.id
  AND keepers.merged_quantity <> item.quantity;

UPDATE inventory_allocations AS allocation
SET inventory_item_id = keeper.id
FROM inventory_items AS extra
JOIN inventory_items AS keeper
  ON keeper.division = extra.division
 AND lower(trim(keeper.sku)) = lower(trim(extra.sku))
 AND lower(trim(COALESCE(keeper.batch, ''))) = lower(trim(COALESCE(extra.batch, '')))
 AND keeper.location_id = extra.location_id
 AND keeper.id <> extra.id
JOIN (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
        ORDER BY updated_at NULLS LAST, id
      ) AS rank
    FROM inventory_items
  ) AS ranked
  WHERE rank = 1
) AS keeper_ids ON keeper_ids.id = keeper.id
WHERE allocation.inventory_item_id = extra.id
  AND extra.id <> keeper.id;

UPDATE inventory_transactions AS txn
SET inventory_item_id = keeper.id
FROM inventory_items AS extra
JOIN inventory_items AS keeper
  ON keeper.division = extra.division
 AND lower(trim(keeper.sku)) = lower(trim(extra.sku))
 AND lower(trim(COALESCE(keeper.batch, ''))) = lower(trim(COALESCE(extra.batch, '')))
 AND keeper.location_id = extra.location_id
 AND keeper.id <> extra.id
JOIN (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
        ORDER BY updated_at NULLS LAST, id
      ) AS rank
    FROM inventory_items
  ) AS ranked
  WHERE rank = 1
) AS keeper_ids ON keeper_ids.id = keeper.id
WHERE txn.inventory_item_id = extra.id
  AND extra.id <> keeper.id;

INSERT INTO inventory_items_duplicate_archive
SELECT item.*
FROM inventory_items AS item
JOIN (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
        ORDER BY updated_at NULLS LAST, id
      ) AS rank
    FROM inventory_items
  ) AS ranked
  WHERE rank > 1
) AS extras ON extras.id = item.id
ON CONFLICT (id) DO NOTHING;

INSERT INTO inventory_duplicate_merge_log (
  id, keeper_id, merged_id, division, sku, batch, location_id,
  keeper_quantity, merged_quantity, removed_row, notes
)
SELECT
  gen_random_uuid(),
  keeper.id,
  extra.id,
  extra.division,
  extra.sku,
  extra.batch,
  extra.location_id,
  keeper.quantity,
  extra.quantity,
  to_jsonb(extra),
  'Merged exact-match duplicate stock line onto the oldest keeper id.'
FROM inventory_items AS extra
JOIN inventory_items AS keeper
  ON keeper.division = extra.division
 AND lower(trim(keeper.sku)) = lower(trim(extra.sku))
 AND lower(trim(COALESCE(keeper.batch, ''))) = lower(trim(COALESCE(extra.batch, '')))
 AND keeper.location_id = extra.location_id
 AND keeper.id <> extra.id
JOIN (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
        ORDER BY updated_at NULLS LAST, id
      ) AS rank
    FROM inventory_items
  ) AS ranked
  WHERE rank = 1
) AS keeper_ids ON keeper_ids.id = keeper.id
WHERE extra.id IN (SELECT id FROM inventory_items_duplicate_archive)
  AND NOT EXISTS (
    SELECT 1 FROM inventory_duplicate_merge_log AS logged WHERE logged.merged_id = extra.id
  );

DELETE FROM inventory_items AS item
WHERE EXISTS (
  SELECT 1 FROM inventory_items_duplicate_archive AS archived WHERE archived.id = item.id
);

-- Keep site JSONB payloads aligned with the normalized merge so the next save
-- cannot restore archived duplicate lines from stale site documents.
UPDATE site_databases AS site
SET payload = jsonb_set(
  site.payload,
  '{inventoryItems}',
  COALESCE((
    SELECT jsonb_agg(item_json)
    FROM jsonb_array_elements(COALESCE(site.payload->'inventoryItems', '[]'::jsonb)) AS item_json
    WHERE NOT EXISTS (
      SELECT 1
      FROM inventory_items_duplicate_archive AS archived
      WHERE archived.id::text = item_json->>'id'
    )
  ), '[]'::jsonb)
)
WHERE EXISTS (
  SELECT 1
  FROM jsonb_array_elements(COALESCE(site.payload->'inventoryItems', '[]'::jsonb)) AS item_json
  JOIN inventory_items_duplicate_archive AS archived
    ON archived.id::text = item_json->>'id'
);

UPDATE site_databases AS site
SET payload = jsonb_set(
  site.payload,
  '{inventoryItems}',
  COALESCE((
    SELECT jsonb_agg(
      CASE
        WHEN live.id IS NULL THEN item_json
        ELSE jsonb_set(item_json, '{quantity}', to_jsonb(live.quantity))
      END
    )
    FROM jsonb_array_elements(COALESCE(site.payload->'inventoryItems', '[]'::jsonb)) AS item_json
    LEFT JOIN inventory_items AS live ON live.id::text = item_json->>'id'
  ), '[]'::jsonb)
);

DO $$
DECLARE
  remaining INTEGER;
  report TEXT;
BEGIN
  SELECT count(*) INTO remaining
  FROM (
    SELECT 1
    FROM inventory_items
    GROUP BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
    HAVING count(*) > 1
  ) AS dups;
  IF remaining > 0 THEN
    SELECT string_agg(format('%s/%s/%s/%s x%s', division, sku, COALESCE(NULLIF(trim(batch), ''), ''), location_id, n), '; ')
      INTO report
    FROM (
      SELECT division, lower(trim(sku)) AS sku, lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))) AS batch,
             location_id, count(*) AS n
      FROM inventory_items
      GROUP BY 1, 2, 3, 4
      HAVING count(*) > 1
    ) AS leftover;
    RAISE NOTICE
      '022_data_integrity: unique stock index staged; % conflicting group(s) remain: %',
      remaining,
      report;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS inventory_items_stock_key
      ON inventory_items (
        division,
        lower(trim(sku)),
        lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))),
        location_id
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS purchase_orders_division_po_key
  ON purchase_orders (division, lower(trim(purchase_order_number)));

CREATE INDEX IF NOT EXISTS inventory_transactions_sku_idx
  ON inventory_transactions (sku, occurred_at DESC);
CREATE INDEX IF NOT EXISTS inventory_transactions_item_idx
  ON inventory_transactions (inventory_item_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS inventory_transactions_type_idx
  ON inventory_transactions (type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS inventory_transactions_division_site_idx
  ON inventory_transactions (division, site_id, occurred_at DESC);

INSERT INTO inventory_carton_mismatch_flags (inventory_item_id, sku, quantity, carton_quantity)
SELECT
  item.id,
  item.sku,
  item.quantity,
  COALESCE((
    SELECT SUM((carton->>'quantity')::int)
    FROM jsonb_array_elements(COALESCE(item.cartons, '[]'::jsonb)) AS carton
  ), 0)
FROM inventory_items AS item
WHERE jsonb_typeof(COALESCE(item.cartons, '[]'::jsonb)) = 'array'
  AND jsonb_array_length(COALESCE(item.cartons, '[]'::jsonb)) > 0
  AND COALESCE((
    SELECT SUM((carton->>'quantity')::int)
    FROM jsonb_array_elements(item.cartons) AS carton
  ), 0) <> item.quantity
ON CONFLICT (inventory_item_id) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_type_check'
  ) THEN
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_type_check
      CHECK (type IN (
        'receiving', 'receiving-direct', 'partial-pallet', 'reopen-receiving',
        'allocation', 'allocation-release', 'putaway', 'move', 'shipping', 'pick',
        'cube', 'zone', 'zone-locations', 'location-capacity', 'overage', 'shortage',
        'damage', 'import', 'site-transfer', 'transfer-outbound', 'transfer-inbound',
        'inbound-po-cancel', 'dock-freight-delete', 'check-in'
      )) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'receiving_orders_status_check'
  ) THEN
    ALTER TABLE receiving_orders
      ADD CONSTRAINT receiving_orders_status_check
      CHECK (status IN ('draft', 'in-progress', 'received', 'completed', 'cancelled'))
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'shipping_orders_status_check'
  ) THEN
    ALTER TABLE shipping_orders
      ADD CONSTRAINT shipping_orders_status_check
      CHECK (status IN ('draft', 'picking', 'packed', 'shipped', 'cancelled'))
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_actor_kind_check'
  ) THEN
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_actor_kind_check
      CHECK (actor_kind IS NULL OR actor_kind IN ('user', 'system'))
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_quantity_balance_check'
  ) THEN
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_quantity_balance_check
      CHECK (
        quantity_before IS NULL
        OR quantity_after IS NULL
        OR quantity_after = quantity_before + quantity_delta
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_actor_pair_check'
  ) THEN
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_actor_pair_check
      CHECK (
        actor_kind IS NULL
        OR (actor_kind = 'user' AND actor_user_id IS NOT NULL)
        OR (actor_kind = 'system' AND actor_user_id IS NULL)
      ) NOT VALID;
  END IF;
END $$;

ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_type_check;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM receiving_orders
    WHERE status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled')
  ) THEN
    ALTER TABLE receiving_orders VALIDATE CONSTRAINT receiving_orders_status_check;
  ELSE
    RAISE NOTICE '022_data_integrity: receiving status CHECK left NOT VALID because invalid rows remain.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM shipping_orders
    WHERE status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled')
  ) THEN
    ALTER TABLE shipping_orders VALIDATE CONSTRAINT shipping_orders_status_check;
  ELSE
    RAISE NOTICE '022_data_integrity: shipping status CHECK left NOT VALID because invalid rows remain.';
  END IF;
END $$;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_actor_kind_check;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_quantity_balance_check;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_actor_pair_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_site_id_fkey'
  ) THEN
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_site_id_fkey
      FOREIGN KEY (site_id) REFERENCES sites (id)
      DEFERRABLE INITIALLY DEFERRED
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_actor_user_id_fkey'
  ) THEN
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_actor_user_id_fkey
      FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE RESTRICT
      DEFERRABLE INITIALLY DEFERRED
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_allocations_location_id_fkey'
  ) THEN
    ALTER TABLE inventory_allocations
      ADD CONSTRAINT inventory_allocations_location_id_fkey
      FOREIGN KEY (location_id) REFERENCES locations (id)
      DEFERRABLE INITIALLY DEFERRED
      NOT VALID;
  END IF;
END $$;

ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_site_id_fkey;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_actor_user_id_fkey;
ALTER TABLE inventory_allocations VALIDATE CONSTRAINT inventory_allocations_location_id_fkey;

CREATE OR REPLACE FUNCTION forbid_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'inventory_transactions is append-only';
END;
$$;

DROP TRIGGER IF EXISTS inventory_transactions_append_only ON inventory_transactions;
CREATE TRIGGER inventory_transactions_append_only
  BEFORE UPDATE OR DELETE ON inventory_transactions
  FOR EACH ROW
  EXECUTE FUNCTION forbid_log_mutation();

DROP TRIGGER IF EXISTS inventory_transactions_append_only_truncate ON inventory_transactions;
CREATE TRIGGER inventory_transactions_append_only_truncate
  BEFORE TRUNCATE ON inventory_transactions
  FOR EACH STATEMENT
  EXECUTE FUNCTION forbid_log_mutation();

REVOKE UPDATE, DELETE, TRUNCATE ON inventory_transactions FROM PUBLIC;
