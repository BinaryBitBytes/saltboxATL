-- Replace the case-sensitive location code uniqueness left by earlier schemas.
-- 025 on cb4d397 used CREATE UNIQUE INDEX IF NOT EXISTS locations_division_code_key,
-- which kept the old UNIQUE (division, code) constraint. The case-insensitive
-- index lives under locations_division_code_ci_key.

DO $$
DECLARE
  constraint_def TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO constraint_def
  FROM pg_constraint
  WHERE conname = 'locations_division_code_key';

  IF constraint_def IS NOT NULL AND constraint_def NOT ILIKE '%lower(trim(code))%' THEN
    ALTER TABLE locations DROP CONSTRAINT locations_division_code_key;
  END IF;
END $$;

DROP INDEX IF EXISTS locations_division_code_key;

CREATE UNIQUE INDEX IF NOT EXISTS locations_division_code_ci_key
  ON locations (division, lower(trim(code)));
