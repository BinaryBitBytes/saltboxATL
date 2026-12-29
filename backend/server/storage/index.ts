import { LocalDiskStorageAdapter, defaultLocalDataRoot } from "@/backend/server/storage/local-disk";
import { S3CompatibleStorageAdapter, readS3StorageConfig } from "@/backend/server/storage/s3";
import type { BinaryObject, BinaryStorageAdapter } from "@/backend/server/storage/types";

export type { BinaryObject, BinaryStorageAdapter } from "@/backend/server/storage/types";
export { sha256Hex } from "@/backend/server/storage/types";
export { LocalDiskStorageAdapter, defaultLocalDataRoot } from "@/backend/server/storage/local-disk";
export { S3CompatibleStorageAdapter, readS3StorageConfig } from "@/backend/server/storage/s3";

let cached: BinaryStorageAdapter | undefined;

export function objectStorageConfigured(): boolean {
  return readS3StorageConfig() !== null;
}

export function createBinaryStorageAdapter(): BinaryStorageAdapter {
  const s3 = readS3StorageConfig();
  if (s3) return new S3CompatibleStorageAdapter(s3);
  return new LocalDiskStorageAdapter(defaultLocalDataRoot());
}

export function getBinaryStorage(): BinaryStorageAdapter {
  if (!cached) cached = createBinaryStorageAdapter();
  return cached;
}

export function resetBinaryStorageForTests(): void {
  cached = undefined;
}

export async function binaryManifest(
  adapter: BinaryStorageAdapter = getBinaryStorage(),
  prefix?: string,
): Promise<BinaryObject[]> {
  return adapter.list(prefix);
}

export function documentObjectKey(id: string, redacted = false): string {
  return `purchase-documents/${id}${redacted ? ".redacted.pdf" : ".pdf"}`;
}

export function photoObjectKey(id: string, extension: string): string {
  return `photos/${id}.${extension}`;
}
