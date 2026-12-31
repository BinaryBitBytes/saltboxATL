import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { InventorySystemSchema, type InventorySystem } from "@/lib/inventory-schema";
import { asDivision } from "@/lib/divisions";
import { parseSiteDatabase, partitionSiteDatabases } from "@/lib/sites/database";
import {
  applyLocalTimeouts,
  createPool,
  ensureDatabase,
  unpooledDatabaseUrl,
} from "@/backend/server/db";
import { loadNormalizedSystem } from "@/backend/server/pg-store";
import { demoUsersDisabled } from "@/backend/server/seed";
import { DEMO_ACCOUNTS } from "@/lib/auth/demo-accounts";
import { argValue, fail, printJson } from "@/backend/db/harness/cli";
import { loadSnapshotReadOnly } from "@/backend/db/harness/snapshot";
import { countTables } from "@/backend/db/harness/backfill";
import { PARITY_TABLES } from "@/backend/db/harness/tables";
import { validateSnapshot } from "@/backend/db/harness/validate-snapshot";
import { storageBinaryManifest } from "@/backend/db/harness/binaries";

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
  seededDemoUsers: string[];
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

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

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
  if (typeof record.databaseName === "string") return `db:${record.databaseName}`;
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

const PARITY_IGNORED_KEYS = new Set<string>(["storeVersion"]);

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
      .filter(
        ([key, entry]) =>
          key !== "passwordHash" &&
          !PARITY_IGNORED_KEYS.has(key) &&
          entry !== undefined &&
          entry !== null,
      )
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, normalizeValue(entry)]);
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
  for (const txn of parsed.transactions) {
    txn.cubeForced = txn.cubeForced === true;
    txn.actorKind = txn.actorKind ?? "system";
    txn.actorUserId = txn.actorUserId ?? null;
    txn.siteId = txn.siteId ?? null;
  }
  for (const item of parsed.inventoryItems) {
    item.cubeForced = item.cubeForced === true;
    item.version = item.version ?? 1;
    item.manufacturer = item.manufacturer ?? "";
    item.color = item.color ?? null;
    item.cartons = item.cartons ?? [];
  }
  for (const location of parsed.locations) {
    location.isActive = location.isActive !== false;
  }
  return stampDivision(redactUsers(parsed)) as InventorySystem;
}

function canonicalizeSiteDocument(document: ReturnType<typeof parseSiteDatabase>) {
  const next = parseSiteDatabase(document);
  for (const txn of next.transactions) {
    txn.cubeForced = txn.cubeForced === true;
    txn.division = asDivision(txn.division);
    txn.actorKind = txn.actorKind ?? "system";
    txn.actorUserId = txn.actorUserId ?? null;
    txn.siteId = txn.siteId ?? null;
  }
  for (const item of next.inventoryItems) {
    item.cubeForced = item.cubeForced === true;
    item.division = asDivision(item.division);
    item.version = item.version ?? 1;
  }
  return stampDivision(next) as ReturnType<typeof parseSiteDatabase>;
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

function binaryKey(entry: { kind: string; id: string; sha256: string; size: number }): string {
  return `${entry.kind}:${entry.id}:${entry.sha256}:${entry.size}`;
}

function passwordDigests(system: InventorySystem): Map<string, string> {
  return new Map(system.users.map((user) => [user.email, sha256Text(user.passwordHash)]));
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
    "Normalized tables are compared without the site_databases JSONB overlay.",
    "Password hashes are compared as SHA-256 digests and never printed.",
  ];
  try {
    await ensureDatabase(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await applyLocalTimeouts(client);
      const postgres = await loadNormalizedSystem(client);
      const tableCounts = await countTables(client, PARITY_TABLES);
      const payloads = await client.query<{ database_name: string; payload: unknown }>(
        "SELECT database_name, payload FROM site_databases ORDER BY database_name",
      );
      const passwordRows = await client.query<{ email: string; password_hash: string }>(
        "SELECT email, password_hash FROM users ORDER BY email",
      );
      await client.query("COMMIT");

      const expected = InventorySystemSchema.parse(structuredClone(source.system));
      const sourceEmails = new Set(expected.users.map((user) => user.email));
      const demoEmails = new Set(DEMO_ACCOUNTS.map((account) => account.email));
      const seededDemoUsers = postgres.users
        .filter((user) => demoEmails.has(user.email) && !sourceEmails.has(user.email))
        .map((user) => user.email)
        .sort();
      if (seededDemoUsers.length > 0) {
        notes.push(`Seeded demo users present in Postgres: ${seededDemoUsers.join(", ")}`);
      }

      const comparablePostgres: InventorySystem = {
        ...postgres,
        users: postgres.users.filter(
          (user) => sourceEmails.has(user.email) || !demoEmails.has(user.email) || demoUsersDisabled(),
        ),
      };
      if (demoUsersDisabled()) {
        comparablePostgres.users = postgres.users;
      } else {
        comparablePostgres.users = postgres.users.filter((user) => sourceEmails.has(user.email));
      }
      for (const user of postgres.users) {
        const expectedDemo = !demoUsersDisabled() && demoEmails.has(user.email);
        if (!sourceEmails.has(user.email) && !expectedDemo) {
          diffs.push({
            path: `users.${user.email}`,
            message: "Postgres contains a user who is not in the source snapshot or the expected demo-user set.",
          });
        }
      }

      const sourceCounts = entityCounts(expected);
      const postgresCounts = entityCounts(comparablePostgres);
      for (const key of ENTITY_KEYS) {
        if (sourceCounts[key] !== postgresCounts[key]) {
          diffs.push({
            path: key,
            message: `Count mismatch: JSON ${sourceCounts[key]} vs Postgres ${postgresCounts[key]}.`,
          });
        }
      }

      const sourceHash = canonicalSystemHash(expected);
      const postgresHash = canonicalSystemHash(comparablePostgres);
      if (sourceHash !== postgresHash) {
        diffs.push({
          path: "canonicalHash",
          message: "Canonical snapshot hash does not match normalized Postgres tables.",
        });
      }

      const sourceDigests = passwordDigests(expected);
      for (const row of passwordRows.rows) {
        if (!sourceEmails.has(row.email)) continue;
        const expectedDigest = sourceDigests.get(row.email);
        if (!expectedDigest || expectedDigest !== sha256Text(row.password_hash)) {
          diffs.push({
            path: `users.${row.email}.passwordHash`,
            message: "Password hash digest does not match the source snapshot.",
          });
        }
      }

      let jsonbParity = true;
      const partitioned = partitionSiteDatabases(comparablePostgres);
      const expectedSiteNames = new Set(
        partitionSiteDatabases(expected).map((entry) => entry.databaseName),
      );
      const payloadNames = new Set(payloads.rows.map((row) => row.database_name));
      for (const name of expectedSiteNames) {
        if (!payloadNames.has(name)) {
          jsonbParity = false;
          diffs.push({
            path: `site_databases.${name}`,
            message: "Expected site_databases row is missing.",
          });
        }
      }
      for (const name of payloadNames) {
        if (!expectedSiteNames.has(name)) {
          jsonbParity = false;
          diffs.push({
            path: `site_databases.${name}`,
            message: "Unexpected extra site_databases row.",
          });
        }
      }
      for (const row of payloads.rows) {
        const document = parseSiteDatabase(row.payload);
        const normalized = partitioned.find((entry) => entry.databaseName === document.databaseName);
        if (!normalized) {
          jsonbParity = false;
          diffs.push({
            path: `site_databases.${document.databaseName}`,
            message: "JSONB site payload has no matching normalized site partition.",
          });
          continue;
        }
        const left = JSON.stringify(normalizeValue(canonicalizeSiteDocument(document)));
        const right = JSON.stringify(normalizeValue(canonicalizeSiteDocument(normalized)));
        if (left !== right) {
          jsonbParity = false;
          diffs.push({
            path: `site_databases.${document.databaseName}`,
            message: "JSONB site payload does not match normalized table values.",
          });
        }
      }

      if (tableCounts.divisions !== 2) {
        diffs.push({
          path: "divisions",
          message: `Expected 2 division rows, found ${tableCounts.divisions ?? 0}.`,
        });
      }
      if ((tableCounts.schema_migrations ?? 0) < 21) {
        diffs.push({
          path: "schema_migrations",
          message: "schema_migrations is missing applied Saltbox migrations.",
        });
      }

      let binaryParity = true;
      if (sourceValidation.binaries.length > 0) {
        try {
          const stored = await storageBinaryManifest(comparablePostgres);
          const left = sourceValidation.binaries.map(binaryKey).sort();
          const right = stored.map(binaryKey).sort();
          if (JSON.stringify(left) !== JSON.stringify(right)) {
            binaryParity = false;
            diffs.push({
              path: "binaries",
              message: "Binary SHA-256 manifests differ between the snapshot and active storage.",
            });
          }
        } catch (error) {
          binaryParity = false;
          diffs.push({
            path: "binaries",
            message: error instanceof Error ? error.message : "Binary storage could not be read.",
          });
        }
      }
      if (options.compareDir) {
        const exported = await validateSnapshot(options.compareDir);
        const left = sourceValidation.binaries.map(binaryKey).sort();
        const right = exported.binaries.map(binaryKey).sort();
        if (JSON.stringify(left) !== JSON.stringify(right)) {
          binaryParity = false;
          diffs.push({
            path: "binaries.export",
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
        seededDemoUsers,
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
