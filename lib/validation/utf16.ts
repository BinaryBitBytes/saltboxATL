import { z } from "zod";

/**
 * Zod 4.6 measures `.min()` / `.max()` in Unicode code points.
 * Baseline Zod 4.4.3 used JavaScript UTF-16 `.length`. Keep that bound so
 * stored text stays readable if the dependency is rolled back.
 */
export function utf16Length(value: string): number {
  return value.length;
}

export function utf16Bound(
  schema: z.ZodString,
  bounds: {
    min?: number;
    max?: number;
    minError?: string;
    maxError?: string;
  },
): z.ZodString {
  let next = schema;
  if (bounds.min != null) {
    const min = bounds.min;
    next = next.refine((value) => utf16Length(value) >= min, {
      error: bounds.minError ?? `Must be at least ${min} characters.`,
    });
  }
  if (bounds.max != null) {
    const max = bounds.max;
    next = next.refine((value) => utf16Length(value) <= max, {
      error: bounds.maxError ?? `Must be ${max} characters or fewer.`,
    });
  }
  return next;
}
