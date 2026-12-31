import { z } from "zod";
import { LIMITS } from "@/lib/validation/limits";
import {
  hasControlChars,
  hasHtmlMarkup,
  isPersonName,
  isSku,
  isUpc,
  isUsername,
} from "@/lib/validation/sanitize";
import { utf16Bound } from "@/lib/validation/utf16";

const noControl = (value: string) => !hasControlChars(value);
const noMarkup = (value: string) => !hasHtmlMarkup(value);

export const SafeTextSchema = utf16Bound(z.string().trim(), {
  min: 1,
  max: LIMITS.text,
  minError: "Required.",
  maxError: `Must be ${LIMITS.text} characters or fewer.`,
})
  .refine(noControl, { error: "Control characters are not allowed." })
  .refine(noMarkup, { error: "HTML markup is not allowed." });

export const OptionalSafeTextSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  utf16Bound(z.string().trim(), {
    max: LIMITS.text,
    maxError: `Must be ${LIMITS.text} characters or fewer.`,
  })
    .refine(noControl, { error: "Control characters are not allowed." })
    .refine(noMarkup, { error: "HTML markup is not allowed." })
    .default(""),
);

export const OptionalNotesSchema = utf16Bound(z.string().trim(), {
  max: LIMITS.notes,
  maxError: `Notes must be ${LIMITS.notes} characters or fewer.`,
})
  .refine(noControl, { error: "Control characters are not allowed." })
  .refine(noMarkup, { error: "HTML markup is not allowed." })
  .optional();

export const DescriptionSchema = utf16Bound(z.string().trim(), {
  min: 1,
  max: LIMITS.description,
  minError: "Required.",
})
  .refine(noControl, { error: "Control characters are not allowed." })
  .refine(noMarkup, { error: "HTML markup is not allowed." });

export const ReasonSchema = utf16Bound(z.string().trim(), {
  min: 1,
  max: LIMITS.reason,
  minError: "A reason is required.",
})
  .refine(noControl, { error: "Control characters are not allowed." })
  .refine(noMarkup, { error: "HTML markup is not allowed." });

export const PersonNameSchema = utf16Bound(z.string().trim(), {
  min: 1,
  max: LIMITS.name,
})
  .refine(noControl, { error: "Control characters are not allowed." })
  .refine(isPersonName, {
    error: "Names may only include letters, spaces, periods, apostrophes, and hyphens.",
  });

export const EmailSchema = utf16Bound(z.string().trim().toLowerCase(), {
  max: LIMITS.email,
}).pipe(z.email({ error: "Enter a valid email." }));

export const UsernameSchema = utf16Bound(z.string().trim().toLowerCase(), {
  min: LIMITS.usernameMin,
  max: LIMITS.usernameMax,
  minError: `Username must be at least ${LIMITS.usernameMin} characters.`,
  maxError: `Username must be ${LIMITS.usernameMax} characters or fewer.`,
})
  .refine(noControl, { error: "Control characters are not allowed." })
  .refine(noMarkup, { error: "HTML markup is not allowed." })
  .refine(isUsername, {
    error:
      "Username must start with a letter and may include letters, numbers, periods, underscores, and hyphens.",
  });

export const LoginIdentifierSchema = utf16Bound(z.string().trim().toLowerCase(), {
  min: 1,
  max: LIMITS.email,
  minError: "Username or email is required.",
})
  .refine(noControl, { error: "Control characters are not allowed." })
  .superRefine((value, ctx) => {
    if (value.includes("@")) {
      if (!EmailSchema.safeParse(value).success) {
        ctx.addIssue({ code: "custom", message: "Enter a valid email." });
      }
      return;
    }
    if (!UsernameSchema.safeParse(value).success) {
      ctx.addIssue({
        code: "custom",
        message: "Enter a valid username or email.",
      });
    }
  });

export const ConfirmPasswordSchema = utf16Bound(z.string(), {
  min: 1,
  max: LIMITS.passwordMax,
  minError: "Confirm your password.",
});

export const PasswordSchema = utf16Bound(z.string(), {
  min: LIMITS.passwordMin,
  max: LIMITS.passwordMax,
  minError: `Password must be at least ${LIMITS.passwordMin} characters.`,
  maxError: `Password must be ${LIMITS.passwordMax} characters or fewer.`,
})
  .regex(/[A-Za-z]/, { error: "Password must include a letter." })
  .regex(/[0-9]/, { error: "Password must include a number." });

export const LoginPasswordSchema = utf16Bound(z.string(), {
  min: 1,
  max: LIMITS.passwordMax,
  minError: "Password is required.",
});

export const SkuSchema = utf16Bound(z.string().trim(), {
  min: 1,
  max: LIMITS.sku,
})
  .refine(isSku, {
    error: "SKU may only include letters, numbers, dots, underscores, slashes, and hyphens.",
  });

export const UpcSchema = utf16Bound(z.string().trim(), {
  min: 1,
  max: LIMITS.upc,
}).refine(isUpc, {
  error: "UPC may only include letters, numbers, and hyphens.",
});

export const LocationCodeSchema = utf16Bound(z.string().trim(), {
  min: 1,
  max: LIMITS.code,
}).refine(isSku, {
  error: "Location codes may only include letters, numbers, dots, underscores, slashes, and hyphens.",
});

export const QuantitySchema = z.coerce
  .number()
  .int({ error: "Quantity must be a whole number." })
  .min(1, { error: "Quantity must be at least 1." })
  .max(LIMITS.quantityMax, {
    error: `Quantity cannot exceed ${LIMITS.quantityMax}.`,
  });

export const NonNegativeCountSchema = z.coerce
  .number()
  .int({ error: "Count must be a whole number." })
  .min(0)
  .max(LIMITS.quantityMax, {
    error: `Count cannot exceed ${LIMITS.quantityMax}.`,
  });

export const LargeInputConfirmationSchema = z.object({
  confirmLargeInput: z.boolean().optional().default(false),
  confirmationQuantity: z.coerce.number().int().optional(),
});
export type LargeInputConfirmation = z.infer<typeof LargeInputConfirmationSchema>;
