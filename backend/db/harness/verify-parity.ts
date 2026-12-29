import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { InventorySystemSchema, type InventorySystem } from "@/lib/inventory-schema";
import { asDivision } from "@/lib/divisions";
import { parseSiteDatabase } from "@/lib/sites/database";
import {
  applyLocalTimeouts,
  createPool,
  ensureDatabase,
  unpooledDatabaseUrl,
} from "@/backend/server/db";
import { loadSystem } from "@/backend/server/pg-store";
import { demoUsersDisabled, ensureDemoUsers } from "@/backend/server/seed";
import { DEMO_ACCOUNTS } from "@/lib/auth/demo-accounts";
import { argValue, fail, printJson } from "@/backend/db/harness/cli";
import { loadSnapshotReadOnly } from "@/backend/db/harness/snapshot";
import { countTables } from "@/backend/db/harness/backfill";
import { validateSnapshot, type BinaryManifestEntry } from "@/backend/db/harness/validate-snapshot";

export type ParityDiff = {
  path: string;
  message: string;
};

export type ParityReport = {
  ok: boolean;
  diffs: ParityDiff[];
  sourceCounts: Record<string, number>;
  postgresCounts: Record<string, number>;
  tableCounts: Record<string, number>;
  sourceHash: string;
  postgresHash: string;
  jsonbParity: boolean;
  binaryParity: boolean;
  notes: string[];
};

const ENTITY_KEYS = [
  "users",
  "rooms",
  "locations",
  "inventoryItems",
  "transactions",
  "photos",
  "purchaseOrders",
  "purchaseDocuments",
  "receivingOrders",
  "shippingOrders",
  "customerOrders",
  "itemCubes",
  "sites",
  "buildings",
  "zones",
  "aisles",
  "bays",
  "trailers",
  "licensePlates",
  "containers",
  "siteTransfers",
  "facilityTransfers",
  "allocations",
] as const;

function redactUsers(system: InventorySystem): InventorySystem {
  return {
    ...system,
    users: system.users.map((user) => ({ ...user, passwordHash: "[redacted]" })),
  };
}

function collectionSortKey(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  if (typeof record.id === "string") return `id:${record.id}`;
  if (typeof record.sku === "string") return `sku:${record.sku}`;
  if (typeof record.code === "string") return `code:${record.code}`;
  return JSON.stringify(record);
}

function stampDivision(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stampDivision);
  if (value && typeof value === "object") {
    const record = { ...(value as Record<string, unknown>) };
    if ("id" in record || ("sku" in record && "cubicInches" in record)) {
      record.division = asDivision(record.division);
    }
    for (const [key, entry] of Object.entries(record)) {
      record[key] = stampDivision(entry);
    }
    return record;
  }
  return value;
}

function normalizeValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const instant = Date.parse(value);
    if (!Number.isNaN(instant) && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
      return new Date(instant).toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map(normalizeValue)
      .sort((left, right) => collectionSortKey(left).localeCompare(collectionSortKey(right)));
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key, entry]) => key !== "passwordHash" && entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, entry === null ? null : normalizeValue(entry)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export function canonicalizeSystem(system: InventorySystem): InventorySystem {
  const parsed = InventorySystemSchema.parse(system);
  parsed.siteTransfers = parsed.siteTransfers ?? [];
  parsed.facilityTransfers = parsed.facilityTransfers ?? [];
  parsed.allocations = parsed.allocations ?? [];
  for (const document of parsed.purchaseDocuments) {
    if (document.inboundLoadId === undefined) document.inboundLoadId = null;
  }
  return stampDivision(redactUsers(parsed)) as InventorySystem;
}

export function canonicalSystemHash(system: InventorySystem): string {
  const normalized = normalizeValue(canonicalizeSystem(system));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function entityCounts(system: InventorySystem): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of ENTITY_KEYS) {
    const value = system[key];
    counts[key] = Array.isArray(value) ? value.length : 0;
  }
  return counts;
}

function binaryKey(entry: BinaryManifestEntry): string {
  return `${entry.kind}:${entry.id}:${entry.sha256}:${entry.size}`;
}

export async function verifyParity(options: {
  dataDir: string;
  compareDir?: string;
}): Promise<ParityReport> {
  const sourceValidation = await validateSnapshot(options.dataDir);
  if (!sourceValidation.ok) {
    throw new Error(
      `Source snapshot is invalid: ${sourceValidation.issues.map((entry) => entry.message).join("; ")}`,
    );
  }
  const source = await loadSnapshotReadOnly(options.dataDir);
  const url = unpooledDatabaseUrl();
  if (!url) {
    throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is required for parity verification.");
  }
  const pool = createPool(url);
  const diffs: ParityDiff[] = [];
  const notes = [
    "inventory_transactions.division is mapped by mapTransaction and written by saveSystem.",
    "Password hashes are redacted from parity reports.",
  ];
  try {
    await ensureDatabase(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await applyLocalTimeouts(client);
      const postgres = await loadSystem(client);
      const tableCounts = await countTables(client);
      const payloads = await client.query<{ payload: unknown }>(
        "SELECT payload FROM site_databases ORDER BY database_name",
      );
      await client.query("COMMIT");

      const expected = InventorySystemSchema.parse(structuredClone(source.system));
      const sourceEmails = new Set(expected.users.map((user) => user.email));
      if (!demoUsersDisabled()) {
        await ensureDemoUsers(expected);
        const demoEmails = new Set(DEMO_ACCOUNTS.map((account) => account.email));
        expected.users = expected.users.map((user) => {
          if (sourceEmails.has(user.email) || !demoEmails.has(user.email)) return user;
          return postgres.users.find((entry) => entry.email === user.email) ?? user;
        });
      }
      const sourceCounts = entityCounts(expected);
      const postgresCounts = entityCounts(postgres);
      for (const key of ENTITY_KEYS) {
        if (sourceCounts[key] !== postgresCounts[key]) {
          diffs.push({
            path: key,
            message: `Count mismatch: JSON ${sourceCounts[key]} vs Postgres ${postgresCounts[key]}.`,
          });
        }
      }

      const sourceHash = canonicalSystemHash(expected);
      const postgresHash = canonicalSystemHash(postgres);
      if (sourceHash !== postgresHash) {
        diffs.push({
          path: "canonicalHash",
          message: "Canonical snapshot hash does not match Postgres state.",
        });
      }

      let jsonbParity = true;
      for (const row of payloads.rows) {
        const document = parseSiteDatabase(row.payload);
        const items = postgres.inventoryItems.filter((item) =>
          document.inventoryItems.some((entry) => entry.id === item.id),
        );
        if (items.length !== document.inventoryItems.length) {
          jsonbParity = false;
          diffs.push({
            path: `site_databases.${document.databaseName}`,
            message: "JSONB inventory item count does not match normalized inventory_items.",
          });
        }
        const missingDivision = document.transactions.filter((txn) => !txn.division);
        if (missingDivision.length > 0) {
          notes.push(
            `${document.databaseName} has ${missingDivision.length} transactions without an explicit division; mapper defaults apply.`,
          );
        }
      }

      let binaryParity = true;
      if (options.compareDir) {
        const exported = await validateSnapshot(options.compareDir);
        const left = sourceValidation.binaries.map(binaryKey).sort();
        const right = exported.binaries.map(binaryKey).sort();
        if (JSON.stringify(left) !== JSON.stringify(right)) {
          binaryParity = false;
          diffs.push({
            path: "binaries",
            message: "Binary SHA-256 manifests differ between source and exported snapshots.",
          });
        }
      }

      return {
        ok: diffs.length === 0,
        diffs,
        sourceCounts,
        postgresCounts,
        tableCounts,
        sourceHash,
        postgresHash,
        jsonbParity,
        binaryParity,
        notes,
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
    const report = await verifyParity({
      dataDir,
      compareDir: argValue("--compare-dir"),
    });
    printJson(report);
    process.exit(report.ok ? 0 : 1);
  } catch (error) {
    fail(error instanceof Error ? error.message : "Parity verification failed.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
