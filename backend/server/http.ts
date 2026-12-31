import { NextResponse } from "next/server";
import { flattenError, ZodError } from "zod";
import { ServiceError } from "@/backend/server/inventory-service";
import {
  ConflictError,
  CorruptStoreError,
  DuplicateInventoryError,
} from "@/backend/server/persist-errors";
import { hydrateForDom, sanitizeDomStrings } from "@/lib/validation/dom-hydration";
import { ValidationError } from "@/lib/validation/errors";

export function jsonOk<T>(data: T, status = 200) {
  return NextResponse.json({ success: true, data: hydrateForDom(data) }, { status });
}

export function jsonError(error: unknown, fallbackStatus = 500) {
  if (
    error instanceof ServiceError ||
    error instanceof ValidationError ||
    error instanceof ConflictError ||
    error instanceof CorruptStoreError ||
    error instanceof DuplicateInventoryError
  ) {
    return NextResponse.json(
      sanitizeDomStrings({
        success: false,
        error: error.message,
        code: "code" in error ? error.code : undefined,
      }),
      { status: error.status },
    );
  }

  if (error instanceof ZodError) {
    const message = error.issues[0]?.message || "The inventory record could not be saved.";
    return NextResponse.json(
      sanitizeDomStrings({
        success: false,
        error: message,
        errors: flattenError(error),
      }),
      { status: 400 },
    );
  }

  return NextResponse.json(
    { success: false, error: "Unexpected server error" },
    { status: fallbackStatus },
  );
}
