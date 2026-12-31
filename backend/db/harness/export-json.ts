import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyLocalTimeouts,
  createPool,
  ensureDatabase,
  unpooledDatabaseUrl,
} from "@/backend/server/db";
import { loadSystem } from "@/backend/server/pg-store";
import { writePartition } from "@/backend/server/site-files";
import { exportStorageBinaries } from "@/backend/db/harness/binaries";
import { createBinaryStorageAdapter } from "@/backend/server/storage";
import { canonicalNowIso } from "@/lib/datetime";
import { argValue, fail, hasFlag, positionalArg, printJson } from "@/backend/db/harness/cli";

export async function outputDirectoryOccupied(outDir: string): Promise<boolean> {
  try {
    const info = await stat(outDir);
    if (!info.isDirectory()) return true;
    const entries = await readdir(outDir);
    return entries.length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function assertExportTarget(
  outDir: string | undefined,
  overwrite = false,
): Promise<string> {
  const trimmed = outDir?.trim();
  if (!trimmed) {
    throw new Error("Pass an explicit output directory with --out <dir>.");
  }
  const resolved = path.resolve(trimmed);
  if (!overwrite && (await outputDirectoryOccupied(resolved))) {
    throw new Error(
      `Refusing to overwrite existing snapshot data in ${resolved}. Pass --overwrite to replace it.`,
    );
  }
  return resolved;
}

export async function exportPostgresToJson(
  outDir: string,
  options: { overwrite?: boolean } = {},
): Promise<{
  ok: boolean;
  outDir: string;
  exportedAt: string;
  users: number;
  sites: number;
}> {
  const resolved = await assertExportTarget(outDir, options.overwrite === true);
  const url = unpooledDatabaseUrl();
  if (!url) {
    throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is required for export.");
  }
  const previousJson = process.env.SALTBOX_JSON_DATA_DIR;
  const previousSites = process.env.SALTBOX_SITE_DATABASE_DIR;
  const storage = createBinaryStorageAdapter();
  process.env.SALTBOX_JSON_DATA_DIR = resolved;
  process.env.SALTBOX_SITE_DATABASE_DIR = path.join(resolved, "site-databases");
  const pool = createPool(url);
  try {
    await ensureDatabase(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await applyLocalTimeouts(client);
      const system = await loadSystem(client);
      const rawCartons = await client.query<{ id: string; cartons: unknown }>(
        "SELECT id, cartons FROM inventory_items",
      );
      const cartonsById = new Map(rawCartons.rows.map((row) => [row.id, row.cartons]));
      for (const item of system.inventoryItems) {
        const stored = cartonsById.get(item.id);
        if (!Array.isArray(stored)) continue;
        const invalid = stored.some((entry) => {
          if (!entry || typeof entry !== "object") return true;
          const carton = entry as { licensePlateNumber?: unknown; quantity?: unknown };
          return (
            typeof carton.licensePlateNumber !== "string" ||
            !/^\d{8}$/.test(carton.licensePlateNumber) ||
            !Number.isInteger(Number(carton.quantity)) ||
            Number(carton.quantity) <= 0
          );
        });
        if (invalid) {
          console.error("Flagged invalid export carton.", { itemId: item.id });
          item.cartons = stored as typeof item.cartons;
        }
      }
      await client.query("COMMIT");
      await writePartition(system, { keepInvalidCartons: true });
      await exportStorageBinaries(resolved, system, storage);
      return {
        ok: true,
        outDir: resolved,
        exportedAt: canonicalNowIso(),
        users: system.users.length,
        sites: system.sites?.length ?? 0,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
    if (previousJson === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
    else process.env.SALTBOX_JSON_DATA_DIR = previousJson;
    if (previousSites === undefined) delete process.env.SALTBOX_SITE_DATABASE_DIR;
    else process.env.SALTBOX_SITE_DATABASE_DIR = previousSites;
  }
}

async function main() {
  try {
    const outDir = await assertExportTarget(
      argValue("--out") || argValue("--out-dir") || positionalArg(),
      hasFlag("--overwrite"),
    );
    const summary = await exportPostgresToJson(outDir, {
      overwrite: hasFlag("--overwrite"),
    });
    printJson(summary);
    process.exit(summary.ok ? 0 : 1);
  } catch (error) {
    fail(error instanceof Error ? error.message : "JSON export failed.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
