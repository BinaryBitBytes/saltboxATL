-- Forward-fix / rollback notes for 022_data_integrity.
-- Restore from the Neon branch or backup taken before migrating whenever possible.
-- These statements reverse additive objects. They do not rebuild archived duplicates.

DROP TRIGGER IF EXISTS inventory_transactions_append_only_truncate ON inventory_transactions;
DROP TRIGGER IF EXISTS inventory_transactions_append_only ON inventory_transactions;
DROP FUNCTION IF EXISTS forbid_log_mutation();

ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_actor_user_id_fkey;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_site_id_fkey;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_actor_pair_check;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_actor_kind_check;
ALTER TABLE inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_type_check;
ALTER TABLE receiving_orders DROP CONSTRAINT IF EXISTS receiving_orders_status_check;
ALTER TABLE shipping_orders DROP CONSTRAINT IF EXISTS shipping_orders_status_check;
ALTER TABLE inventory_allocations DROP CONSTRAINT IF EXISTS inventory_allocations_location_id_fkey;

DROP INDEX IF EXISTS inventory_items_stock_key;
DROP INDEX IF EXISTS purchase_orders_division_po_key;
DROP INDEX IF EXISTS inventory_transactions_sku_idx;
DROP INDEX IF EXISTS inventory_transactions_item_idx;
DROP INDEX IF EXISTS inventory_transactions_type_idx;
DROP INDEX IF EXISTS inventory_transactions_division_site_idx;

-- Columns version, site_id, actor_user_id, and actor_kind stay in place so a
-- forward fix can re-apply 022 without rewriting history.
-- DELETE FROM schema_migrations WHERE id = '022_data_integrity';
