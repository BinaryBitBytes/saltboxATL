-- Allow historical transaction type labels that the app already preserves on read.
-- Known types stay documented in the audit queries; empty labels are still rejected.

ALTER TABLE inventory_transactions
  DROP CONSTRAINT IF EXISTS inventory_transactions_type_check;

ALTER TABLE inventory_transactions
  ADD CONSTRAINT inventory_transactions_type_check
  CHECK (char_length(type) BETWEEN 1 AND 64)
  NOT VALID;

ALTER TABLE inventory_transactions
  VALIDATE CONSTRAINT inventory_transactions_type_check;
