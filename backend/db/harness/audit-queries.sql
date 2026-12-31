-- saltboxATL read-only data integrity audit
-- Dialect: PostgreSQL (backend/db/schema.sql:1).
-- Source: BinaryBitBytes/saltboxATL, master 9cb9b6858e5cbb5378c0a6daa0921e9780fff4c9.
-- Assumes all migrations through backend/db/021_inventory_allocations.sql have been applied.
-- Every statement is an independent SELECT or WITH ... SELECT query.
-- Queries 1-5 read the normalized tables. Query set 6 checks site_databases payloads.
-- Important: if site_databases contains any rows, the application loads inventory,
-- locations, rooms and transactions from those payloads instead of the normalized
-- tables (backend/server/pg-store.ts:124-135; lib/sites/database.ts:295-347).
-- No queries in this file modify data.

-- Schema references
-- inventory_items (id, sku, batch, location_id, quantity, connection_type, division): backend/db/schema.sql:74-92
-- inventory_items (po_number, cartons): backend/db/012_bin_cartons.sql:4-7
-- inventory_items (license_plate_id, container_id): backend/db/010_location_nomenclature.sql:145-147
-- inventory_items (zone_id): backend/db/020_inventory_zone.sql:2-3
-- inventory_transactions: backend/db/schema.sql:94-115
-- locations, rooms: backend/db/schema.sql:20-40
-- purchase_orders, receiving_orders, shipping_orders, customer_orders, item_cubes,
-- purchase_documents, photos: backend/db/schema.sql:117-254
-- site_transfers, site_databases: backend/db/014_site_databases.sql:39-64
-- facility_transfers: backend/db/019_facility_transfers.sql:4-22
-- inventory_allocations: backend/db/021_inventory_allocations.sql:5-25
-- inventory_items has no unique constraint on (division, sku, batch, location_id).


-- 1a. Exact duplicate stock lines
-- Groups inventory_items by exact (division, sku, batch, location_id).
-- GROUP BY treats NULL batches as equal. NULL and empty-string batches remain separate here.
-- Includes zero-quantity lines; zero_quantity_count shows how many are empty.
-- PO number, job ID and license plates are returned for context but do not split groups.
SELECT division, sku, batch, location_id,
       COUNT(*) AS line_count,
       COUNT(*) FILTER (WHERE quantity = 0) AS zero_quantity_count,
       SUM(quantity) AS total_quantity,
       jsonb_agg(jsonb_build_object(
         'id', id, 'quantity', quantity, 'po_number', po_number,
         'job_id_number', job_id_number, 'license_plate_number', license_plate_number
       ) ORDER BY id) AS lines
FROM inventory_items
GROUP BY division, sku, batch, location_id
HAVING COUNT(*) > 1
ORDER BY division, sku, batch, location_id;

-- 1b. Duplicate stock lines under the application inventory key
-- inventoryKey maps a NULL batch to '' (lib/inventory/keys.ts:1-7).
-- This includes batch NULL and '' together. SKU and batch remain case-sensitive.
-- backend/server/inventory-ops.ts:77-81 builds a Map with this key; duplicate keys collapse in that Map.
SELECT division, sku, COALESCE(batch, '') AS batch_key, location_id,
       COUNT(*) AS line_count,
       SUM(quantity) AS total_quantity,
       jsonb_agg(jsonb_build_object('id', id, 'batch', batch, 'quantity', quantity) ORDER BY id) AS lines
FROM inventory_items
GROUP BY division, sku, COALESCE(batch, ''), location_id
HAVING COUNT(*) > 1
ORDER BY division, sku, batch_key, location_id;

-- 1c. Duplicate stock lines ignoring SKU/batch case and surrounding spaces
-- Supplementary pre-migration check. Returns only groups that contain more than one
-- distinct original (sku, batch) spelling after mapping NULL batch to ''.
-- Division and location_id are still matched exactly.
SELECT division,
       LOWER(TRIM(sku)) AS normalized_sku,
       LOWER(TRIM(COALESCE(batch, ''))) AS normalized_batch,
       location_id,
       COUNT(*) AS line_count,
       SUM(quantity) AS total_quantity,
       jsonb_agg(jsonb_build_object('id', id, 'sku', sku, 'batch', batch, 'quantity', quantity) ORDER BY id) AS lines
FROM inventory_items
GROUP BY division, LOWER(TRIM(sku)), LOWER(TRIM(COALESCE(batch, ''))), location_id
HAVING COUNT(*) > 1
   AND COUNT(DISTINCT jsonb_build_array(sku, COALESCE(batch, ''))) > 1
ORDER BY division, normalized_sku, normalized_batch, location_id;

-- 2a. SKUs whose stored spellings differ only by case or surrounding spaces, within each source
-- Scoped to one division. NULL, empty and space-only values are ignored.
-- Also reports values that differ only by surrounding spaces, as LOWER/TRIM requires.
-- PostgreSQL TRIM without arguments removes ordinary spaces, not necessarily tabs or newlines.
-- Distinct values use case-sensitive C collation so case differences are counted.
-- Each source column or JSON path is checked separately.
WITH values_found AS (
  SELECT 'inventory_items.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM inventory_items t
  UNION ALL
  SELECT 'inventory_transactions.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM inventory_transactions t
  UNION ALL
  SELECT 'site_transfers.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM site_transfers t
  UNION ALL
  SELECT 'inventory_allocations.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM inventory_allocations t
  UNION ALL
  SELECT 'item_cubes.sku'::text AS source, t.division, t.sku::text AS raw_value, (t.division || '/' || t.sku) AS record_id
  FROM item_cubes t
  UNION ALL
  SELECT 'purchase_orders.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM purchase_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'receiving_orders.backorder_lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.backorder_lines) = 'array' THEN t.backorder_lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'purchase_documents.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM purchase_documents t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'customer_orders.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM customer_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'facility_transfers.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM facility_transfers t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'inventory_allocations.picks[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM inventory_allocations t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.picks) = 'array' THEN t.picks ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'receiving_orders.pallets[].cases[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'sku') = 'string' THEN (c.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'shipping_orders.pallets[].cases[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'sku') = 'string' THEN (c.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM shipping_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
)
SELECT source, division, LOWER(TRIM(raw_value)) AS normalized_value,
       COUNT(DISTINCT raw_value COLLATE "C") AS distinct_variants,
       COUNT(*) AS occurrence_count,
       jsonb_agg(DISTINCT raw_value) AS variants
FROM values_found
WHERE raw_value IS NOT NULL AND TRIM(raw_value) <> ''
GROUP BY source, division, LOWER(TRIM(raw_value))
HAVING COUNT(DISTINCT raw_value COLLATE "C") > 1
ORDER BY source, division, normalized_value;

-- 2b. Batches whose stored spellings differ only by case or surrounding spaces, within each source
-- Scoped to one division. NULL, empty and space-only values are ignored.
-- Also reports values that differ only by surrounding spaces, as LOWER/TRIM requires.
-- PostgreSQL TRIM without arguments removes ordinary spaces, not necessarily tabs or newlines.
-- Distinct values use case-sensitive C collation so case differences are counted.
-- Each source column or JSON path is checked separately.
WITH values_found AS (
  SELECT 'inventory_items.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM inventory_items t
  UNION ALL
  SELECT 'inventory_transactions.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM inventory_transactions t
  UNION ALL
  SELECT 'site_transfers.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM site_transfers t
  UNION ALL
  SELECT 'inventory_allocations.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM inventory_allocations t
  UNION ALL
  SELECT 'customer_orders.lines[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'batch') = 'string' THEN (e.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM customer_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'facility_transfers.lines[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'batch') = 'string' THEN (e.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM facility_transfers t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'receiving_orders.pallets[].cases[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'batch') = 'string' THEN (c.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'shipping_orders.pallets[].cases[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'batch') = 'string' THEN (c.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM shipping_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
)
SELECT source, division, LOWER(TRIM(raw_value)) AS normalized_value,
       COUNT(DISTINCT raw_value COLLATE "C") AS distinct_variants,
       COUNT(*) AS occurrence_count,
       jsonb_agg(DISTINCT raw_value) AS variants
FROM values_found
WHERE raw_value IS NOT NULL AND TRIM(raw_value) <> ''
GROUP BY source, division, LOWER(TRIM(raw_value))
HAVING COUNT(DISTINCT raw_value COLLATE "C") > 1
ORDER BY source, division, normalized_value;

-- 2c. PO numbers whose stored spellings differ only by case or surrounding spaces, within each source
-- Scoped to one division. NULL, empty and space-only values are ignored.
-- Also reports values that differ only by surrounding spaces, as LOWER/TRIM requires.
-- PostgreSQL TRIM without arguments removes ordinary spaces, not necessarily tabs or newlines.
-- Distinct values use case-sensitive C collation so case differences are counted.
-- Each source column or JSON path is checked separately.
-- purchase_orders.purchase_order_number, receiving_orders.po_number, purchase_documents.purchase_order_number,
-- inventory_items.po_number and zones.po_number hold PO numbers. customer_orders.order_number is a separate identifier.
WITH values_found AS (
  SELECT 'purchase_orders.purchase_order_number'::text AS source, t.division, t.purchase_order_number::text AS raw_value, t.id::text AS record_id
  FROM purchase_orders t
  UNION ALL
  SELECT 'receiving_orders.po_number'::text AS source, t.division, t.po_number::text AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  UNION ALL
  SELECT 'purchase_documents.purchase_order_number'::text AS source, t.division, t.purchase_order_number::text AS raw_value, t.id::text AS record_id
  FROM purchase_documents t
  UNION ALL
  SELECT 'inventory_items.po_number'::text AS source, t.division, t.po_number::text AS raw_value, t.id::text AS record_id
  FROM inventory_items t
  UNION ALL
  SELECT 'zones.po_number'::text AS source, t.division, t.po_number::text AS raw_value, t.id::text AS record_id
  FROM zones t
)
SELECT source, division, LOWER(TRIM(raw_value)) AS normalized_value,
       COUNT(DISTINCT raw_value COLLATE "C") AS distinct_variants,
       COUNT(*) AS occurrence_count,
       jsonb_agg(DISTINCT raw_value) AS variants
FROM values_found
WHERE raw_value IS NOT NULL AND TRIM(raw_value) <> ''
GROUP BY source, division, LOWER(TRIM(raw_value))
HAVING COUNT(DISTINCT raw_value COLLATE "C") > 1
ORDER BY source, division, normalized_value;

-- 2d. SKU, batch and PO spelling variants across all normalized sources
-- Scoped to one division. NULL, empty and space-only values are ignored.
-- Also reports values that differ only by surrounding spaces, as LOWER/TRIM requires.
-- PostgreSQL TRIM without arguments removes ordinary spaces, not necessarily tabs or newlines.
-- Distinct values use case-sensitive C collation so case differences are counted.
-- Combines sources within a division, so it also finds a variant that appears once in
-- inventory and in a different spelling in a transaction, order or document.
-- Includes historical transactions and orders.
WITH values_found AS (
  SELECT 'sku'::text AS identifier_kind, 'inventory_items.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM inventory_items t
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'inventory_transactions.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM inventory_transactions t
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'site_transfers.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM site_transfers t
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'inventory_allocations.sku'::text AS source, t.division, t.sku::text AS raw_value, t.id::text AS record_id
  FROM inventory_allocations t
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'item_cubes.sku'::text AS source, t.division, t.sku::text AS raw_value, (t.division || '/' || t.sku) AS record_id
  FROM item_cubes t
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'purchase_orders.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM purchase_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'receiving_orders.backorder_lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.backorder_lines) = 'array' THEN t.backorder_lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'purchase_documents.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM purchase_documents t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'customer_orders.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM customer_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'facility_transfers.lines[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM facility_transfers t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'inventory_allocations.picks[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM inventory_allocations t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.picks) = 'array' THEN t.picks ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'receiving_orders.pallets[].cases[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'sku') = 'string' THEN (c.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'shipping_orders.pallets[].cases[].sku'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'sku') = 'string' THEN (c.value -> 'sku') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM shipping_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'inventory_items.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM inventory_items t
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'inventory_transactions.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM inventory_transactions t
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'site_transfers.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM site_transfers t
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'inventory_allocations.batch'::text AS source, t.division, t.batch::text AS raw_value, t.id::text AS record_id
  FROM inventory_allocations t
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'customer_orders.lines[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'batch') = 'string' THEN (e.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM customer_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'facility_transfers.lines[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(e.value -> 'batch') = 'string' THEN (e.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM facility_transfers t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'receiving_orders.pallets[].cases[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'batch') = 'string' THEN (c.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'shipping_orders.pallets[].cases[].batch'::text AS source, t.division, CASE WHEN jsonb_typeof(c.value -> 'batch') = 'string' THEN (c.value -> 'batch') #>> '{}' END AS raw_value, t.id::text AS record_id
  FROM shipping_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'po'::text AS identifier_kind, 'purchase_orders.purchase_order_number'::text AS source, t.division, t.purchase_order_number::text AS raw_value, t.id::text AS record_id
  FROM purchase_orders t
  UNION ALL
  SELECT 'po'::text AS identifier_kind, 'receiving_orders.po_number'::text AS source, t.division, t.po_number::text AS raw_value, t.id::text AS record_id
  FROM receiving_orders t
  UNION ALL
  SELECT 'po'::text AS identifier_kind, 'purchase_documents.purchase_order_number'::text AS source, t.division, t.purchase_order_number::text AS raw_value, t.id::text AS record_id
  FROM purchase_documents t
  UNION ALL
  SELECT 'po'::text AS identifier_kind, 'inventory_items.po_number'::text AS source, t.division, t.po_number::text AS raw_value, t.id::text AS record_id
  FROM inventory_items t
  UNION ALL
  SELECT 'po'::text AS identifier_kind, 'zones.po_number'::text AS source, t.division, t.po_number::text AS raw_value, t.id::text AS record_id
  FROM zones t
)
SELECT identifier_kind, division, LOWER(TRIM(raw_value)) AS normalized_value,
       COUNT(DISTINCT raw_value COLLATE "C") AS distinct_variants,
       COUNT(*) AS occurrence_count,
       jsonb_agg(DISTINCT raw_value) AS variants,
       jsonb_agg(DISTINCT source) AS sources
FROM values_found
WHERE raw_value IS NOT NULL AND TRIM(raw_value) <> ''
GROUP BY identifier_kind, division, LOWER(TRIM(raw_value))
HAVING COUNT(DISTINCT raw_value COLLATE "C") > 1
ORDER BY identifier_kind, division, normalized_value;

-- 3a. Carton quantity mismatches
-- Rule: when inventory_items.cartons is a non-empty array, inventory_items.quantity must
-- equal the sum of the individual carton ->> 'quantity' values.
-- Each carton stores its own unit quantity (lib/inventory/bin-container.ts:21-24, 106-130).
-- Partial cartons are allowed, e.g. 25 units with 12 per case become 12, 12 and 1
-- (test/inventory/bin-container.test.ts:91-103). Therefore carton count * units_per_case
-- is not the required equality.
-- Empty arrays are the default for legacy/unexpanded stock (backend/db/012_bin_cartons.sql:7;
-- lib/inventory/bin-container.ts:134-147) and are listed separately in 3c.
-- Non-numeric carton quantities are excluded from the sum and reported in 3b.
-- A non-array cartons value is reported here as well.
WITH totals AS (
  SELECT i.id, i.division, i.sku, i.batch, i.location_id, i.quantity, i.cartons
  FROM inventory_items i
),
sums AS (
  SELECT i.id, i.division, i.sku, i.batch, i.location_id, i.quantity, i.cartons,
         COALESCE((
           SELECT SUM(CASE WHEN jsonb_typeof(c.value -> 'quantity') = 'number' THEN (c.value ->> 'quantity')::numeric END)
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(i.cartons) = 'array' THEN i.cartons ELSE '[]'::jsonb END) AS c(value)
         ), 0) AS carton_quantity
  FROM totals i
)
SELECT division, id AS inventory_item_id, sku, batch, location_id,
       quantity, carton_quantity, quantity - carton_quantity AS difference, cartons
FROM sums
WHERE jsonb_typeof(cartons) IS DISTINCT FROM 'array'
   OR (cartons <> '[]'::jsonb AND quantity::numeric IS DISTINCT FROM carton_quantity)
ORDER BY division, sku, id;

-- 3b. Invalid stored carton entries
-- InventoryItemSchema requires each carton to be an object with an 8-digit string
-- licensePlateNumber and a positive integer quantity (lib/inventory-schema.ts:107-109, 633-641).
-- backend/server/pg-mapper.ts:297-310 silently drops invalid entries when loading.
-- Reports a non-array cartons value once per item. Also reports numeric-string quantities,
-- which that mapper may coerce but the validation schema does not allow.
SELECT i.division, i.id AS inventory_item_id, i.sku, NULL::bigint AS carton_position,
       i.cartons AS stored_value, 'cartons is not an array' AS issue
FROM inventory_items i
WHERE jsonb_typeof(i.cartons) IS DISTINCT FROM 'array'
UNION ALL
SELECT i.division, i.id, i.sku, c.n, c.value, 'invalid carton entry'
FROM inventory_items i
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i.cartons) = 'array' THEN i.cartons ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
WHERE jsonb_typeof(c.value) IS DISTINCT FROM 'object'
   OR jsonb_typeof(c.value -> 'licensePlateNumber') IS DISTINCT FROM 'string'
   OR (c.value ->> 'licensePlateNumber') !~ '^[0-9]{8}$'
   OR jsonb_typeof(c.value -> 'quantity') IS DISTINCT FROM 'number'
   OR (CASE WHEN jsonb_typeof(c.value -> 'quantity') = 'number'
            THEN (c.value ->> 'quantity')::numeric <= 0
                 OR (c.value ->> 'quantity')::numeric <> TRUNC((c.value ->> 'quantity')::numeric)
            ELSE FALSE END)
ORDER BY division, sku, inventory_item_id, carton_position;

-- 3c. Informational: positive stock with no stored cartons
-- Not necessarily an error. Empty carton arrays are materialized later when needed
-- (lib/inventory/bin-container.ts:134-147). Separate from 3a to avoid flagging legacy stock.
SELECT i.division, i.id AS inventory_item_id, i.sku, i.batch, i.location_id,
       i.quantity, i.license_plate_number
FROM inventory_items i
WHERE i.quantity > 0 AND i.cartons = '[]'::jsonb
ORDER BY i.division, i.sku, i.id;

-- 4a. Orphaned location and inventory item references in table columns
-- Optional NULL references are ignored; a missing required reference is reported.
-- license_plates.location_id may be NULL when the plate is on a trailer
-- (backend/db/010_location_nomenclature.sql:90-96).
-- Transactions, site transfers and allocations have several references without declared foreign keys.
-- A historical transaction pointing to a deleted inventory item is treated as a warning by
-- backend/db/harness/validate-snapshot.ts:221-233; it is still returned and labelled here.
-- inventory_transactions.reference_id refers to a location when reference_type = 'location'
-- (lib/inventory/logged-actions.ts:385).
WITH orphaned AS (
  SELECT 'inventory_items.location_id'::text AS reference, t.id::text AS record_id, t.division,
         t.location_id::text AS referenced_id, 'locations'::text AS expected_parent,
         'inventory or location relationship'::text AS context
  FROM inventory_items t
  WHERE NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.location_id)
  UNION ALL
  SELECT 'inventory_transactions.location_id'::text AS reference, t.id::text AS record_id, t.division,
         t.location_id::text AS referenced_id, 'locations'::text AS expected_parent,
         'historical transaction'::text AS context
  FROM inventory_transactions t
  WHERE t.location_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.location_id)
  UNION ALL
  SELECT 'inventory_transactions.destination_location_id'::text AS reference, t.id::text AS record_id, t.division,
         t.destination_location_id::text AS referenced_id, 'locations'::text AS expected_parent,
         'historical transaction'::text AS context
  FROM inventory_transactions t
  WHERE t.destination_location_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.destination_location_id)
  UNION ALL
  SELECT 'inventory_transactions.inventory_item_id'::text AS reference, t.id::text AS record_id, t.division,
         t.inventory_item_id::text AS referenced_id, 'inventory_items'::text AS expected_parent,
         'historical transaction'::text AS context
  FROM inventory_transactions t
  WHERE t.inventory_item_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM inventory_items parent WHERE parent.id = t.inventory_item_id)
  UNION ALL
  SELECT 'license_plates.location_id'::text AS reference, t.id::text AS record_id, t.division,
         t.location_id::text AS referenced_id, 'locations'::text AS expected_parent,
         'inventory or location relationship'::text AS context
  FROM license_plates t
  WHERE t.location_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.location_id)
  UNION ALL
  SELECT 'site_transfers.source_location_id'::text AS reference, t.id::text AS record_id, t.division,
         t.source_location_id::text AS referenced_id, 'locations'::text AS expected_parent,
         'inventory or location relationship'::text AS context
  FROM site_transfers t
  WHERE NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.source_location_id)
  UNION ALL
  SELECT 'site_transfers.destination_location_id'::text AS reference, t.id::text AS record_id, t.division,
         t.destination_location_id::text AS referenced_id, 'locations'::text AS expected_parent,
         'inventory or location relationship'::text AS context
  FROM site_transfers t
  WHERE NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.destination_location_id)
  UNION ALL
  SELECT 'inventory_allocations.location_id'::text AS reference, t.id::text AS record_id, t.division,
         t.location_id::text AS referenced_id, 'locations'::text AS expected_parent,
         'allocation: ' || COALESCE(t.status, '<null>')::text AS context
  FROM inventory_allocations t
  WHERE NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.location_id)
  UNION ALL
  SELECT 'inventory_allocations.inventory_item_id'::text AS reference, t.id::text AS record_id, t.division,
         t.inventory_item_id::text AS referenced_id, 'inventory_items'::text AS expected_parent,
         'allocation: ' || COALESCE(t.status, '<null>')::text AS context
  FROM inventory_allocations t
  WHERE t.inventory_item_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM inventory_items parent WHERE parent.id = t.inventory_item_id)
  UNION ALL
  SELECT 'inventory_transactions.reference_id (reference_type=location)'::text, t.id::text, t.division,
         t.reference_id::text, 'locations'::text, 'historical transaction'::text
  FROM inventory_transactions t
  WHERE t.reference_type = 'location' AND t.reference_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.reference_id)
)
SELECT * FROM orphaned
ORDER BY reference, division, record_id;

-- 4e. Orphan transaction references
-- inventory_transactions intentionally has no foreign keys on inventory_item_id,
-- location_id, or destination_location_id, because historical rows can name deleted
-- entities and the append-only triggers cannot null those columns. This check still
-- flags a reference that matches no live row, including a random id.
SELECT
  t.id::text AS record_id,
  t.division,
  t.inventory_item_id::text AS inventory_item_id,
  t.location_id::text AS location_id,
  t.destination_location_id::text AS destination_location_id,
  'orphan-reference'::text AS flag
FROM inventory_transactions t
WHERE (
    t.inventory_item_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM inventory_items parent WHERE parent.id = t.inventory_item_id)
  )
  OR (
    t.location_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.location_id)
  )
  OR (
    t.destination_location_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM locations parent WHERE parent.id = t.destination_location_id)
  )
ORDER BY t.division, t.id;

-- 4b. Orphaned location and inventory item references stored in JSONB
-- JSON definitions: lib/inventory-schema.ts:141 (case putaway location), 1331-1342
-- (customer order lines), 1420-1429 (allocation picks), 1560-1585 (facility transfer lines).
-- Missing/null JSON references are skipped; other values without a matching parent are reported,
-- including malformed values. Comparison is text, so malformed JSON cannot cause a UUID cast error.
-- Historical orders and transfers may retain references to removed items; review before changing data.
-- customer_orders.print_batch.documents[].itemId points to a customer order line
-- (lib/orders/release.ts:108-111), so it is not checked against inventory_items.
WITH refs AS (
  SELECT 'receiving_orders.pallets[].cases[].putawayLocationId'::text AS reference, t.id::text AS record_id,
         t.division, c.value ->> 'putawayLocationId' AS referenced_id, 'locations'::text AS expected_parent,
         'pallet ' || p.n || ', case ' || c.n AS json_location
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'shipping_orders.pallets[].cases[].putawayLocationId'::text AS reference, t.id::text AS record_id,
         t.division, c.value ->> 'putawayLocationId' AS referenced_id, 'locations'::text AS expected_parent,
         'pallet ' || p.n || ', case ' || c.n AS json_location
  FROM shipping_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  UNION ALL
  SELECT 'customer_orders.lines[].locationId'::text AS reference, t.id::text AS record_id,
         t.division, e.value ->> 'locationId' AS referenced_id, 'locations'::text AS expected_parent,
         'lines ' || e.n AS json_location
  FROM customer_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'customer_orders.lines[].inventoryItemId'::text AS reference, t.id::text AS record_id,
         t.division, e.value ->> 'inventoryItemId' AS referenced_id, 'inventory_items'::text AS expected_parent,
         'lines ' || e.n AS json_location
  FROM customer_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'inventory_allocations.picks[].pickLocationId'::text AS reference, t.id::text AS record_id,
         t.division, e.value ->> 'pickLocationId' AS referenced_id, 'locations'::text AS expected_parent,
         'picks ' || e.n AS json_location
  FROM inventory_allocations t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.picks) = 'array' THEN t.picks ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'facility_transfers.lines[].inventoryItemId'::text AS reference, t.id::text AS record_id,
         t.division, e.value ->> 'inventoryItemId' AS referenced_id, 'inventory_items'::text AS expected_parent,
         'lines ' || e.n AS json_location
  FROM facility_transfers t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'facility_transfers.lines[].sourceLocationId'::text AS reference, t.id::text AS record_id,
         t.division, e.value ->> 'sourceLocationId' AS referenced_id, 'locations'::text AS expected_parent,
         'lines ' || e.n AS json_location
  FROM facility_transfers t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'facility_transfers.lines[].routes[].locationId'::text AS reference, t.id::text AS record_id,
         t.division, r.value ->> 'locationId' AS referenced_id, 'locations'::text AS expected_parent,
         'line ' || e.n || ', route ' || r.n AS json_location
  FROM facility_transfers t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.value -> 'routes') = 'array' THEN e.value -> 'routes' ELSE '[]'::jsonb END) WITH ORDINALITY AS r(value, n)
),
loc_ids AS (SELECT LOWER(id::text) AS id FROM locations),
item_ids AS (SELECT LOWER(id::text) AS id FROM inventory_items)
SELECT r.*
FROM refs r
WHERE r.referenced_id IS NOT NULL
  AND (
  (r.expected_parent = 'locations' AND NOT EXISTS (
     SELECT 1 FROM loc_ids parent WHERE parent.id = LOWER(r.referenced_id)))
  OR
  (r.expected_parent = 'inventory_items' AND NOT EXISTS (
     SELECT 1 FROM item_ids parent WHERE parent.id = LOWER(r.referenced_id)))
  )
ORDER BY r.reference, r.division, r.record_id;

-- 4c. Supplementary: inventory locations in a different division
-- The location exists, but its division differs from the inventory line's division.
-- This is separate from a missing parent (backend/db/harness/validate-snapshot.ts:205-211).
SELECT i.id AS inventory_item_id, i.sku, i.division AS item_division,
       i.location_id, l.division AS location_division
FROM inventory_items i
JOIN locations l ON l.id = i.location_id
WHERE i.division IS DISTINCT FROM l.division
ORDER BY i.division, i.sku, i.id;

-- 4d. Supplementary: orphaned warehouse hierarchy, site and container references
-- Checks supporting references. Optional NULLs are ignored; missing required references are reported.
-- Sources: backend/db/schema.sql:20-40, backend/db/010_location_nomenclature.sql,
-- backend/db/014_site_databases.sql, backend/db/019_facility_transfers.sql,
-- backend/db/020_inventory_zone.sql.
WITH refs AS (
  SELECT 'locations.room_id'::text AS reference, t.id::text AS record_id, t.division,
         t.room_id::text AS referenced_id, 'rooms'::text AS expected_parent
  FROM locations t
  WHERE NOT EXISTS (SELECT 1 FROM rooms parent WHERE parent.id = t.room_id)
  UNION ALL
  SELECT 'locations.bay_id'::text AS reference, t.id::text AS record_id, t.division,
         t.bay_id::text AS referenced_id, 'bays'::text AS expected_parent
  FROM locations t
  WHERE t.bay_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bays parent WHERE parent.id = t.bay_id)
  UNION ALL
  SELECT 'locations.site_id'::text AS reference, t.id::text AS record_id, t.division,
         t.site_id::text AS referenced_id, 'sites'::text AS expected_parent
  FROM locations t
  WHERE t.site_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sites parent WHERE parent.id = t.site_id)
  UNION ALL
  SELECT 'inventory_items.zone_id'::text AS reference, t.id::text AS record_id, t.division,
         t.zone_id::text AS referenced_id, 'zones'::text AS expected_parent
  FROM inventory_items t
  WHERE t.zone_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM zones parent WHERE parent.id = t.zone_id)
  UNION ALL
  SELECT 'inventory_items.license_plate_id'::text AS reference, t.id::text AS record_id, t.division,
         t.license_plate_id::text AS referenced_id, 'license_plates'::text AS expected_parent
  FROM inventory_items t
  WHERE t.license_plate_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM license_plates parent WHERE parent.id = t.license_plate_id)
  UNION ALL
  SELECT 'inventory_items.container_id'::text AS reference, t.id::text AS record_id, t.division,
         t.container_id::text AS referenced_id, 'containers'::text AS expected_parent
  FROM inventory_items t
  WHERE t.container_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM containers parent WHERE parent.id = t.container_id)
  UNION ALL
  SELECT 'buildings.site_id'::text AS reference, t.id::text AS record_id, t.division,
         t.site_id::text AS referenced_id, 'sites'::text AS expected_parent
  FROM buildings t
  WHERE NOT EXISTS (SELECT 1 FROM sites parent WHERE parent.id = t.site_id)
  UNION ALL
  SELECT 'buildings.room_id'::text AS reference, t.id::text AS record_id, t.division,
         t.room_id::text AS referenced_id, 'rooms'::text AS expected_parent
  FROM buildings t
  WHERE NOT EXISTS (SELECT 1 FROM rooms parent WHERE parent.id = t.room_id)
  UNION ALL
  SELECT 'zones.building_id'::text AS reference, t.id::text AS record_id, t.division,
         t.building_id::text AS referenced_id, 'buildings'::text AS expected_parent
  FROM zones t
  WHERE NOT EXISTS (SELECT 1 FROM buildings parent WHERE parent.id = t.building_id)
  UNION ALL
  SELECT 'aisles.zone_id'::text AS reference, t.id::text AS record_id, t.division,
         t.zone_id::text AS referenced_id, 'zones'::text AS expected_parent
  FROM aisles t
  WHERE NOT EXISTS (SELECT 1 FROM zones parent WHERE parent.id = t.zone_id)
  UNION ALL
  SELECT 'bays.aisle_id'::text AS reference, t.id::text AS record_id, t.division,
         t.aisle_id::text AS referenced_id, 'aisles'::text AS expected_parent
  FROM bays t
  WHERE NOT EXISTS (SELECT 1 FROM aisles parent WHERE parent.id = t.aisle_id)
  UNION ALL
  SELECT 'trailers.site_id'::text AS reference, t.id::text AS record_id, t.division,
         t.site_id::text AS referenced_id, 'sites'::text AS expected_parent
  FROM trailers t
  WHERE NOT EXISTS (SELECT 1 FROM sites parent WHERE parent.id = t.site_id)
  UNION ALL
  SELECT 'license_plates.trailer_id'::text AS reference, t.id::text AS record_id, t.division,
         t.trailer_id::text AS referenced_id, 'trailers'::text AS expected_parent
  FROM license_plates t
  WHERE t.trailer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM trailers parent WHERE parent.id = t.trailer_id)
  UNION ALL
  SELECT 'containers.license_plate_id'::text AS reference, t.id::text AS record_id, t.division,
         t.license_plate_id::text AS referenced_id, 'license_plates'::text AS expected_parent
  FROM containers t
  WHERE NOT EXISTS (SELECT 1 FROM license_plates parent WHERE parent.id = t.license_plate_id)
  UNION ALL
  SELECT 'site_transfers.source_site_id'::text AS reference, t.id::text AS record_id, t.division,
         t.source_site_id::text AS referenced_id, 'sites'::text AS expected_parent
  FROM site_transfers t
  WHERE NOT EXISTS (SELECT 1 FROM sites parent WHERE parent.id = t.source_site_id)
  UNION ALL
  SELECT 'site_transfers.destination_site_id'::text AS reference, t.id::text AS record_id, t.division,
         t.destination_site_id::text AS referenced_id, 'sites'::text AS expected_parent
  FROM site_transfers t
  WHERE NOT EXISTS (SELECT 1 FROM sites parent WHERE parent.id = t.destination_site_id)
  UNION ALL
  SELECT 'facility_transfers.source_site_id'::text AS reference, t.id::text AS record_id, t.division,
         t.source_site_id::text AS referenced_id, 'sites'::text AS expected_parent
  FROM facility_transfers t
  WHERE NOT EXISTS (SELECT 1 FROM sites parent WHERE parent.id = t.source_site_id)
  UNION ALL
  SELECT 'facility_transfers.destination_site_id'::text AS reference, t.id::text AS record_id, t.division,
         t.destination_site_id::text AS referenced_id, 'sites'::text AS expected_parent
  FROM facility_transfers t
  WHERE NOT EXISTS (SELECT 1 FROM sites parent WHERE parent.id = t.destination_site_id)
)
SELECT * FROM refs
ORDER BY reference, division, record_id;

-- 5a. Invalid order, allocation and transfer statuses
-- Exact, case-sensitive comparison. Only explicitly nullable fields allow NULL.
-- receiving_orders.status: draft, in-progress, received, completed, cancelled. Source: lib/inventory-schema.ts:226-232
-- shipping_orders.status: draft, picking, packed, shipped, cancelled. Source: lib/inventory-schema.ts:516-522
-- customer_orders.status: picking, fulfilled, cancelled. Source: backend/db/schema.sql:210
-- purchase_orders.expectation_status: expected, in-transit, cancelled (or NULL). Source: backend/db/schema.sql:144-147
-- trailers.status: expected, arrived, departed. Source: backend/db/010_location_nomenclature.sql:82
-- site_transfers.status: ordered, completed, cancelled. Source: backend/db/014_site_databases.sql:63
-- facility_transfers.status: in-transit, partial, received. Source: backend/db/019_facility_transfers.sql:20
-- inventory_allocations.status: open, released, completed. Source: backend/db/021_inventory_allocations.sql:24
WITH invalid AS (
  SELECT 'receiving_orders.status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.status::text AS stored_value
  FROM receiving_orders t
  WHERE (t.status IS NULL OR t.status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled'))
  UNION ALL
  SELECT 'shipping_orders.status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.status::text AS stored_value
  FROM shipping_orders t
  WHERE (t.status IS NULL OR t.status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled'))
  UNION ALL
  SELECT 'customer_orders.status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.status::text AS stored_value
  FROM customer_orders t
  WHERE (t.status IS NULL OR t.status NOT IN ('picking', 'fulfilled', 'cancelled'))
  UNION ALL
  SELECT 'purchase_orders.expectation_status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.expectation_status::text AS stored_value
  FROM purchase_orders t
  WHERE t.expectation_status IS NOT NULL AND (t.expectation_status IS NULL OR t.expectation_status NOT IN ('expected', 'in-transit', 'cancelled'))
  UNION ALL
  SELECT 'trailers.status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.status::text AS stored_value
  FROM trailers t
  WHERE (t.status IS NULL OR t.status NOT IN ('expected', 'arrived', 'departed'))
  UNION ALL
  SELECT 'site_transfers.status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.status::text AS stored_value
  FROM site_transfers t
  WHERE (t.status IS NULL OR t.status NOT IN ('ordered', 'completed', 'cancelled'))
  UNION ALL
  SELECT 'facility_transfers.status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.status::text AS stored_value
  FROM facility_transfers t
  WHERE (t.status IS NULL OR t.status NOT IN ('in-transit', 'partial', 'received'))
  UNION ALL
  SELECT 'inventory_allocations.status'::text AS field, t.id::text AS record_id, t.division AS division,
         t.status::text AS stored_value
  FROM inventory_allocations t
  WHERE (t.status IS NULL OR t.status NOT IN ('open', 'released', 'completed'))
)
SELECT * FROM invalid
ORDER BY field, division, record_id, stored_value;

-- 5b. Unknown inventory transaction types
-- Exact, case-sensitive comparison. Only explicitly nullable fields allow NULL.
-- inventory_transactions.type: receiving, receiving-direct, partial-pallet, reopen-receiving, allocation, allocation-release, putaway, move, shipping, pick, cube, zone, zone-locations, location-capacity, overage, shortage, damage, import, site-transfer, transfer-outbound, transfer-inbound, inbound-po-cancel, dock-freight-delete, check-in. Source: lib/inventory-schema.ts:656-681, INVENTORY_TRANSACTION_TYPES
-- The database has no CHECK constraint on this column.
-- lib/inventory-schema.ts:684-695 preserves older types outside the known list when reading.
-- Returned rows therefore include legacy types as well as genuinely invalid values; review them.
WITH invalid AS (
  SELECT 'inventory_transactions.type'::text AS field, t.id::text AS record_id, t.division AS division,
         t.type::text AS stored_value
  FROM inventory_transactions t
  WHERE (t.type IS NULL OR t.type NOT IN ('receiving', 'receiving-direct', 'partial-pallet', 'reopen-receiving', 'allocation', 'allocation-release', 'putaway', 'move', 'shipping', 'pick', 'cube', 'zone', 'zone-locations', 'location-capacity', 'overage', 'shortage', 'damage', 'import', 'site-transfer', 'transfer-outbound', 'transfer-inbound', 'inbound-po-cancel', 'dock-freight-delete', 'check-in'))
)
SELECT * FROM invalid
ORDER BY field, division, record_id, stored_value;

-- 5c. Invalid type, kind, category and role values
-- Exact, case-sensitive comparison. Only explicitly nullable fields allow NULL.
-- inventory_items.connection_type: LC, SC, ST, FC, MPO, MTP, Other (or NULL). Source: lib/inventory-schema.ts:70-78, 98-103
-- receiving_orders.intake: dock, expected (or NULL). Source: backend/db/schema.sql:166
-- purchase_orders.source: coordinator, receipt (or NULL). Source: backend/db/schema.sql:151
-- inventory_allocations.kind: pick, slot. Source: backend/db/021_inventory_allocations.sql:23
-- locations.storage_class: pallet, rack, staging, hold. Source: backend/db/schema.sql:33-34
-- locations.slot_kind: pick, overhead (or NULL). Source: backend/db/010_location_nomenclature.sql:119-133
-- zones.cube_size: small, medium, large, pallet. Source: backend/db/010_location_nomenclature.sql:46
-- zones.inbound_velocity: fast, medium, slow. Source: backend/db/010_location_nomenclature.sql:47
-- zones.outbound_velocity: fast, medium, slow. Source: backend/db/010_location_nomenclature.sql:48
-- photos.owner_type: receiving-order, shipping-order, adjustment. Source: lib/inventory-schema.ts:725-729
-- photos.document_kind: freight-proof, manifest, load-sheet, pack-slip, proof-of-delivery. Source: lib/inventory-schema.ts:732-738
-- photos.mime_type: image/jpeg, image/png, image/webp. Source: lib/inventory-schema.ts:742-746
-- purchase_documents.kind: purchase-order, invoice. Source: backend/db/schema.sql:240
-- purchase_documents.recognition_source: composio, embedded-text. Source: backend/db/schema.sql:245
-- purchase_documents.mime_type: application/pdf. Source: lib/inventory-schema.ts:1514
-- license_plate_registry.owner_kind: inventory, check-in, check-out, hierarchy. Source: backend/db/011_license_plate_numbers.sql:29
-- users.role: user, associate, manager, coordinator, threepl, project-manager, product-developer, logistics-coordinator, it-admin, superintendent, driver, security-associate, security-manager. Source: backend/db/014_site_databases.sql:88-103
-- Not checked: zones.item_type is free non-empty text (lib/inventory-schema.ts:878-889).
-- inventory_items itself has no status or general type column.
WITH invalid AS (
  SELECT 'inventory_items.connection_type'::text AS field, t.id::text AS record_id, t.division AS division,
         t.connection_type::text AS stored_value
  FROM inventory_items t
  WHERE t.connection_type IS NOT NULL AND (t.connection_type IS NULL OR t.connection_type NOT IN ('LC', 'SC', 'ST', 'FC', 'MPO', 'MTP', 'Other'))
  UNION ALL
  SELECT 'receiving_orders.intake'::text AS field, t.id::text AS record_id, t.division AS division,
         t.intake::text AS stored_value
  FROM receiving_orders t
  WHERE t.intake IS NOT NULL AND (t.intake IS NULL OR t.intake NOT IN ('dock', 'expected'))
  UNION ALL
  SELECT 'purchase_orders.source'::text AS field, t.id::text AS record_id, t.division AS division,
         t.source::text AS stored_value
  FROM purchase_orders t
  WHERE t.source IS NOT NULL AND (t.source IS NULL OR t.source NOT IN ('coordinator', 'receipt'))
  UNION ALL
  SELECT 'inventory_allocations.kind'::text AS field, t.id::text AS record_id, t.division AS division,
         t.kind::text AS stored_value
  FROM inventory_allocations t
  WHERE (t.kind IS NULL OR t.kind NOT IN ('pick', 'slot'))
  UNION ALL
  SELECT 'locations.storage_class'::text AS field, t.id::text AS record_id, t.division AS division,
         t.storage_class::text AS stored_value
  FROM locations t
  WHERE (t.storage_class IS NULL OR t.storage_class NOT IN ('pallet', 'rack', 'staging', 'hold'))
  UNION ALL
  SELECT 'locations.slot_kind'::text AS field, t.id::text AS record_id, t.division AS division,
         t.slot_kind::text AS stored_value
  FROM locations t
  WHERE t.slot_kind IS NOT NULL AND (t.slot_kind IS NULL OR t.slot_kind NOT IN ('pick', 'overhead'))
  UNION ALL
  SELECT 'zones.cube_size'::text AS field, t.id::text AS record_id, t.division AS division,
         t.cube_size::text AS stored_value
  FROM zones t
  WHERE (t.cube_size IS NULL OR t.cube_size NOT IN ('small', 'medium', 'large', 'pallet'))
  UNION ALL
  SELECT 'zones.inbound_velocity'::text AS field, t.id::text AS record_id, t.division AS division,
         t.inbound_velocity::text AS stored_value
  FROM zones t
  WHERE (t.inbound_velocity IS NULL OR t.inbound_velocity NOT IN ('fast', 'medium', 'slow'))
  UNION ALL
  SELECT 'zones.outbound_velocity'::text AS field, t.id::text AS record_id, t.division AS division,
         t.outbound_velocity::text AS stored_value
  FROM zones t
  WHERE (t.outbound_velocity IS NULL OR t.outbound_velocity NOT IN ('fast', 'medium', 'slow'))
  UNION ALL
  SELECT 'photos.owner_type'::text AS field, t.id::text AS record_id, t.division AS division,
         t.owner_type::text AS stored_value
  FROM photos t
  WHERE (t.owner_type IS NULL OR t.owner_type NOT IN ('receiving-order', 'shipping-order', 'adjustment'))
  UNION ALL
  SELECT 'photos.document_kind'::text AS field, t.id::text AS record_id, t.division AS division,
         t.document_kind::text AS stored_value
  FROM photos t
  WHERE (t.document_kind IS NULL OR t.document_kind NOT IN ('freight-proof', 'manifest', 'load-sheet', 'pack-slip', 'proof-of-delivery'))
  UNION ALL
  SELECT 'photos.mime_type'::text AS field, t.id::text AS record_id, t.division AS division,
         t.mime_type::text AS stored_value
  FROM photos t
  WHERE (t.mime_type IS NULL OR t.mime_type NOT IN ('image/jpeg', 'image/png', 'image/webp'))
  UNION ALL
  SELECT 'purchase_documents.kind'::text AS field, t.id::text AS record_id, t.division AS division,
         t.kind::text AS stored_value
  FROM purchase_documents t
  WHERE (t.kind IS NULL OR t.kind NOT IN ('purchase-order', 'invoice'))
  UNION ALL
  SELECT 'purchase_documents.recognition_source'::text AS field, t.id::text AS record_id, t.division AS division,
         t.recognition_source::text AS stored_value
  FROM purchase_documents t
  WHERE (t.recognition_source IS NULL OR t.recognition_source NOT IN ('composio', 'embedded-text'))
  UNION ALL
  SELECT 'purchase_documents.mime_type'::text AS field, t.id::text AS record_id, t.division AS division,
         t.mime_type::text AS stored_value
  FROM purchase_documents t
  WHERE (t.mime_type IS NULL OR t.mime_type NOT IN ('application/pdf'))
  UNION ALL
  SELECT 'license_plate_registry.owner_kind'::text AS field, t.number AS record_id, NULL::text AS division,
         t.owner_kind::text AS stored_value
  FROM license_plate_registry t
  WHERE (t.owner_kind IS NULL OR t.owner_kind NOT IN ('inventory', 'check-in', 'check-out', 'hierarchy'))
  UNION ALL
  SELECT 'users.role'::text AS field, t.id::text AS record_id, t.division AS division,
         t.role::text AS stored_value
  FROM users t
  WHERE (t.role IS NULL OR t.role NOT IN ('user', 'associate', 'manager', 'coordinator', 'threepl', 'project-manager', 'product-developer', 'logistics-coordinator', 'it-admin', 'superintendent', 'driver', 'security-associate', 'security-manager'))
)
SELECT * FROM invalid
ORDER BY field, division, record_id, stored_value;

-- 5d. Supplementary: unrecognized transaction reference types
-- Exact, case-sensitive comparison. Only explicitly nullable fields allow NULL.
-- inventory_transactions.reference_type: receiving-order, shipping-order, customer-order, spreadsheet-import, adjustment, inventory-move, allocation, site-transfer, purchase-order, item-cube, location, facility-transfer, zone, dock-freight-delete (or NULL). Source: values written by application code (see below)
-- This column has no closed enum. The schema accepts generic labels (lib/inventory-schema.ts:712-716).
-- Writers: backend/server/inventory-service.ts:1529, 1723, 1817, 2169, 2301, 2372, 2456;
-- lib/allocation/persist.ts:87; lib/sites/transfer.ts:94; lib/inbound/entry.ts:126, 194, 322;
-- lib/inventory/logged-actions.ts:358, 385; lib/transfers/facility.ts:78;
-- lib/locations/zoning.ts:351. A returned value may be a legacy label.
WITH invalid AS (
  SELECT 'inventory_transactions.reference_type'::text AS field, t.id::text AS record_id, t.division AS division,
         t.reference_type::text AS stored_value
  FROM inventory_transactions t
  WHERE t.reference_type IS NOT NULL AND (t.reference_type IS NULL OR t.reference_type NOT IN ('receiving-order', 'shipping-order', 'customer-order', 'spreadsheet-import', 'adjustment', 'inventory-move', 'allocation', 'site-transfer', 'purchase-order', 'item-cube', 'location', 'facility-transfer', 'zone', 'dock-freight-delete'))
)
SELECT * FROM invalid
ORDER BY field, division, record_id, stored_value;

-- 5e. Invalid division values
-- Exact, case-sensitive comparison. Only explicitly nullable fields allow NULL.
-- divisions.id: hyperscale, security. Source: backend/db/schema.sql:10
-- rooms.division: hyperscale, security. Source: backend/db/schema.sql and numbered migrations; lib/inventory-schema.ts:67
-- locations.division: hyperscale, security. Source: same division set
-- users.division: hyperscale, security. Source: same division set
-- inventory_items.division: hyperscale, security. Source: same division set
-- inventory_transactions.division: hyperscale, security. Source: same division set
-- photos.division: hyperscale, security. Source: same division set
-- purchase_orders.division: hyperscale, security. Source: same division set
-- receiving_orders.division: hyperscale, security. Source: same division set
-- shipping_orders.division: hyperscale, security. Source: same division set
-- customer_orders.division: hyperscale, security. Source: same division set
-- item_cubes.division: hyperscale, security. Source: same division set
-- purchase_documents.division: hyperscale, security. Source: same division set
-- sites.division: hyperscale, security. Source: same division set
-- buildings.division: hyperscale, security. Source: same division set
-- zones.division: hyperscale, security. Source: same division set
-- aisles.division: hyperscale, security. Source: same division set
-- bays.division: hyperscale, security. Source: same division set
-- trailers.division: hyperscale, security. Source: same division set
-- license_plates.division: hyperscale, security. Source: same division set
-- containers.division: hyperscale, security. Source: same division set
-- site_databases.division: hyperscale, security. Source: same division set
-- site_transfers.division: hyperscale, security. Source: same division set
-- facility_transfers.division: hyperscale, security. Source: same division set
-- inventory_allocations.division: hyperscale, security. Source: same division set
-- A migration could leave older tables without the current constraint because
-- CREATE TABLE IF NOT EXISTS does not rewrite existing tables (backend/db/015_site_transfer_columns.sql:1-3).
WITH invalid AS (
  SELECT 'divisions.id'::text AS field, t.id::text AS record_id, t.id AS division,
         t.id::text AS stored_value
  FROM divisions t
  WHERE (t.id IS NULL OR t.id NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'rooms.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM rooms t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'locations.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM locations t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'users.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM users t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'inventory_items.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM inventory_items t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'inventory_transactions.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM inventory_transactions t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'photos.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM photos t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'purchase_orders.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM purchase_orders t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'receiving_orders.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM receiving_orders t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'shipping_orders.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM shipping_orders t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'customer_orders.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM customer_orders t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'item_cubes.division'::text AS field, (t.division || '/' || t.sku) AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM item_cubes t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'purchase_documents.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM purchase_documents t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'sites.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM sites t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'buildings.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM buildings t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'zones.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM zones t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'aisles.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM aisles t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'bays.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM bays t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'trailers.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM trailers t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'license_plates.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM license_plates t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'containers.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM containers t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'site_databases.division'::text AS field, t.database_name AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM site_databases t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'site_transfers.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM site_transfers t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'facility_transfers.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM facility_transfers t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
  UNION ALL
  SELECT 'inventory_allocations.division'::text AS field, t.id::text AS record_id, t.division AS division,
         t.division::text AS stored_value
  FROM inventory_allocations t
  WHERE (t.division IS NULL OR t.division NOT IN ('hyperscale', 'security'))
)
SELECT * FROM invalid
ORDER BY field, division, record_id, stored_value;

-- 5f. Supplementary: invalid statuses and types inside JSONB
-- receiving_orders.pallets[].cubeRoute: pallet, rack. Source: lib/inventory-schema.ts:198
-- shipping_orders.pallets[].cubeRoute: pallet, rack. Source: lib/inventory-schema.ts:198
-- customer_orders.print_batch.status: dispatched, printed. Source: lib/inventory-schema.ts:1367
-- customer_orders.print_batch.documents[].kind: item-label, pack-slip, loading-sheet. Source: lib/inventory-schema.ts:1346-1361
-- customer_orders.pick_request.status: open, completed, cancelled. Source: lib/inventory-schema.ts:1377-1381
-- shipping_orders.delivery.scans[].match: pallet, case. Source: lib/inventory-schema.ts:534
-- cubeRoute may be absent or NULL because it has a default and is nullable.
WITH invalid AS (
  SELECT 'receiving_orders.pallets[].cubeRoute'::text AS field, t.id::text AS record_id, t.division,
         ((e.value -> 'cubeRoute') #>> '{}') AS stored_value
  FROM receiving_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  WHERE NOT COALESCE((
    (e.value -> 'cubeRoute') IS NULL OR jsonb_typeof(e.value -> 'cubeRoute') = 'null' OR 
    (jsonb_typeof(e.value -> 'cubeRoute') = 'string' AND ((e.value -> 'cubeRoute') #>> '{}') IN ('pallet', 'rack'))
  ), FALSE)
  UNION ALL
  SELECT 'shipping_orders.pallets[].cubeRoute'::text AS field, t.id::text AS record_id, t.division,
         ((e.value -> 'cubeRoute') #>> '{}') AS stored_value
  FROM shipping_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  WHERE NOT COALESCE((
    (e.value -> 'cubeRoute') IS NULL OR jsonb_typeof(e.value -> 'cubeRoute') = 'null' OR 
    (jsonb_typeof(e.value -> 'cubeRoute') = 'string' AND ((e.value -> 'cubeRoute') #>> '{}') IN ('pallet', 'rack'))
  ), FALSE)
  UNION ALL
  SELECT 'customer_orders.print_batch.status'::text AS field, t.id::text AS record_id, t.division,
         ((t.print_batch -> 'status') #>> '{}') AS stored_value
  FROM customer_orders t
  WHERE NOT COALESCE((
    
    (jsonb_typeof(t.print_batch -> 'status') = 'string' AND ((t.print_batch -> 'status') #>> '{}') IN ('dispatched', 'printed'))
  ), FALSE)
  UNION ALL
  SELECT 'customer_orders.print_batch.documents[].kind'::text AS field, t.id::text AS record_id, t.division,
         ((e.value -> 'kind') #>> '{}') AS stored_value
  FROM customer_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.print_batch -> 'documents') = 'array' THEN t.print_batch -> 'documents' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  WHERE NOT COALESCE((
    
    (jsonb_typeof(e.value -> 'kind') = 'string' AND ((e.value -> 'kind') #>> '{}') IN ('item-label', 'pack-slip', 'loading-sheet'))
  ), FALSE)
  UNION ALL
  SELECT 'customer_orders.pick_request.status'::text AS field, t.id::text AS record_id, t.division,
         ((t.pick_request -> 'status') #>> '{}') AS stored_value
  FROM customer_orders t
  WHERE NOT COALESCE((
    
    (jsonb_typeof(t.pick_request -> 'status') = 'string' AND ((t.pick_request -> 'status') #>> '{}') IN ('open', 'completed', 'cancelled'))
  ), FALSE)
  UNION ALL
  SELECT 'shipping_orders.delivery.scans[].match'::text AS field, t.id::text AS record_id, t.division,
         ((e.value -> 'match') #>> '{}') AS stored_value
  FROM shipping_orders t
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.delivery -> 'scans') = 'array' THEN t.delivery -> 'scans' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  WHERE NOT COALESCE((
    
    (jsonb_typeof(e.value -> 'match') = 'string' AND ((e.value -> 'match') #>> '{}') IN ('pallet', 'case'))
  ), FALSE)
)
SELECT * FROM invalid
ORDER BY field, division, record_id;

-- 6a. Site payload inventory: exact duplicate stock lines
-- Reads site_databases.payload -> inventoryItems, which overrides normalized inventory
-- when any site_databases rows exist. Different item IDs with the same stock key are returned.
-- Copies of the same item ID across site documents are grouped as one item, as in
-- lib/sites/database.ts:165-169; the latest database_name is chosen here only for deterministic
-- auditing. The application query has no ORDER BY, so conflicts need separate review (6f).
-- Missing division defaults to 'hyperscale', matching lib/divisions.ts.
-- Run 1a-5f in addition to this set if the migration touches normalized tables.
WITH site_items AS (
  SELECT sd.database_name, sd.division AS site_division, e.value AS item
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
),
unique_items AS (
  SELECT DISTINCT ON (item ->> 'id') database_name, item
  FROM site_items
  ORDER BY item ->> 'id', database_name DESC
)
SELECT COALESCE(item ->> 'division', 'hyperscale') AS division,
       item ->> 'sku' AS sku, item ->> 'batch' AS batch,
       item ->> 'locationId' AS location_id,
       COUNT(*) AS line_count,
       jsonb_agg(jsonb_build_object('id', item ->> 'id', 'database_name', database_name,
                                    'quantity', item -> 'quantity') ORDER BY item ->> 'id') AS lines
FROM unique_items
GROUP BY COALESCE(item ->> 'division', 'hyperscale'),
         item ->> 'sku', item ->> 'batch', item ->> 'locationId'
HAVING COUNT(*) > 1
ORDER BY division, sku, batch, location_id;

-- 6b. Site payload inventory: duplicate stock lines ignoring case and surrounding spaces
-- Returns all multiple-line groups across site payloads after normalizing SKU and batch.
-- Treats NULL and empty batch as the same key, consistent with lib/inventory/keys.ts.
-- Deduplicates identical item IDs across site documents as in 6a.
WITH site_items AS (
  SELECT sd.database_name, sd.division AS site_division, e.value AS item
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
),
unique_items AS (
  SELECT DISTINCT ON (item ->> 'id') database_name, item
  FROM site_items
  ORDER BY item ->> 'id', database_name DESC
)
SELECT COALESCE(item ->> 'division', 'hyperscale') AS division,
       LOWER(TRIM(item ->> 'sku')) AS normalized_sku,
       LOWER(TRIM(COALESCE(item ->> 'batch', ''))) AS normalized_batch,
       item ->> 'locationId' AS location_id,
       COUNT(*) AS line_count,
       jsonb_agg(jsonb_build_object('id', item ->> 'id', 'database_name', database_name,
                                    'sku', item ->> 'sku', 'batch', item ->> 'batch')
                 ORDER BY item ->> 'id') AS lines
FROM unique_items
GROUP BY COALESCE(item ->> 'division', 'hyperscale'),
         LOWER(TRIM(item ->> 'sku')), LOWER(TRIM(COALESCE(item ->> 'batch', ''))),
         item ->> 'locationId'
HAVING COUNT(*) > 1
ORDER BY division, normalized_sku, normalized_batch, location_id;

-- 6c. Site payload SKU, batch and PO spelling variants
-- Scoped to one division. NULL, empty and space-only values are ignored.
-- Also reports values that differ only by surrounding spaces, as LOWER/TRIM requires.
-- PostgreSQL TRIM without arguments removes ordinary spaces, not necessarily tabs or newlines.
-- Combines inventory, transaction and zone values within each division across site payloads.
-- Division grouping keeps an invalid non-null division as stored so it can be inspected.
WITH values_found AS (
  SELECT 'sku'::text AS identifier_kind, 'inventoryItems[].sku'::text AS source,
         COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'inventoryItems[].batch'::text AS source,
         COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         CASE WHEN jsonb_typeof(e.value -> 'batch') = 'string' THEN (e.value -> 'batch') #>> '{}' END AS raw_value
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'po'::text AS identifier_kind, 'inventoryItems[].poNumber'::text AS source,
         COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         CASE WHEN jsonb_typeof(e.value -> 'poNumber') = 'string' THEN (e.value -> 'poNumber') #>> '{}' END AS raw_value
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'sku'::text AS identifier_kind, 'transactions[].sku'::text AS source,
         COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         CASE WHEN jsonb_typeof(e.value -> 'sku') = 'string' THEN (e.value -> 'sku') #>> '{}' END AS raw_value
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'transactions') = 'array' THEN sd.payload -> 'transactions' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'batch'::text AS identifier_kind, 'transactions[].batch'::text AS source,
         COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         CASE WHEN jsonb_typeof(e.value -> 'batch') = 'string' THEN (e.value -> 'batch') #>> '{}' END AS raw_value
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'transactions') = 'array' THEN sd.payload -> 'transactions' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'po'::text AS identifier_kind, 'zones[].poNumber'::text AS source,
         COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         CASE WHEN jsonb_typeof(e.value -> 'poNumber') = 'string' THEN (e.value -> 'poNumber') #>> '{}' END AS raw_value
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'zones') = 'array' THEN sd.payload -> 'zones' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
)
SELECT identifier_kind, division, LOWER(TRIM(raw_value)) AS normalized_value,
       COUNT(DISTINCT raw_value COLLATE "C") AS distinct_variants,
       COUNT(*) AS occurrence_count,
       jsonb_agg(DISTINCT raw_value) AS variants,
       jsonb_agg(DISTINCT source) AS sources
FROM values_found
WHERE raw_value IS NOT NULL AND TRIM(raw_value) <> ''
GROUP BY identifier_kind, division, LOWER(TRIM(raw_value))
HAVING COUNT(DISTINCT raw_value COLLATE "C") > 1
ORDER BY identifier_kind, division, normalized_value;

-- 6d. Site payload carton mismatches and invalid carton data
-- Uses the same rule as 3a: item quantity equals the sum of carton quantities.
-- Checks every stored site document. Missing cartons, NULL cartons and empty arrays are allowed
-- by InventoryItemSchema (lib/inventory-schema.ts:633-641).
-- Also flags malformed entries, which the application validator rejects.
WITH site_items AS (
  SELECT sd.database_name, sd.division AS site_division, e.value AS item
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
),
checked AS (
  SELECT s.database_name, s.item,
         CASE WHEN jsonb_typeof(s.item -> 'quantity') = 'number'
              THEN (s.item ->> 'quantity')::numeric END AS quantity,
         COALESCE((
           SELECT SUM(CASE WHEN jsonb_typeof(c.value -> 'quantity') = 'number' THEN (c.value ->> 'quantity')::numeric END)
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.item -> 'cartons') = 'array' THEN s.item -> 'cartons' ELSE '[]'::jsonb END) AS c(value)
         ), 0) AS carton_quantity,
         EXISTS (
           SELECT 1
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.item -> 'cartons') = 'array' THEN s.item -> 'cartons' ELSE '[]'::jsonb END) AS c(value)
           WHERE jsonb_typeof(c.value) IS DISTINCT FROM 'object'
              OR jsonb_typeof(c.value -> 'licensePlateNumber') IS DISTINCT FROM 'string'
              OR (c.value ->> 'licensePlateNumber') !~ '^[0-9]{8}$'
              OR jsonb_typeof(c.value -> 'quantity') IS DISTINCT FROM 'number'
              OR (CASE WHEN jsonb_typeof(c.value -> 'quantity') = 'number'
                       THEN (c.value ->> 'quantity')::numeric <= 0
                            OR (c.value ->> 'quantity')::numeric <> TRUNC((c.value ->> 'quantity')::numeric)
                       ELSE FALSE END)
         ) AS invalid_entry
  FROM site_items s
)
SELECT database_name, item ->> 'id' AS inventory_item_id, item ->> 'sku' AS sku,
       item -> 'quantity' AS quantity, carton_quantity, item -> 'cartons' AS cartons,
       invalid_entry
FROM checked
WHERE (jsonb_typeof(item -> 'cartons') NOT IN ('array', 'null'))
   OR invalid_entry
   OR (jsonb_typeof(item -> 'cartons') = 'array'
       AND item -> 'cartons' <> '[]'::jsonb
       AND quantity IS DISTINCT FROM carton_quantity)
ORDER BY database_name, sku, inventory_item_id;

-- 6e. Orphaned references against the inventory and locations the application loads
-- Uses site payloads when site_databases has any rows; otherwise uses normalized tables.
-- Checks site inventory, site transactions and site license plates, plus transfers and
-- allocations, which remain in their normalized tables (backend/server/pg-store.ts:132-134).
-- Also checks the nested order and transfer references listed in 4b.
-- A parent anywhere across the loaded site documents counts as existing.
WITH use_sites AS (
  SELECT EXISTS (SELECT 1 FROM site_databases) AS enabled
),
effective_locations AS (
  SELECT LOWER(id::text) AS id, division FROM locations
  WHERE NOT (SELECT enabled FROM use_sites)
  UNION
  SELECT LOWER(e.value ->> 'id'), COALESCE(e.value ->> 'division', 'hyperscale')
  FROM site_databases sd
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'locations') = 'array' THEN sd.payload -> 'locations' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
),
effective_items AS (
  SELECT LOWER(id::text) AS id, division FROM inventory_items
  WHERE NOT (SELECT enabled FROM use_sites)
  UNION
  SELECT LOWER(e.value ->> 'id'), COALESCE(e.value ->> 'division', 'hyperscale')
  FROM site_databases sd
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
),
refs AS (
  SELECT 'site_databases.inventoryItems[].locationId'::text AS reference, sd.database_name || '/' || COALESCE(e.value ->> 'id','<null>') AS record_id, COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         e.value ->> 'locationId' AS referenced_id, 'locations'::text AS expected_parent, TRUE AS required
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'site_databases.transactions[].inventoryItemId'::text AS reference, sd.database_name || '/' || COALESCE(e.value ->> 'id','<null>') AS record_id, COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         e.value ->> 'inventoryItemId' AS referenced_id, 'inventory_items'::text AS expected_parent, FALSE AS required
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'transactions') = 'array' THEN sd.payload -> 'transactions' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'site_databases.transactions[].locationId'::text AS reference, sd.database_name || '/' || COALESCE(e.value ->> 'id','<null>') AS record_id, COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         e.value ->> 'locationId' AS referenced_id, 'locations'::text AS expected_parent, FALSE AS required
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'transactions') = 'array' THEN sd.payload -> 'transactions' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'site_databases.transactions[].destinationLocationId'::text AS reference, sd.database_name || '/' || COALESCE(e.value ->> 'id','<null>') AS record_id, COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         e.value ->> 'destinationLocationId' AS referenced_id, 'locations'::text AS expected_parent, FALSE AS required
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'transactions') = 'array' THEN sd.payload -> 'transactions' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'site_databases.licensePlates[].locationId'::text AS reference, sd.database_name || '/' || COALESCE(e.value ->> 'id','<null>') AS record_id, COALESCE(e.value ->> 'division', 'hyperscale') AS division,
         e.value ->> 'locationId' AS referenced_id, 'locations'::text AS expected_parent, FALSE AS required
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'licensePlates') = 'array' THEN sd.payload -> 'licensePlates' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  UNION ALL
  SELECT 'site_transfers.source_location_id'::text AS reference, t.id::text AS record_id, t.division AS division,
         t.source_location_id::text AS referenced_id, 'locations'::text AS expected_parent, TRUE AS required
  FROM site_transfers t
  UNION ALL
  SELECT 'site_transfers.destination_location_id'::text AS reference, t.id::text AS record_id, t.division AS division,
         t.destination_location_id::text AS referenced_id, 'locations'::text AS expected_parent, TRUE AS required
  FROM site_transfers t
  UNION ALL
  SELECT 'inventory_allocations.location_id'::text AS reference, t.id::text AS record_id, t.division AS division,
         t.location_id::text AS referenced_id, 'locations'::text AS expected_parent, TRUE AS required
  FROM inventory_allocations t
  UNION ALL
  SELECT 'inventory_allocations.inventory_item_id'::text AS reference, t.id::text AS record_id, t.division AS division,
         t.inventory_item_id::text AS referenced_id, 'inventory_items'::text AS expected_parent, FALSE AS required
  FROM inventory_allocations t
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'receiving_orders.pallets[].cases[].putawayLocationId'::text AS reference, t.id::text AS record_id,
           t.division, c.value ->> 'putawayLocationId' AS referenced_id, 'locations'::text AS expected_parent,
           'pallet ' || p.n || ', case ' || c.n AS json_location
    FROM receiving_orders t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  ) n
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'shipping_orders.pallets[].cases[].putawayLocationId'::text AS reference, t.id::text AS record_id,
           t.division, c.value ->> 'putawayLocationId' AS referenced_id, 'locations'::text AS expected_parent,
           'pallet ' || p.n || ', case ' || c.n AS json_location
    FROM shipping_orders t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.pallets) = 'array' THEN t.pallets ELSE '[]'::jsonb END) WITH ORDINALITY AS p(value, n)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.value -> 'cases') = 'array' THEN p.value -> 'cases' ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value, n)
  ) n
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'customer_orders.lines[].locationId'::text AS reference, t.id::text AS record_id,
           t.division, e.value ->> 'locationId' AS referenced_id, 'locations'::text AS expected_parent,
           'lines ' || e.n AS json_location
    FROM customer_orders t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  ) n
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'customer_orders.lines[].inventoryItemId'::text AS reference, t.id::text AS record_id,
           t.division, e.value ->> 'inventoryItemId' AS referenced_id, 'inventory_items'::text AS expected_parent,
           'lines ' || e.n AS json_location
    FROM customer_orders t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  ) n
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'inventory_allocations.picks[].pickLocationId'::text AS reference, t.id::text AS record_id,
           t.division, e.value ->> 'pickLocationId' AS referenced_id, 'locations'::text AS expected_parent,
           'picks ' || e.n AS json_location
    FROM inventory_allocations t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.picks) = 'array' THEN t.picks ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  ) n
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'facility_transfers.lines[].inventoryItemId'::text AS reference, t.id::text AS record_id,
           t.division, e.value ->> 'inventoryItemId' AS referenced_id, 'inventory_items'::text AS expected_parent,
           'lines ' || e.n AS json_location
    FROM facility_transfers t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  ) n
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'facility_transfers.lines[].sourceLocationId'::text AS reference, t.id::text AS record_id,
           t.division, e.value ->> 'sourceLocationId' AS referenced_id, 'locations'::text AS expected_parent,
           'lines ' || e.n AS json_location
    FROM facility_transfers t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
  ) n
  UNION ALL
  SELECT n.reference, n.record_id, n.division, n.referenced_id, n.expected_parent, FALSE AS required
  FROM (
    SELECT 'facility_transfers.lines[].routes[].locationId'::text AS reference, t.id::text AS record_id,
           t.division, r.value ->> 'locationId' AS referenced_id, 'locations'::text AS expected_parent,
           'line ' || e.n || ', route ' || r.n AS json_location
    FROM facility_transfers t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.lines) = 'array' THEN t.lines ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.value -> 'routes') = 'array' THEN e.value -> 'routes' ELSE '[]'::jsonb END) WITH ORDINALITY AS r(value, n)
  ) n
)
SELECT r.*
FROM refs r
WHERE (r.required OR r.referenced_id IS NOT NULL)
  AND (
  (r.expected_parent = 'locations' AND NOT EXISTS (
     SELECT 1 FROM effective_locations parent WHERE parent.id = LOWER(r.referenced_id)))
  OR
  (r.expected_parent = 'inventory_items' AND NOT EXISTS (
     SELECT 1 FROM effective_items parent WHERE parent.id = LOWER(r.referenced_id)))
  )
ORDER BY r.reference, r.division, r.record_id;

-- 6f. Same inventory item ID stored more than once in site payloads
-- The application keeps the last copy of each ID when merging site documents
-- (lib/sites/database.ts:165-169, 311-337). The loader does not specify an order
-- (backend/server/pg-store.ts:127-128). conflicting = TRUE means the stored objects differ.
WITH site_items AS (
  SELECT sd.database_name, sd.division AS site_division, e.value AS item
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array' THEN sd.payload -> 'inventoryItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS e(value, n)
)
SELECT item ->> 'id' AS inventory_item_id,
       COUNT(*) AS copies,
       COUNT(DISTINCT item) > 1 AS conflicting,
       jsonb_agg(database_name ORDER BY database_name) AS site_documents
FROM site_items
GROUP BY item ->> 'id'
HAVING COUNT(*) > 1
ORDER BY inventory_item_id;

-- 6g. Invalid statuses, types and divisions in site payloads
-- sites: lib/sites/database.ts:58-74 defines the payload collections.
-- inventoryItems.connectionType: see connection_type in 5c; fiber may be NULL.
-- locations.storageClass and locations.slotKind: see 5c; missing values use schema defaults.
-- transactions.type: see 5b; missing or NULL transaction type is rewritten to 'import' on read
-- (lib/inventory-schema.ts:684-695), so only present unknown values are reported.
-- trailers.status: backend/db/010_location_nomenclature.sql:82.
-- division: lib/inventory-schema.ts:67; missing division is optional for these records.
-- The division of the site document itself is checked as a required field.
WITH payloads AS (
  SELECT sd.database_name, x.collection, e.value AS obj
  FROM site_databases sd
  CROSS JOIN LATERAL (VALUES
    ('rooms'), ('locations'), ('buildings'), ('zones'), ('aisles'), ('bays'),
    ('trailers'), ('licensePlates'), ('containers'), ('inventoryItems'), ('transactions')
  ) AS x(collection)
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sd.payload -> x.collection) = 'array' THEN sd.payload -> x.collection ELSE '[]'::jsonb END) AS e(value)
),
fields AS (
  SELECT database_name, collection, obj ->> 'id' AS record_id, 'division'::text AS field,
         obj -> 'division' AS val, ARRAY['hyperscale','security']::text[] AS allowed,
         TRUE AS optional, FALSE AS nullable
  FROM payloads
  UNION ALL
  SELECT sd.database_name, 'document', sd.database_name, 'division',
         sd.payload -> 'division', ARRAY['hyperscale','security']::text[], FALSE, FALSE
  FROM site_databases sd
  UNION ALL
  SELECT p.database_name, p.collection, p.obj ->> 'id', f.field,
         CASE WHEN f.field = 'connectionType' THEN p.obj -> 'fiber' -> 'connectionType'
              ELSE p.obj -> f.field END,
         f.allowed, f.optional, f.nullable
  FROM payloads p
  JOIN (VALUES
    ('inventoryItems','connectionType',ARRAY['LC','SC','ST','FC','MPO','MTP','Other']::text[],TRUE,TRUE),
    ('locations','storageClass',ARRAY['pallet','rack','staging','hold']::text[],TRUE,FALSE),
    ('locations','slotKind',ARRAY['pick','overhead']::text[],TRUE,TRUE),
    ('transactions','type',ARRAY['receiving', 'receiving-direct', 'partial-pallet', 'reopen-receiving', 'allocation', 'allocation-release', 'putaway', 'move', 'shipping', 'pick', 'cube', 'zone', 'zone-locations', 'location-capacity', 'overage', 'shortage', 'damage', 'import', 'site-transfer', 'transfer-outbound', 'transfer-inbound', 'inbound-po-cancel', 'dock-freight-delete', 'check-in']::text[],TRUE,TRUE),
    ('trailers','status',ARRAY['expected','arrived','departed']::text[],FALSE,FALSE),
    ('zones','cubeSize',ARRAY['small','medium','large','pallet']::text[],FALSE,FALSE),
    ('zones','inboundVelocity',ARRAY['fast','medium','slow']::text[],FALSE,FALSE),
    ('zones','outboundVelocity',ARRAY['fast','medium','slow']::text[],FALSE,FALSE)
  ) AS f(collection, field, allowed, optional, nullable)
    ON f.collection = p.collection
)
SELECT database_name, collection, record_id, field, val AS stored_value
FROM fields
WHERE NOT COALESCE((
  (optional AND val IS NULL)
  OR (nullable AND jsonb_typeof(val) = 'null')
  OR (jsonb_typeof(val) = 'string' AND (val #>> '{}') = ANY (allowed))
), FALSE)
ORDER BY database_name, collection, record_id, field;

-- 6h. Quantity delta if migration 022 folds duplicate stock into the keeper
-- Informational. Approve the projected total before migrating.
-- Table duplicates add every non-keeper quantity. Site-JSON-only matches are
-- labeled separately and are not included in quantity_delta, because 022 flags
-- them for review and does not add their quantity to the live row.
WITH ranked AS (
  SELECT
    quantity,
    ROW_NUMBER() OVER (
      PARTITION BY division, lower(trim(sku)), lower(trim(COALESCE(NULLIF(trim(batch), ''), ''))), location_id
      ORDER BY updated_at NULLS LAST, id
    ) AS rank
  FROM inventory_items
),
site_items AS (
  SELECT sd.division AS site_division, e.value AS item
  FROM site_databases sd
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(sd.payload -> 'inventoryItems') = 'array'
      THEN sd.payload -> 'inventoryItems'
      ELSE '[]'::jsonb
    END
  ) AS e(value)
),
json_only AS (
  SELECT COALESCE((item ->> 'quantity')::int, 0) AS quantity
  FROM site_items
  WHERE NOT EXISTS (
    SELECT 1 FROM inventory_items stored WHERE stored.id::text = item ->> 'id'
  )
  AND EXISTS (
    SELECT 1
    FROM inventory_items live
    WHERE live.division = COALESCE(item ->> 'division', site_division)
      AND lower(trim(live.sku)) = lower(trim(item ->> 'sku'))
      AND lower(trim(COALESCE(NULLIF(trim(live.batch), ''), ''))) = lower(trim(COALESCE(NULLIF(trim(item ->> 'batch'), ''), '')))
      AND live.location_id::text = item ->> 'locationId'
  )
)
SELECT
  (SELECT COALESCE(SUM(quantity), 0) FROM inventory_items) AS current_quantity,
  (SELECT COALESCE(SUM(quantity), 0) FROM ranked WHERE rank > 1) AS table_duplicate_quantity,
  (SELECT COALESCE(SUM(quantity), 0) FROM json_only) AS site_json_only_duplicate_quantity,
  (SELECT COALESCE(SUM(quantity), 0) FROM inventory_items)
    + (SELECT COALESCE(SUM(quantity), 0) FROM ranked WHERE rank > 1) AS projected_quantity,
  (SELECT COALESCE(SUM(quantity), 0) FROM ranked WHERE rank > 1) AS quantity_delta;

-- Not defined in the reviewed schema:
-- No standalone product/items catalog table; item references here point to inventory_items.
-- No carton-count or units-per-carton column on inventory_items; cartons is a JSONB array.
-- zones.item_type has no closed set of allowed values.
-- inventory_transactions.reference_type has no closed enum; 5d is based on writers in code.
