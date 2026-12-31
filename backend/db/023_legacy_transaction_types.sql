-- Allow historical transaction type labels that the app already preserves on read.
-- Known types stay documented in the audit queries; empty labels are still rejected.
-- Safe to rerun: replace the constraint only when the widened check is not already present.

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
