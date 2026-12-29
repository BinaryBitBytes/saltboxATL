import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex, type BinaryObject, type BinaryStorageAdapter } from "@/backend/server/storage/types";

function assertSafeKey(key: string): string {
  const normalized = key.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..") || path.isAbsolute(normalized)) {
    throw new Error("Invalid storage key.");
  }
  return normalized;
}

export class LocalDiskStorageAdapter implements BinaryStorageAdapter {
  readonly kind = "local-disk" as const;

  constructor(private readonly rootDir: string) {}

  resolve(key: string): string {
    return path.join(this.rootDir, assertSafeKey(key));
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const filePath = this.resolve(key);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, bytes);
  }

  async get(key: string): Promise<Uint8Array> {
    return readFile(this.resolve(key));
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.resolve(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      const info = await stat(this.resolve(key));
      return info.isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async list(prefix = ""): Promise<BinaryObject[]> {
    const start = prefix ? this.resolve(prefix) : this.rootDir;
    const found: BinaryObject[] = [];
    await walk(start, this.rootDir, found);
    return found
      .filter((entry) => !prefix || entry.key === prefix || entry.key.startsWith(`${prefix}/`) || entry.key.startsWith(prefix))
      .sort((left, right) => left.key.localeCompare(right.key));
  }
}

async function walk(current: string, root: string, found: BinaryObject[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      await walk(full, root, found);
      continue;
    }
    if (!entry.isFile()) continue;
    const bytes = await readFile(full);
    found.push({
      key: path.relative(root, full).split(path.sep).join("/"),
      size: bytes.byteLength,
      sha256: sha256Hex(bytes),
    });
  }
}

export function defaultLocalDataRoot(): string {
  const override = process.env.SALTBOX_JSON_DATA_DIR?.trim();
  if (override) return override;
  return path.join(process.cwd(), "data");
}
