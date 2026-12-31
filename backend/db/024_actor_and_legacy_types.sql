-- Follow-up for databases that applied an earlier 022/023.
-- Fresh installs already receive these rules from the revised 022.
-- Log rows are updated only while the append-only triggers are disabled for this
-- migration statement, then the triggers are restored before commit.

ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only;

UPDATE inventory_transactions
SET actor_kind = 'system',
    actor_user_id = NULL
WHERE actor_kind IS NULL
   OR actor_kind NOT IN ('user', 'system')
   OR (actor_kind = 'user' AND actor_user_id IS NULL)
   OR (actor_kind = 'system' AND actor_user_id IS NOT NULL);

ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only;

ALTER TABLE inventory_transactions
  ALTER COLUMN actor_kind SET DEFAULT 'system';

ALTER TABLE inventory_transactions
  ALTER COLUMN actor_kind SET NOT NULL;

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_actor_kind_check;

ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_actor_kind_check
  CHECK (actor_kind IN ('user', 'system'));

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_actor_pair_check;

ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_actor_pair_check
  CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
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

ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only;

UPDATE inventory_transactions
SET quantity_after = quantity_before + quantity_delta
WHERE quantity_before IS NOT NULL
  AND quantity_after IS NOT NULL
  AND quantity_after <> quantity_before + quantity_delta;

ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only;

INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
SELECT 'receiving_orders', id, 'status', to_jsonb(status), 'Invalid receiving status'
FROM receiving_orders
WHERE status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled')
ON CONFLICT (owner_table, owner_id, field_name) DO NOTHING;

UPDATE receiving_orders
SET status = 'draft'
WHERE status NOT IN ('draft', 'in-progress', 'received', 'completed', 'cancelled');

INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
SELECT 'shipping_orders', id, 'status', to_jsonb(status), 'Invalid shipping status'
FROM shipping_orders
WHERE status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled')
ON CONFLICT (owner_table, owner_id, field_name) DO NOTHING;

UPDATE shipping_orders
SET status = 'draft'
WHERE status NOT IN ('draft', 'picking', 'packed', 'shipped', 'cancelled');

ALTER TABLE receiving_orders DROP CONSTRAINT IF EXISTS receiving_orders_status_check;
ALTER TABLE receiving_orders
  ADD CONSTRAINT receiving_orders_status_check
  CHECK (status IN ('draft', 'in-progress', 'received', 'completed', 'cancelled'));

ALTER TABLE shipping_orders DROP CONSTRAINT IF EXISTS shipping_orders_status_check;
ALTER TABLE shipping_orders
  ADD CONSTRAINT shipping_orders_status_check
  CHECK (status IN ('draft', 'picking', 'packed', 'shipped', 'cancelled'));
