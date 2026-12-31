-- Follow-up for databases that already applied 022 through 025.
-- Historical site scope is stored in site_id_corrected so the log stays append-only.
-- The case-insensitive location index uses a new name because locations_division_code_key
-- already belongs to the exact-match unique constraint.

ALTER TABLE inventory_transactions
  ADD COLUMN IF NOT EXISTS site_id_corrected UUID;

ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only;

UPDATE inventory_transactions AS txn
SET site_id_corrected = loc.site_id
FROM locations AS loc
WHERE txn.site_id IS NULL
  AND txn.site_id_corrected IS NULL
  AND txn.location_id = loc.id
  AND loc.site_id IS NOT NULL;

UPDATE inventory_transactions AS txn
SET site_id_corrected = loc.site_id
FROM locations AS loc
WHERE txn.site_id IS NULL
  AND txn.site_id_corrected IS NULL
  AND txn.destination_location_id = loc.id
  AND loc.site_id IS NOT NULL;

ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only;

CREATE UNIQUE INDEX IF NOT EXISTS locations_division_code_ci_key
  ON locations (division, lower(trim(code)));
