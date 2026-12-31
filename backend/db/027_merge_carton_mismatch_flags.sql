-- Follow-up for databases that already applied 022 through 026.
-- Duplicate merges can leave the keeper with matching carton totals even when a
-- source line did not match before the merge. Flag those keepers from the archive.

INSERT INTO inventory_carton_mismatch_flags (inventory_item_id, sku, quantity, carton_quantity)
SELECT
  logged.keeper_id,
  archived.sku,
  archived.quantity,
  COALESCE((
    SELECT SUM(
      CASE
        WHEN carton->>'quantity' ~ '^-?[0-9]+$' THEN (carton->>'quantity')::int
        ELSE 0
      END
    )
    FROM jsonb_array_elements(archived.cartons) AS carton
  ), 0)
FROM inventory_items_duplicate_archive AS archived
JOIN inventory_duplicate_merge_log AS logged
  ON logged.merged_id = archived.id
JOIN inventory_items AS keeper
  ON keeper.id = logged.keeper_id
WHERE logged.merged_id <> logged.keeper_id
  AND jsonb_typeof(COALESCE(archived.cartons, '[]'::jsonb)) = 'array'
  AND jsonb_array_length(COALESCE(archived.cartons, '[]'::jsonb)) > 0
  AND (
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(archived.cartons) AS carton
      WHERE carton->>'quantity' IS NULL
         OR carton->>'quantity' !~ '^-?[0-9]+$'
    )
    OR COALESCE((
      SELECT SUM((carton->>'quantity')::int)
      FROM jsonb_array_elements(archived.cartons) AS carton
      WHERE carton->>'quantity' ~ '^-?[0-9]+$'
    ), 0) <> archived.quantity
  )
ON CONFLICT (inventory_item_id) DO UPDATE SET
  sku = EXCLUDED.sku,
  quantity = EXCLUDED.quantity,
  carton_quantity = EXCLUDED.carton_quantity,
  flagged_at = now()
WHERE inventory_carton_mismatch_flags.quantity = inventory_carton_mismatch_flags.carton_quantity;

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
