import "server-only";

import path from "node:path";
import { UuidSchema } from "@/lib/inventory-schema";
import { ValidationError } from "@/lib/validation/errors";
import { documentObjectKey, getBinaryStorage } from "@/backend/server/storage";

const DOCUMENT_DIR = path.join(process.cwd(), "data", "purchase-documents");

function safeDocumentId(id: string): string {
  const parsed = UuidSchema.safeParse(id);
  if (!parsed.success) {
    throw new ValidationError("Purchase document was not found.", 404);
  }
  return parsed.data;
}

export function purchaseDocumentPath(id: string, redacted = false): string {
  const suffix = redacted ? ".redacted.pdf" : ".pdf";
  return path.join(DOCUMENT_DIR, `${safeDocumentId(id)}${suffix}`);
}

export async function writePurchaseDocumentFile(
  id: string,
  bytes: Uint8Array,
  redacted = false,
): Promise<void> {
  await getBinaryStorage().put(documentObjectKey(safeDocumentId(id), redacted), bytes);
}

export async function readPurchaseDocumentFile(
  id: string,
  redacted = false,
): Promise<Uint8Array> {
  try {
    return await getBinaryStorage().get(documentObjectKey(safeDocumentId(id), redacted));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ValidationError("Purchase document file is missing.", 404);
    }
    throw error;
  }
}

export async function deletePurchaseDocumentFile(
  id: string,
  redacted = false,
): Promise<void> {
  await getBinaryStorage().delete(documentObjectKey(safeDocumentId(id), redacted));
}
