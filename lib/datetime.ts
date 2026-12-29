/**
 * Minute-precision ISO-8601 UTC, e.g. `2026-01-02T03:04Z`.
 * Zod 4.4.3 accepted these; Zod 4.5+ requires seconds when `Z` is present.
 * Numeric offsets are omitted because `DateTimeSchema` does not enable `{ offset: true }`.
 */
const MINUTE_PRECISION_ISO =
  /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d)Z$/;

/** Canonical second-precision UTC form used for newly accepted and rewritten timestamps. */
export const CANONICAL_SECOND_ISO =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/;

/**
 * Insert `:00` seconds into a minute-only UTC ISO datetime.
 * Leaves other values unchanged so the datetime schema can still reject them.
 */
export function normalizeIsoDateTime(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const match = MINUTE_PRECISION_ISO.exec(value);
  if (!match) return value;
  return `${match[1]}:00Z`;
}

export function isMinutePrecisionIsoDateTime(value: string): boolean {
  return MINUTE_PRECISION_ISO.test(value);
}

export function isCanonicalSecondIso(value: string): boolean {
  return CANONICAL_SECOND_ISO.test(value);
}

/** Second-precision UTC timestamp with a trailing Z, no fractional seconds. */
export function canonicalNowIso(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}
