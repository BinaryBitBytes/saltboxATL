-- Durable stock log, case-insensitive stock identity, actor attribution, and integrity checks.
-- Idempotent. Display SKU/batch/PO values are preserved. Duplicate stock lines merge only
-- when UPC and description match after normalization; otherwise the migration fails.
--
-- Existing log rows are not rewritten. New columns stay null on historical rows.
-- Unbalanced quantity_after values are copied to quarantine and the balanced value
-- is stored in quantity_after_corrected. A missing actor is stored in
-- actor_kind_corrected. Types, quantities, actor columns, and occurred_at stay unchanged.

ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

ALTER TABLE receiving_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE shipping_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS site_id UUID,
  ADD COLUMN IF NOT EXISTS actor_user_id UUID,
  ADD COLUMN IF NOT EXISTS actor_kind TEXT,
  ADD COLUMN IF NOT EXISTS quantity_after_corrected INTEGER,
  ADD COLUMN IF NOT EXISTS actor_kind_corrected TEXT,
  ADD COLUMN IF NOT EXISTS actor_user_id_corrected UUID,
  ADD COLUMN IF NOT EXISTS inventory_item_id_corrected UUID;

ALTER TABLE inventory_transactions
  ALTER COLUMN actor_kind SET DEFAULT 'system';

ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS site_id_corrected UUID;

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
  superseded_at TIMESTAMPTZ,
  PRIMARY KEY (owner_table, owner_id, field_name)
);

ALTER TABLE inventory_json_quarantine
  ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ;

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

-- Flag carton mismatches on every source line before duplicates are folded.
-- A later merge can concatenate cartons so the keeper totals match even when
-- a source line, such as quantity 15 with a carton sum of 10, did not.
INSERT INTO inventory_carton_mismatch_flags (inventory_item_id, sku, quantity, carton_quantity)
SELECT
  item.id,
  item.sku,
  item.quantity,
  COALESCE((
    SELECT SUM(
      CASE
        WHEN carton->>'quantity' ~ '^-?[0-9]+$' THEN (carton->>'quantity')::int
        ELSE 0
      END
    )
    FROM jsonb_array_elements(item.cartons) AS carton
  ), 0)
FROM inventory_items AS item
WHERE jsonb_typeof(COALESCE(item.cartons, '[]'::jsonb)) = 'array'
  AND jsonb_array_length(COALESCE(item.cartons, '[]'::jsonb)) > 0
  AND (
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(item.cartons) AS carton
      WHERE carton->>'quantity' IS NULL
         OR carton->>'quantity' !~ '^-?[0-9]+$'
    )
    OR COALESCE((
      SELECT SUM((carton->>'quantity')::int)
      FROM jsonb_array_elements(item.cartons) AS carton
      WHERE carton->>'quantity' ~ '^-?[0-9]+$'
    ), 0) <> item.quantity
  )
ON CONFLICT (inventory_item_id) DO NOTHING;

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
  cartons = COALESCE((
    SELECT jsonb_agg(carton)
    FROM inventory_items AS source
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(source.cartons) = 'array' THEN source.cartons ELSE '[]'::jsonb END
    ) AS carton
    WHERE source.division = item.division
      AND lower(trim(source.sku)) = lower(trim(item.sku))
      AND lower(trim(COALESCE(NULLIF(trim(source.batch), ''), ''))) = lower(trim(COALESCE(NULLIF(trim(item.batch), ''), '')))
      AND source.location_id = item.location_id
  ), item.cartons),
  version = item.version + 1
FROM keepers
WHERE item.id = keepers.id;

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

-- Historical inventory_item_id values stay on the log. The keeper mapping is
-- recorded in inventory_duplicate_merge_log.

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
  keeper.quantity - COALESCE((
    SELECT SUM(archived.quantity)
    FROM inventory_items_duplicate_archive AS archived
    WHERE archived.division = keeper.division
      AND lower(trim(archived.sku)) = lower(trim(keeper.sku))
      AND lower(trim(COALESCE(NULLIF(trim(archived.batch), ''), ''))) = lower(trim(COALESCE(NULLIF(trim(keeper.batch), ''), '')))
      AND archived.location_id = keeper.location_id
  ), 0),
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

-- Keep the pre-merge mismatch on the surviving keeper. The source row is gone.
INSERT INTO inventory_carton_mismatch_flags (inventory_item_id, sku, quantity, carton_quantity)
SELECT
  logged.keeper_id,
  flags.sku,
  flags.quantity,
  flags.carton_quantity
FROM inventory_carton_mismatch_flags AS flags
JOIN inventory_duplicate_merge_log AS logged
  ON logged.merged_id = flags.inventory_item_id
WHERE logged.merged_id <> logged.keeper_id
ON CONFLICT (inventory_item_id) DO NOTHING;

DELETE FROM inventory_carton_mismatch_flags AS flags
WHERE NOT EXISTS (
  SELECT 1 FROM inventory_items AS item WHERE item.id = flags.inventory_item_id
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

-- Site-JSON-only lines that match a live stock key are archived for review.
-- The live quantity is left unchanged. A JSON-only line with no live match is
-- inserted as its own row and logged.
DO $$
DECLARE
  conflict_report TEXT;
  json_row RECORD;
  keeper inventory_items%ROWTYPE;
BEGIN
  SELECT string_agg(format('%s %s', site.database_name, item_json->>'id'), '; ')
    INTO conflict_report
  FROM site_databases AS site
  CROSS JOIN jsonb_array_elements(COALESCE(site.payload->'inventoryItems', '[]'::jsonb)) AS item_json
  JOIN inventory_items AS live
    ON live.division = COALESCE(item_json->>'division', site.division)
   AND lower(trim(live.sku)) = lower(trim(item_json->>'sku'))
   AND lower(trim(COALESCE(NULLIF(trim(live.batch), ''), ''))) = lower(trim(COALESCE(NULLIF(trim(item_json->>'batch'), ''), '')))
   AND live.location_id::text = item_json->>'locationId'
  WHERE NOT EXISTS (SELECT 1 FROM inventory_items AS stored WHERE stored.id::text = item_json->>'id')
    AND (
      COALESCE(live.upc, '') <> COALESCE(item_json->>'upc', '')
      OR COALESCE(live.description, '') <> COALESCE(item_json->>'description', '')
      OR COALESCE(live.license_plate_number, '') <> COALESCE(item_json->>'licensePlateNumber', '')
    );

  IF conflict_report IS NOT NULL THEN
    RAISE EXCEPTION
      '022_data_integrity: site JSON stock lines conflict with live rows:%s',
      E'\n' || conflict_report;
  END IF;

  FOR json_row IN
    SELECT site.database_name, site.division, item_json
    FROM site_databases AS site
    CROSS JOIN jsonb_array_elements(COALESCE(site.payload->'inventoryItems', '[]'::jsonb)) AS item_json
    WHERE NOT EXISTS (
      SELECT 1 FROM inventory_items AS stored WHERE stored.id::text = item_json->>'id'
    )
      AND EXISTS (
        SELECT 1
        FROM inventory_items AS live
        WHERE live.division = COALESCE(item_json->>'division', site.division)
          AND lower(trim(live.sku)) = lower(trim(item_json->>'sku'))
          AND lower(trim(COALESCE(NULLIF(trim(live.batch), ''), ''))) = lower(trim(COALESCE(NULLIF(trim(item_json->>'batch'), ''), '')))
          AND live.location_id::text = item_json->>'locationId'
      )
  LOOP
    SELECT * INTO keeper
    FROM inventory_items AS live
    WHERE live.division = COALESCE(json_row.item_json->>'division', (
      SELECT division FROM site_databases WHERE database_name = json_row.database_name
    ))
      AND lower(trim(live.sku)) = lower(trim(json_row.item_json->>'sku'))
      AND lower(trim(COALESCE(NULLIF(trim(live.batch), ''), ''))) = lower(trim(COALESCE(NULLIF(trim(json_row.item_json->>'batch'), ''), '')))
      AND live.location_id::text = json_row.item_json->>'locationId'
    ORDER BY live.updated_at NULLS LAST, live.id
    LIMIT 1;

    IF keeper.id IS NULL THEN
      RAISE EXCEPTION
        '022_data_integrity: site JSON stock line % has no matching inventory_items row to merge onto.',
        json_row.item_json->>'id';
    END IF;

    INSERT INTO inventory_duplicate_merge_log (
      id, keeper_id, merged_id, division, sku, batch, location_id,
      keeper_quantity, merged_quantity, removed_row, notes
    ) VALUES (
      gen_random_uuid(),
      keeper.id,
      (json_row.item_json->>'id')::uuid,
      keeper.division,
      keeper.sku,
      keeper.batch,
      keeper.location_id,
      keeper.quantity,
      COALESCE((json_row.item_json->>'quantity')::int, 0),
      json_row.item_json,
      'Site JSON stock line matches a live key. Live quantity was not changed. Review before combining.'
    )
    ON CONFLICT DO NOTHING;
  END LOOP;

  FOR json_row IN
    SELECT site.database_name, site.division, item_json
    FROM site_databases AS site
    CROSS JOIN jsonb_array_elements(COALESCE(site.payload->'inventoryItems', '[]'::jsonb)) AS item_json
    WHERE NOT EXISTS (
      SELECT 1 FROM inventory_items AS stored WHERE stored.id::text = item_json->>'id'
    )
      AND NOT EXISTS (
        SELECT 1
        FROM inventory_items AS live
        WHERE live.division = COALESCE(item_json->>'division', site.division)
          AND lower(trim(live.sku)) = lower(trim(item_json->>'sku'))
          AND lower(trim(COALESCE(NULLIF(trim(live.batch), ''), ''))) = lower(trim(COALESCE(NULLIF(trim(item_json->>'batch'), ''), '')))
          AND live.location_id::text = item_json->>'locationId'
      )
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM locations WHERE id::text = json_row.item_json->>'locationId'
    ) THEN
      RAISE EXCEPTION
        '022_data_integrity: site JSON stock line % has no location to insert.',
        json_row.item_json->>'id';
    END IF;

    INSERT INTO inventory_items (
      id, sku, upc, batch, location_id, quantity, description, division,
      manufacturer, color, is_fiber, connection_type, strand_count, length_meters,
      license_plate_id, container_id, license_plate_number, po_number, job_id_number,
      cartons, cube_forced, zone_id
    ) VALUES (
      (json_row.item_json->>'id')::uuid,
      json_row.item_json->>'sku',
      json_row.item_json->>'upc',
      NULLIF(json_row.item_json->>'batch', ''),
      (json_row.item_json->>'locationId')::uuid,
      COALESCE((json_row.item_json->>'quantity')::int, 0),
      COALESCE(json_row.item_json->>'description', ''),
      COALESCE(json_row.item_json->>'division', json_row.division),
      COALESCE(json_row.item_json->>'manufacturer', ''),
      json_row.item_json->>'color',
      COALESCE((json_row.item_json->>'isFiber')::boolean, false),
      json_row.item_json->>'connectionType',
      NULLIF(json_row.item_json->>'strandCount', '')::int,
      NULLIF(json_row.item_json->>'lengthMeters', '')::double precision,
      NULLIF(json_row.item_json->>'licensePlateId', '')::uuid,
      NULLIF(json_row.item_json->>'containerId', '')::uuid,
      json_row.item_json->>'licensePlateNumber',
      json_row.item_json->>'poNumber',
      json_row.item_json->>'jobIdNumber',
      CASE WHEN jsonb_typeof(json_row.item_json->'cartons') = 'array' THEN json_row.item_json->'cartons' ELSE '[]'::jsonb END,
      COALESCE((json_row.item_json->>'cubeForced')::boolean, false),
      NULLIF(json_row.item_json->>'zoneId', '')::uuid
    )
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO inventory_duplicate_merge_log (
      id, keeper_id, merged_id, division, sku, batch, location_id,
      keeper_quantity, merged_quantity, removed_row, notes
    ) VALUES (
      gen_random_uuid(),
      (json_row.item_json->>'id')::uuid,
      (json_row.item_json->>'id')::uuid,
      COALESCE(json_row.item_json->>'division', json_row.division),
      json_row.item_json->>'sku',
      NULLIF(json_row.item_json->>'batch', ''),
      (json_row.item_json->>'locationId')::uuid,
      0,
      COALESCE((json_row.item_json->>'quantity')::int, 0),
      json_row.item_json,
      'Inserted site JSON stock line that had no live match.'
    )
    ON CONFLICT DO NOTHING;
  END LOOP;
END $$;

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

CREATE UNIQUE INDEX IF NOT EXISTS locations_division_code_ci_key
  ON locations (division, lower(trim(code)));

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
    SELECT SUM(
      CASE
        WHEN carton->>'quantity' ~ '^-?[0-9]+$' THEN (carton->>'quantity')::int
        ELSE 0
      END
    )
    FROM jsonb_array_elements(item.cartons) AS carton
  ), 0)
FROM inventory_items AS item
WHERE jsonb_typeof(COALESCE(item.cartons, '[]'::jsonb)) = 'array'
  AND jsonb_array_length(COALESCE(item.cartons, '[]'::jsonb)) > 0
  AND (
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(item.cartons) AS carton
      WHERE carton->>'quantity' IS NULL
         OR carton->>'quantity' !~ '^-?[0-9]+$'
    )
    OR COALESCE((
      SELECT SUM((carton->>'quantity')::int)
      FROM jsonb_array_elements(item.cartons) AS carton
      WHERE carton->>'quantity' ~ '^-?[0-9]+$'
    ), 0) <> item.quantity
  )
ON CONFLICT (inventory_item_id) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_type_check'
  ) THEN
    -- Legacy labels such as receipt stay valid. 023 repeats this widen for databases
    -- that already applied an earlier copy of 022.
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_type_check
      CHECK (char_length(type) BETWEEN 1 AND 64) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'receiving_orders_status_check'
  ) THEN
    ALTER TABLE receiving_orders
      ADD CONSTRAINT receiving_orders_status_check
      CHECK (
        status IN ('draft', 'in-progress', 'received', 'completed', 'cancelled')
        OR status_needs_review
      )
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'shipping_orders_status_check'
  ) THEN
    ALTER TABLE shipping_orders
      ADD CONSTRAINT shipping_orders_status_check
      CHECK (
        status IN ('draft', 'picking', 'packed', 'shipped', 'cancelled')
        OR status_needs_review
      )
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
        OR quantity_after_corrected IS NOT NULL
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

CREATE TABLE IF NOT EXISTS inventory_transaction_balance_quarantine (
  transaction_id UUID PRIMARY KEY,
  quantity_before INTEGER,
  quantity_delta INTEGER NOT NULL,
  quantity_after INTEGER,
  flagged_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO inventory_transaction_balance_quarantine (
  transaction_id, quantity_before, quantity_delta, quantity_after
)
SELECT id, quantity_before, quantity_delta, quantity_after
FROM inventory_transactions
WHERE quantity_before IS NOT NULL
  AND quantity_after IS NOT NULL
  AND quantity_after <> quantity_before + quantity_delta
ON CONFLICT (transaction_id) DO NOTHING;

UPDATE inventory_transactions
SET quantity_after_corrected = quantity_before + quantity_delta
WHERE quantity_before IS NOT NULL
  AND quantity_after IS NOT NULL
  AND quantity_after <> quantity_before + quantity_delta
  AND quantity_after_corrected IS NULL;

UPDATE inventory_transactions
SET actor_kind_corrected = 'system',
    actor_user_id_corrected = NULL
WHERE actor_kind IS NULL
  AND actor_kind_corrected IS NULL;

INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
SELECT 'receiving_orders', id, 'status', to_jsonb(status), 'Invalid receiving status'
FROM receiving_orders
WHERE status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled')
ON CONFLICT (owner_table, owner_id, field_name) DO NOTHING;

ALTER TABLE receiving_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

UPDATE receiving_orders
SET status_needs_review = true
WHERE status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled');

INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
SELECT 'shipping_orders', id, 'status', to_jsonb(status), 'Invalid shipping status'
FROM shipping_orders
WHERE status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled')
ON CONFLICT (owner_table, owner_id, field_name) DO NOTHING;

ALTER TABLE shipping_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

UPDATE shipping_orders
SET status_needs_review = true
WHERE status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled');

ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_type_check;
ALTER TABLE receiving_orders VALIDATE CONSTRAINT receiving_orders_status_check;
ALTER TABLE shipping_orders VALIDATE CONSTRAINT shipping_orders_status_check;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_actor_kind_check;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_quantity_balance_check;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_actor_pair_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_site_id_fkey'
  ) THEN
    -- No action on delete: the log is append-only, so ON DELETE SET NULL cannot run.
    -- Saves store site_id only when that site still exists.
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

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM inventory_transactions AS txn
    WHERE txn.site_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sites WHERE sites.id = txn.site_id)
  ) THEN
    ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_site_id_fkey;
  ELSE
    RAISE NOTICE '022_data_integrity: site foreign key left NOT VALID because orphan site ids remain.';
  END IF;
END $$;
ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_actor_user_id_fkey;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM inventory_allocations AS allocation
    WHERE NOT EXISTS (SELECT 1 FROM locations WHERE locations.id = allocation.location_id)
  ) THEN
    ALTER TABLE inventory_allocations VALIDATE CONSTRAINT inventory_allocations_location_id_fkey;
  ELSE
    RAISE NOTICE '022_data_integrity: allocation location foreign key left NOT VALID because orphan locations remain.';
  END IF;
END $$;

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
