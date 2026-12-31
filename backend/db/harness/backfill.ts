import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PoolClient } from "pg";
import { InventorySystemSchema } from "@/lib/inventory-schema";
import {
  acquireAdvisoryLock,
  createPool,
  ensureDatabase,
  unpooledDatabaseUrl,
} from "@/backend/server/db";
import { loadSystem, saveSystem } from "@/backend/server/pg-store";
import { ensureDemoUsers, demoUsersDisabled } from "@/backend/server/seed";
import { canonicalNowIso } from "@/lib/datetime";
import { argValue, fail, hasFlag, printJson } from "@/backend/db/harness/cli";
import { loadSnapshotReadOnly } from "@/backend/db/harness/snapshot";
import { INVENTORY_TABLES } from "@/backend/db/harness/tables";
import { validateSnapshot } from "@/backend/db/harness/validate-snapshot";
import { syncSnapshotBinaries } from "@/backend/db/harness/binaries";

export type BackfillSummary = {
  ok: boolean;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  demoUsers: "kept" | "disabled";
  counts: Record<string, number>;
};

function jsonListEmpty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) && parsed.length === 0;
    } catch {
      return false;
    }
  }
  return value == null;
}

async function ledgerIsDefaultEmpty(client: PoolClient): Promise<boolean> {
  const result = await client.query<{
    next_ordinal: number;
    active_users: unknown;
    reservations: unknown;
  }>("SELECT next_ordinal, active_users, reservations FROM license_plate_ledger");
  if ((result.rowCount ?? 0) === 0) return true;
  if ((result.rowCount ?? 0) !== 1) return false;
  const row = result.rows[0];
  return (
    Number(row?.next_ordinal ?? -1) === 0 &&
    jsonListEmpty(row?.active_users) &&
    jsonListEmpty(row?.reservations)
  );
}

export async function targetIsEmpty(client: PoolClient): Promise<boolean> {
  for (const table of INVENTORY_TABLES) {
    if (table === "license_plate_ledger") {
      if (!(await ledgerIsDefaultEmpty(client))) return false;
      continue;
    }
    const result = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table}`,
    );
    if ((result.rows[0]?.n ?? 0) > 0) return false;
  }
  return true;
}

export async function countTables(
  client: PoolClient,
  tables: readonly string[] = INVENTORY_TABLES,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const result = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table}`,
    );
    counts[table] = result.rows[0]?.n ?? 0;
  }
  return counts;
}

export async function backfillFromSnapshot(options: {
  dataDir: string;
  dryRun?: boolean;
}): Promise<BackfillSummary> {
  const startedAt = canonicalNowIso();
  const validation = await validateSnapshot(options.dataDir);
  if (!validation.ok) {
    throw new Error(
      `Snapshot validation failed: ${validation.issues.map((entry) => entry.message).join("; ")}`,
    );
  }
  const loaded = await loadSnapshotReadOnly(options.dataDir);
  const system = InventorySystemSchema.parse(loaded.system);
  if (!demoUsersDisabled()) {
    await ensureDemoUsers(system);
  }
  const url = unpooledDatabaseUrl();
  if (!url) {
    throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is required for backfill.");
  }
  const pool = createPool(url);
  try {
    if (!options.dryRun) {
      await ensureDatabase(pool);
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await acquireAdvisoryLock(client, 1396789332);
      if (!(await targetIsEmpty(client))) {
        throw new Error("Refusing to overwrite a non-empty Postgres target.");
      }
      if (options.dryRun) {
        await client.query("ROLLBACK");
        return {
          ok: true,
          dryRun: true,
          startedAt,
          finishedAt: canonicalNowIso(),
          demoUsers: demoUsersDisabled() ? "disabled" : "kept",
          counts: {
            users: system.users.length,
            rooms: system.rooms.length,
            locations: system.locations.length,
            inventoryItems: system.inventoryItems.length,
            transactions: system.transactions.length,
            photos: system.photos.length,
            purchaseDocuments: system.purchaseDocuments.length,
          },
        };
      }
      await saveSystem(client, InventorySystemSchema.parse(system));
      await client.query(`
        INSERT INTO inventory_carton_mismatch_flags (inventory_item_id, sku, quantity, carton_quantity)
        SELECT item.id, item.sku, item.quantity, COALESCE((
          SELECT SUM((carton->>'quantity')::int)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item.cartons) = 'array' THEN item.cartons ELSE '[]'::jsonb END) AS carton
          WHERE carton->>'quantity' ~ '^[0-9]+$'
        ), 0)
        FROM inventory_items AS item
        WHERE jsonb_typeof(COALESCE(item.cartons, '[]'::jsonb)) = 'array'
          AND jsonb_array_length(COALESCE(item.cartons, '[]'::jsonb)) > 0
          AND COALESCE((
            SELECT SUM((carton->>'quantity')::int)
            FROM jsonb_array_elements(item.cartons) AS carton
            WHERE carton->>'quantity' ~ '^[0-9]+$'
          ), 0) <> item.quantity
        ON CONFLICT (inventory_item_id) DO UPDATE SET
          sku = EXCLUDED.sku,
          quantity = EXCLUDED.quantity,
          carton_quantity = EXCLUDED.carton_quantity,
          flagged_at = now()
      `);
      await syncSnapshotBinaries(options.dataDir, system);
      const roundTrip = await loadSystem(client);
      if (roundTrip.users.length !== system.users.length) {
        throw new Error("Backfill round-trip user count mismatch.");
      }
      const counts = await countTables(client);
      await client.query("COMMIT");
      return {
        ok: true,
        dryRun: false,
        startedAt,
        finishedAt: canonicalNowIso(),
        demoUsers: demoUsersDisabled() ? "disabled" : "kept",
        counts,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function main() {
  const dataDir =
    argValue("--data-dir") ||
    process.env.SALTBOX_JSON_DATA_DIR?.trim() ||
    path.join(process.cwd(), "data");
  try {
    const summary = await backfillFromSnapshot({
      dataDir,
      dryRun: hasFlag("--dry-run"),
    });
    printJson(summary);
    process.exit(summary.ok ? 0 : 1);
  } catch (error) {
    fail(error instanceof Error ? error.message : "Backfill failed.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
