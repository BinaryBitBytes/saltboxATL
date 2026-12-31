-- Forward-fix / rollback notes for 022_data_integrity, 023_legacy_transaction_types,
-- 024_actor_and_legacy_types, 025_preserve_originals, 026_site_scope_and_indexes,
-- 027_merge_carton_mismatch_flags, and 028_location_code_ci_constraint.
--
-- Preferred rollback after a failed upgrade:
-- 1. Stop the app.
-- 2. Drop and recreate the database, or create an empty database.
-- 3. pg_restore the pre-migration dump into that empty database.
-- Do not run pg_restore --clean --if-exists. The new foreign keys block
-- drops of users and sites, and the new tables stay behind.
--
-- This script reverses additive objects. It does not rebuild merged duplicate
-- stock lines. Those rows remain in inventory_items_duplicate_archive and
-- inventory_duplicate_merge_log, including the keeper quantity from before the merge.
-- Restore merged rows from that archive only as a manual forward fix, after
-- dropping inventory_items_stock_key.

DROP TRIGGER IF EXISTS inventory_transactions_append_only_truncate ON inventory_transactions;
DROP TRIGGER IF EXISTS inventory_transactions_append_only ON inventory_transactions;
DROP FUNCTION IF EXISTS forbid_log_mutation();

ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_actor_user_id_fkey;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_site_id_fkey;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_actor_pair_check;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_actor_kind_check;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_type_check;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_quantity_balance_check;
ALTER TABLE receiving_orders DROP CONSTRAINT IF EXISTS receiving_orders_status_check;
ALTER TABLE shipping_orders DROP CONSTRAINT IF EXISTS shipping_orders_status_check;
ALTER TABLE inventory_allocations DROP CONSTRAINT IF EXISTS inventory_allocations_location_id_fkey;

ALTER TABLE inventory_transactions ALTER COLUMN actor_kind DROP NOT NULL;
ALTER TABLE inventory_transactions ALTER COLUMN actor_kind DROP DEFAULT;

DROP INDEX IF EXISTS inventory_items_stock_key;
DROP INDEX IF EXISTS purchase_orders_division_po_key;
DROP INDEX IF EXISTS inventory_transactions_sku_idx;
DROP INDEX IF EXISTS inventory_transactions_item_idx;
DROP INDEX IF EXISTS inventory_transactions_type_idx;
DROP INDEX IF EXISTS inventory_transactions_division_site_idx;

-- Keep inventory_items_duplicate_archive, inventory_duplicate_merge_log,
-- inventory_json_quarantine, inventory_transaction_balance_quarantine, and
-- inventory_carton_mismatch_flags. The forward fix needs those rows.

-- Columns version, site_id, actor_user_id, and actor_kind stay in place so a
-- forward fix can re-apply 022 without rewriting history.
-- DELETE FROM schema_migrations WHERE id IN (
--   '022_data_integrity',
--   '023_legacy_transaction_types',
--   '024_actor_and_legacy_types',
--   '025_preserve_originals',
--   '026_site_scope_and_indexes',
--   '027_merge_carton_mismatch_flags',
--   '028_location_code_ci_constraint'
-- );
