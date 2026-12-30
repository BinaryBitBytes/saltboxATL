import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { extensionForMime } from "@/lib/photos/image";
import type { InventorySystem } from "@/lib/inventory-schema";
import {
  createBinaryStorageAdapter,
  documentObjectKey,
  photoObjectKey,
} from "@/backend/server/storage";
import { sha256Hex } from "@/backend/server/storage/types";
import type { BinaryManifestEntry } from "@/backend/db/harness/validate-snapshot";

export async function syncSnapshotBinaries(
  dataDir: string,
  system: InventorySystem,
): Promise<BinaryManifestEntry[]> {
  const adapter = createBinaryStorageAdapter();
  const manifest: BinaryManifestEntry[] = [];
  for (const document of system.purchaseDocuments) {
    const originalPath = path.join(dataDir, "purchase-documents", `${document.id}.pdf`);
    const original = await readFile(originalPath);
    await adapter.put(documentObjectKey(document.id), original);
    const stored = await adapter.get(documentObjectKey(document.id));
    if (sha256Hex(stored) !== sha256Hex(original)) {
      throw new Error(`Binary SHA-256 mismatch after upload: ${document.id}.pdf`);
    }
    manifest.push({
      kind: "purchase-document",
      id: document.id,
      path: originalPath,
      size: original.byteLength,
      sha256: sha256Hex(original),
    });
    if (document.pricesRedacted) {
      const redactedPath = path.join(
        dataDir,
        "purchase-documents",
        `${document.id}.redacted.pdf`,
      );
      const redacted = await readFile(redactedPath);
      await adapter.put(documentObjectKey(document.id, true), redacted);
      const storedRedacted = await adapter.get(documentObjectKey(document.id, true));
      if (sha256Hex(storedRedacted) !== sha256Hex(redacted)) {
        throw new Error(`Binary SHA-256 mismatch after upload: ${document.id}.redacted.pdf`);
      }
      manifest.push({
        kind: "purchase-document-redacted",
        id: document.id,
        path: redactedPath,
        size: redacted.byteLength,
        sha256: sha256Hex(redacted),
      });
    }
  }
  for (const photo of system.photos) {
    const extension = extensionForMime(photo.mimeType);
    const photoPath = path.join(dataDir, "photos", `${photo.id}.${extension}`);
    const bytes = await readFile(photoPath);
    await adapter.put(photoObjectKey(photo.id, extension), bytes);
    const stored = await adapter.get(photoObjectKey(photo.id, extension));
    if (sha256Hex(stored) !== sha256Hex(bytes)) {
      throw new Error(`Binary SHA-256 mismatch after upload: ${photo.id}.${extension}`);
    }
    manifest.push({
      kind: "photo",
      id: photo.id,
      path: photoPath,
      size: bytes.byteLength,
      sha256: sha256Hex(bytes),
    });
  }
  return manifest;
}

export async function exportStorageBinaries(
  outDir: string,
  system: InventorySystem,
  adapter = createBinaryStorageAdapter(),
): Promise<void> {
  await mkdir(path.join(outDir, "purchase-documents"), { recursive: true });
  await mkdir(path.join(outDir, "photos"), { recursive: true });
  for (const document of system.purchaseDocuments) {
    const original = await adapter.get(documentObjectKey(document.id));
    await writeFile(path.join(outDir, "purchase-documents", `${document.id}.pdf`), original);
    if (document.pricesRedacted || (await adapter.exists(documentObjectKey(document.id, true)))) {
      const redacted = await adapter.get(documentObjectKey(document.id, true));
      await writeFile(
        path.join(outDir, "purchase-documents", `${document.id}.redacted.pdf`),
        redacted,
      );
    }
  }
  for (const photo of system.photos) {
    const extension = extensionForMime(photo.mimeType);
    const bytes = await adapter.get(photoObjectKey(photo.id, extension));
    await writeFile(path.join(outDir, "photos", `${photo.id}.${extension}`), bytes);
  }
}

export async function storageBinaryManifest(
  system: InventorySystem,
): Promise<Array<{ kind: string; id: string; sha256: string; size: number }>> {
  const adapter = createBinaryStorageAdapter();
  const entries: Array<{ kind: string; id: string; sha256: string; size: number }> = [];
  for (const document of system.purchaseDocuments) {
    const original = await adapter.get(documentObjectKey(document.id));
    entries.push({
      kind: "purchase-document",
      id: document.id,
      sha256: sha256Hex(original),
      size: original.byteLength,
    });
    if (document.pricesRedacted || (await adapter.exists(documentObjectKey(document.id, true)))) {
      const redacted = await adapter.get(documentObjectKey(document.id, true));
      entries.push({
        kind: "purchase-document-redacted",
        id: document.id,
        sha256: sha256Hex(redacted),
        size: redacted.byteLength,
      });
    }
  }
  for (const photo of system.photos) {
    const extension = extensionForMime(photo.mimeType);
    const bytes = await adapter.get(photoObjectKey(photo.id, extension));
    entries.push({
      kind: "photo",
      id: photo.id,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
  }
  return entries;
}
