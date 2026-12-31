-- Forward fix for databases that applied an earlier 022 or 024.
-- Those files rewrote quantity_after, order status, and sometimes actor columns.
-- Restore the quarantined originals, then keep the correction beside the original.
-- Trigger disable is limited to this restore. The append-only triggers are on again
-- before commit.
-- A database upgraded by an earlier commit of this PR still has the strict
-- balance and status CHECKs. Relax them before restoring the original values.

ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS quantity_after_corrected INTEGER,
  ADD COLUMN IF NOT EXISTS actor_kind_corrected TEXT,
  ADD COLUMN IF NOT EXISTS actor_user_id_corrected UUID,
  ADD COLUMN IF NOT EXISTS inventory_item_id_corrected UUID;

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_quantity_balance_check;
ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_quantity_balance_check
  CHECK (
    quantity_before IS NULL
    OR quantity_after IS NULL
    OR quantity_after = quantity_before + quantity_delta
    OR quantity_after_corrected IS NOT NULL
  ) NOT VALID;

ALTER TABLE receiving_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE shipping_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE receiving_orders DROP CONSTRAINT IF EXISTS receiving_orders_status_check;
ALTER TABLE receiving_orders
  ADD CONSTRAINT receiving_orders_status_check
  CHECK (
    status IN ('draft', 'in-progress', 'received', 'completed', 'cancelled')
    OR status_needs_review
  ) NOT VALID;

ALTER TABLE shipping_orders DROP CONSTRAINT IF EXISTS shipping_orders_status_check;
ALTER TABLE shipping_orders
  ADD CONSTRAINT shipping_orders_status_check
  CHECK (
    status IN ('draft', 'picking', 'packed', 'shipped', 'cancelled')
    OR status_needs_review
  ) NOT VALID;

ALTER TABLE receiving_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE shipping_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE inventory_json_quarantine
  ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ;

ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS site_id_corrected UUID;

CREATE UNIQUE INDEX IF NOT EXISTS locations_division_code_ci_key
  ON locations (division, lower(trim(code)));

ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only;

UPDATE inventory_transactions AS txn
SET site_id_corrected = loc.site_id
FROM locations AS loc
WHERE txn.site_id IS NULL
  AND txn.site_id_corrected IS NULL
  AND txn.location_id = loc.id
  AND loc.site_id IS NOT NULL;

UPDATE inventory_transactions AS txn
SET quantity_after = quarantine.quantity_after,
    quantity_after_corrected = COALESCE(
      txn.quantity_after_corrected,
      quarantine.quantity_before + quarantine.quantity_delta
    )
FROM inventory_transaction_balance_quarantine AS quarantine
WHERE txn.id = quarantine.transaction_id
  AND quarantine.quantity_after IS NOT NULL
  AND txn.quantity_after IS DISTINCT FROM quarantine.quantity_after;

UPDATE inventory_transactions
SET quantity_after_corrected = quantity_before + quantity_delta
WHERE quantity_before IS NOT NULL
  AND quantity_after IS NOT NULL
  AND quantity_after <> quantity_before + quantity_delta
  AND quantity_after_corrected IS NULL;

ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only;

UPDATE receiving_orders AS orders
SET status = quarantine.payload #>> '{}',
    status_needs_review = true
FROM inventory_json_quarantine AS quarantine
WHERE quarantine.owner_table = 'receiving_orders'
  AND quarantine.owner_id = orders.id
  AND quarantine.field_name = 'status'
  AND quarantine.superseded_at IS NULL
  AND orders.status = 'draft'
  AND quarantine.payload #>> '{}' IS DISTINCT FROM 'draft';

UPDATE shipping_orders AS orders
SET status = quarantine.payload #>> '{}',
    status_needs_review = true
FROM inventory_json_quarantine AS quarantine
WHERE quarantine.owner_table = 'shipping_orders'
  AND quarantine.owner_id = orders.id
  AND quarantine.field_name = 'status'
  AND quarantine.superseded_at IS NULL
  AND orders.status = 'draft'
  AND quarantine.payload #>> '{}' IS DISTINCT FROM 'draft';

-- Earlier 022 added a site-JSON-only quantity onto the live keeper. Undo that
-- addition when the merge log still shows the pre-merge keeper quantity.
UPDATE inventory_items AS keeper
SET quantity = keeper.quantity - logged.merged_quantity,
    version = keeper.version + 1
FROM inventory_duplicate_merge_log AS logged
WHERE keeper.id = logged.keeper_id
  AND logged.notes = 'Merged site JSON stock line that was missing from inventory_items.'
  AND keeper.quantity >= logged.merged_quantity
  AND keeper.quantity = logged.keeper_quantity + logged.merged_quantity;

UPDATE inventory_duplicate_merge_log
SET notes = 'Site JSON stock line matches a live key. Live quantity was not changed. Review before combining.'
WHERE notes = 'Merged site JSON stock line that was missing from inventory_items.';

UPDATE site_databases AS site
SET payload = jsonb_set(
  site.payload,
  '{inventoryItems}',
  COALESCE(site.payload->'inventoryItems', '[]'::jsonb) || COALESCE((
    SELECT jsonb_agg(logged.removed_row)
    FROM inventory_duplicate_merge_log AS logged
    WHERE logged.notes = 'Site JSON stock line matches a live key. Live quantity was not changed. Review before combining.'
      AND logged.removed_row IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(site.payload->'inventoryItems', '[]'::jsonb)) AS item
        WHERE item->>'id' = logged.removed_row->>'id'
      )
      AND EXISTS (
        SELECT 1
        FROM locations AS loc
        WHERE loc.id = logged.location_id
          AND loc.site_id = site.site_id
      )
  ), '[]'::jsonb)
)
WHERE EXISTS (
  SELECT 1 FROM inventory_duplicate_merge_log AS logged
  WHERE logged.notes = 'Site JSON stock line matches a live key. Live quantity was not changed. Review before combining.'
);

ALTER TABLE inventory_transactions VALIDATE CONSTRAINT inventory_transactions_quantity_balance_check;
ALTER TABLE receiving_orders VALIDATE CONSTRAINT receiving_orders_status_check;
ALTER TABLE shipping_orders VALIDATE CONSTRAINT shipping_orders_status_check;
