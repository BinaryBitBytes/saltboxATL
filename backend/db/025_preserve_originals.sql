-- Forward fix for databases that applied an earlier 022 or 024.
-- Those files rewrote quantity_after, order status, and sometimes actor columns.
-- Restore the quarantined originals, then keep the correction beside the original.
-- Trigger disable is limited to this restore. The append-only triggers are on again
-- before commit.

ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS quantity_after_corrected INTEGER,
  ADD COLUMN IF NOT EXISTS actor_kind_corrected TEXT,
  ADD COLUMN IF NOT EXISTS actor_user_id_corrected UUID,
  ADD COLUMN IF NOT EXISTS inventory_item_id_corrected UUID;

ALTER TABLE receiving_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE shipping_orders
  ADD COLUMN IF NOT EXISTS status_needs_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE inventory_json_quarantine
  ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS locations_division_code_key
  ON locations (division, lower(trim(code)));

ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only;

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
