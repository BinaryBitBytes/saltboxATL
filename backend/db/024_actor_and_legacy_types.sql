-- Follow-up for databases that applied an earlier 022/023.
-- Does not rewrite historical log quantities, actors, or order statuses.
-- Corrections go in the new columns. Invalid statuses stay stored and flagged.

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

ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only;

UPDATE inventory_transactions
SET quantity_after_corrected = quantity_before + quantity_delta
WHERE quantity_before IS NOT NULL
  AND quantity_after IS NOT NULL
  AND quantity_after <> quantity_before + quantity_delta
  AND quantity_after_corrected IS NULL;

UPDATE inventory_transactions
SET actor_kind_corrected = 'system'
WHERE actor_kind IS NULL
  AND actor_kind_corrected IS NULL;

ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only;

ALTER TABLE inventory_transactions
  ALTER COLUMN actor_kind DROP NOT NULL;

ALTER TABLE inventory_transactions
  ALTER COLUMN actor_kind SET DEFAULT 'system';

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_actor_kind_check;

ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_actor_kind_check
  CHECK (actor_kind IS NULL OR actor_kind IN ('user', 'system'));

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_actor_pair_check;

ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_actor_pair_check
  CHECK (
    actor_kind IS NULL
    OR (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  );

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_quantity_balance_check;

ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_quantity_balance_check
  CHECK (
    quantity_before IS NULL
    OR quantity_after IS NULL
    OR quantity_after = quantity_before + quantity_delta
    OR quantity_after_corrected IS NOT NULL
  );

DO $$
DECLARE
  definition TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
  FROM pg_constraint
  WHERE conname = 'inventory_transactions_type_check';

  IF definition IS NULL OR definition NOT LIKE '%char_length(type)%' THEN
    ALTER TABLE inventory_transactions
      DROP CONSTRAINT IF EXISTS inventory_transactions_type_check;
    ALTER TABLE inventory_transactions
      ADD CONSTRAINT inventory_transactions_type_check
      CHECK (char_length(type) BETWEEN 1 AND 64);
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

INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
SELECT 'receiving_orders', id, 'status', to_jsonb(status), 'Invalid receiving status'
FROM receiving_orders
WHERE status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled')
ON CONFLICT (owner_table, owner_id, field_name) DO NOTHING;

UPDATE receiving_orders
SET status_needs_review = true
WHERE status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled');

INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
SELECT 'shipping_orders', id, 'status', to_jsonb(status), 'Invalid shipping status'
FROM shipping_orders
WHERE status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled')
ON CONFLICT (owner_table, owner_id, field_name) DO NOTHING;

UPDATE shipping_orders
SET status_needs_review = true
WHERE status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled');

ALTER TABLE receiving_orders DROP CONSTRAINT IF EXISTS receiving_orders_status_check;
ALTER TABLE receiving_orders
  ADD CONSTRAINT receiving_orders_status_check
  CHECK (
    status IN ('draft', 'in-progress', 'received', 'completed', 'cancelled')
    OR status_needs_review
  );

ALTER TABLE shipping_orders DROP CONSTRAINT IF EXISTS shipping_orders_status_check;
ALTER TABLE shipping_orders
  ADD CONSTRAINT shipping_orders_status_check
  CHECK (
    status IN ('draft', 'picking', 'packed', 'shipped', 'cancelled')
    OR status_needs_review
  );
