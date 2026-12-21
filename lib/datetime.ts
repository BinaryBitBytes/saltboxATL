/**
 * Minute-precision ISO-8601 with a zone, e.g. `2026-01-02T03:04Z`.
 * Zod 4.4.3 accepted these; Zod 4.5+ requires seconds when `Z` or an offset is present.
 */
const MINUTE_PRECISION_ISO =
  /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d)(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** Canonical second-precision form used for newly accepted and rewritten timestamps. */
export const CANONICAL_SECOND_ISO =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * Insert `:00` seconds into a minute-only ISO datetime.
 * Leaves other values unchanged so the datetime schema can still reject them.
 */
export function normalizeIsoDateTime(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const match = MINUTE_PRECISION_ISO.exec(value);
  if (!match) return value;
  return `${match[1]}:00${match[2]}`;
}

export function isMinutePrecisionIsoDateTime(value: string): boolean {
  return MINUTE_PRECISION_ISO.test(value);
}
