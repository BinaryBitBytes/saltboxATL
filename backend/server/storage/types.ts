import { createHash } from "node:crypto";

export type BinaryObject = {
  key: string;
  size: number;
  sha256: string;
};

export type BinaryStorageAdapter = {
  readonly kind: "local-disk" | "s3";
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  list(prefix?: string): Promise<BinaryObject[]>;
};

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
