import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@/backend/server/atomic-write";
import { InventorySystemSchema, type InventorySystem } from "@/lib/inventory-schema";
import {
  createSeedSystem,
  ensureDemoUsers,
  ensureSystemDefaults,
} from "@/backend/server/seed";
import { backfillUsernames } from "@/lib/auth/username";
import { recoverInventoryJson } from "@/backend/server/recover-json";

export const JSON_DATA_DIR = path.join(process.cwd(), "data");
export const JSON_DATA_PATH = path.join(JSON_DATA_DIR, "inventory.json");

export function jsonDataDir(): string {
  const override = process.env.SALTBOX_JSON_DATA_DIR?.trim();
  if (override) return override;
  return JSON_DATA_DIR;
}

export function jsonDataPath(): string {
  return path.join(jsonDataDir(), "inventory.json");
}

export async function persistToJson(
  system: InventorySystem,
  expectedVersion?: number,
): Promise<void> {
  const { withJsonFileLock } = await import("@/backend/server/json-lock");
  return withJsonFileLock(() => persistToJsonUnlocked(system, expectedVersion));
}

async function persistToJsonUnlocked(
  system: InventorySystem,
  expectedVersion?: number,
): Promise<void> {
  const directory = jsonDataDir();
  await mkdir(directory, { recursive: true });
  if (expectedVersion != null) {
    const current = await readJsonFile();
    const currentVersion = current?.storeVersion ?? 0;
    if (current && currentVersion !== expectedVersion) {
      const { ConflictError } = await import("@/backend/server/persist-errors");
      throw new ConflictError("The inventory file changed. Reload and try again.");
    }
    system = { ...system, storeVersion: expectedVersion + 1 };
  } else if (system.storeVersion == null) {
    system = { ...system, storeVersion: 1 };
  }
  const { restoreJsonQuarantine } = await import("@/backend/server/json-quarantine");
  const restored = await restoreJsonQuarantine(system);
  await writeFileAtomic(jsonDataPath(), `${JSON.stringify(restored, null, 2)}\n`);
}

export async function readJsonFile(): Promise<InventorySystem | null> {
  try {
    const raw = await readFile(jsonDataPath(), "utf8");
    const json = JSON.parse(raw) as { users?: unknown };
    if (Array.isArray(json.users)) {
      backfillUsernames(json.users as Array<Record<string, unknown>>);
    }
    try {
      return InventorySystemSchema.parse(json);
    } catch (error) {
      console.error("Recovering readable JSON inventory after a validation failure.", error);
      const { captureJsonQuarantine } = await import("@/backend/server/json-quarantine");
      await captureJsonQuarantine(json);
      return recoverInventoryJson(json);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function readFromJson(): Promise<InventorySystem> {
  const existing = await readJsonFile();
  if (existing) {
    const hadDamagedHold = existing.locations.some(
      (location) => location.code === "DMG-01",
    );
    const hadPalletLane = existing.locations.some(
      (location) => location.code === "PLT-01",
    );
    const defaultsChanged = ensureSystemDefaults(existing);
    const seededUsers = await ensureDemoUsers(existing);
    if (!hadDamagedHold || !hadPalletLane || defaultsChanged || seededUsers) {
      try {
        await persistToJson(existing);
      } catch (error) {
        console.error("Could not save seeded demo accounts.", error);
      }
    }
    return existing;
  }

  const seed = createSeedSystem();
  await ensureDemoUsers(seed);
  await persistToJson(seed);
  return seed;
}
