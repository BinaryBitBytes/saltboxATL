import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { Pool, type PoolClient, type PoolConfig } from "pg";

export const MIGRATIONS = [
  { id: "001_init", file: "schema.sql" },
  { id: "002_inventory_attributes", file: "002_inventory_attributes.sql" },
  { id: "003_job_id_number", file: "003_job_id_number.sql" },
  { id: "004_cubing", file: "004_cubing.sql" },
  { id: "005_customer_orders", file: "005_customer_orders.sql" },
  { id: "006_roles_inbound_delivery", file: "006_roles_inbound_delivery.sql" },
  { id: "007_user_roles", file: "007_user_roles.sql" },
  { id: "008_divisions", file: "008_divisions.sql" },
  { id: "009_purchase_documents", file: "009_purchase_documents.sql" },
  { id: "010_location_nomenclature", file: "010_location_nomenclature.sql" },
  { id: "011_license_plate_numbers", file: "011_license_plate_numbers.sql" },
  { id: "012_bin_cartons", file: "012_bin_cartons.sql" },
  { id: "013_receiving_backorder", file: "013_receiving_backorder.sql" },
  { id: "014_site_databases", file: "014_site_databases.sql" },
  { id: "015_site_transfer_columns", file: "015_site_transfer_columns.sql" },
  { id: "016_user_site_access", file: "016_user_site_access.sql" },
  { id: "017_user_division_access", file: "017_user_division_access.sql" },
  { id: "018_cube_forced", file: "018_cube_forced.sql" },
  { id: "019_facility_transfers", file: "019_facility_transfers.sql" },
  { id: "020_inventory_zone", file: "020_inventory_zone.sql" },
  { id: "021_inventory_allocations", file: "021_inventory_allocations.sql" },
  { id: "022_data_integrity", file: "022_data_integrity.sql" },
  { id: "023_legacy_transaction_types", file: "023_legacy_transaction_types.sql" },
  { id: "024_actor_and_legacy_types", file: "024_actor_and_legacy_types.sql" },
  { id: "025_preserve_originals", file: "025_preserve_originals.sql" },
  { id: "026_site_scope_and_indexes", file: "026_site_scope_and_indexes.sql" },
  { id: "027_merge_carton_mismatch_flags", file: "027_merge_carton_mismatch_flags.sql" },
  { id: "028_location_code_ci_constraint", file: "028_location_code_ci_constraint.sql" },
] as const;

/** Distinct from the inventory write lock so migrations and writers do not share a key. */
export const MIGRATION_LOCK_KEY = 1396789333;
export const INVENTORY_LOCK_KEY = 1396789332;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);

let pool: Pool | undefined;
let migrated = false;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function databaseUrl(): string | undefined {
  const value = process.env.DATABASE_URL?.trim();
  return value || undefined;
}

/** Direct/unpooled URL for migrations and harness admin work. */
export function unpooledDatabaseUrl(): string | undefined {
  const value = process.env.DATABASE_URL_UNPOOLED?.trim();
  return value || databaseUrl();
}

export function usesPostgres(): boolean {
  return Boolean(databaseUrl());
}

export function assertStorageConfigured(): void {
  if (requirePostgres() && !usesPostgres()) {
    throw new Error(
      "SALTBOX_REQUIRE_POSTGRES=true but DATABASE_URL is not set. JSON file storage is disabled.",
    );
  }
}

/**
 * Explicit fail-closed switch. Production cutover should set this together
 * with DATABASE_URL. It is not inferred from NODE_ENV so `next build`,
 * local `next start`, and JSON-mode tests keep working without a database.
 */
export function requirePostgres(): boolean {
  return process.env.SALTBOX_REQUIRE_POSTGRES === "true";
}

export function isLocalDatabaseHost(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname.toLowerCase());
}

export type DatabaseTlsInspection = {
  hostname: string;
  localhost: boolean;
  sslmode: string | null;
  tlsRequested: boolean;
};

export function inspectDatabaseTls(connectionString: string): DatabaseTlsInspection {
  const parsed = new URL(connectionString);
  const sslmode = parsed.searchParams.get("sslmode");
  const localhost = isLocalDatabaseHost(parsed.hostname);
  return {
    hostname: parsed.hostname,
    localhost,
    sslmode,
    tlsRequested: Boolean(sslmode && TLS_MODES.has(sslmode)),
  };
}

export function assertDatabaseTls(connectionString: string): DatabaseTlsInspection {
  const inspection = inspectDatabaseTls(connectionString);
  if (inspection.localhost || inspection.tlsRequested) return inspection;
  const message =
    `Remote database host ${inspection.hostname} is missing TLS. ` +
    "Add sslmode=require (or verify-ca / verify-full) to the connection URL.";
  if (process.env.SALTBOX_REQUIRE_DB_TLS === "true") {
    throw new Error(message);
  }
  console.warn(message);
  return inspection;
}

function sslConfig(connectionString: string): PoolConfig["ssl"] {
  const sslmode = inspectDatabaseTls(connectionString).sslmode;
  if (!sslmode || sslmode === "disable") return undefined;
  if (sslmode === "verify-full" || sslmode === "verify-ca") {
    return { rejectUnauthorized: true };
  }
  if (sslmode === "require" || sslmode === "prefer" || sslmode === "allow") {
    return { rejectUnauthorized: false };
  }
  return undefined;
}

export function poolTimeouts() {
  return {
    max: envInt("SALTBOX_DB_POOL_MAX", 10),
    connectionTimeoutMillis: envInt("SALTBOX_DB_CONNECTION_TIMEOUT_MS", 10_000),
    idleTimeoutMillis: envInt("SALTBOX_DB_IDLE_TIMEOUT_MS", 30_000),
    statementTimeoutMs: envInt("SALTBOX_DB_STATEMENT_TIMEOUT_MS", 30_000),
    lockTimeoutMs: envInt("SALTBOX_DB_LOCK_TIMEOUT_MS", 10_000),
  };
}

export function createPool(connectionString: string): Pool {
  assertDatabaseTls(connectionString);
  const timeouts = poolTimeouts();
  const next = new Pool({
    connectionString,
    max: timeouts.max,
    connectionTimeoutMillis: timeouts.connectionTimeoutMillis,
    idleTimeoutMillis: timeouts.idleTimeoutMillis,
    ssl: sslConfig(connectionString),
  });
  next.on("error", (error) => {
    console.error("PostgreSQL pool idle client error.", error);
  });
  return next;
}

export function getPool(): Pool {
  const url = databaseUrl();
  if (!url) {
    throw new Error("DATABASE_URL is not set.");
  }
  if (!pool) {
    pool = createPool(url);
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (!pool) {
    migrated = false;
    return;
  }
  const current = pool;
  pool = undefined;
  migrated = false;
  await current.end();
}

export function resetMigratedForTests(): void {
  migrated = false;
}

function migrationSql(file: string): string {
  return fs.readFileSync(path.join(process.cwd(), "backend/db", file), "utf8");
}

type TlsStream = {
  encrypted?: boolean;
  authorized?: boolean;
  getProtocol?: () => string | null;
};

type TlsAwareClient = PoolClient & {
  ssl?: boolean;
  connection?: { stream?: TlsStream };
};

/**
 * Neon terminates TLS at the proxy, so `pg_stat_ssl` describes the
 * pooler-to-Postgres hop and can be false on an encrypted client socket.
 * Prefer the Node TLS socket state for the client connection.
 */
export function socketTlsActive(client: PoolClient): boolean {
  const stream = (client as TlsAwareClient).connection?.stream;
  if (!stream) return false;
  if (stream instanceof tls.TLSSocket) {
    return stream.encrypted === true && Boolean(stream.getProtocol());
  }
  return stream.encrypted === true && (stream.getProtocol == null || Boolean(stream.getProtocol()));
}

export async function readTlsActive(client: PoolClient): Promise<boolean> {
  if (socketTlsActive(client)) return true;
  const ssl = await client.query<{ ssl: boolean }>(
    "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
  );
  return ssl.rows[0]?.ssl === true;
}

export async function applyStatementTimeout(client: PoolClient): Promise<void> {
  const timeouts = poolTimeouts();
  await client.query("SELECT set_config('statement_timeout', $1, true)", [
    String(timeouts.statementTimeoutMs),
  ]);
}

export async function applyLockTimeout(client: PoolClient): Promise<void> {
  const timeouts = poolTimeouts();
  await client.query("SELECT set_config('lock_timeout', $1, true)", [
    String(timeouts.lockTimeoutMs),
  ]);
}

export async function applyLocalTimeouts(client: PoolClient): Promise<void> {
  await applyStatementTimeout(client);
  await applyLockTimeout(client);
}

/** Wait for the advisory lock without inheriting the short row-lock timeout. */
export async function acquireAdvisoryLock(
  client: PoolClient,
  key: number,
): Promise<void> {
  await applyStatementTimeout(client);
  await client.query("SELECT set_config('lock_timeout', '0', true)");
  try {
    await client.query("SELECT pg_advisory_xact_lock($1)", [key]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/timeout|canceling statement|lock/i.test(message)) {
      throw new Error("Timed out waiting for the inventory lock.");
    }
    throw error;
  }
  await applyLockTimeout(client);
}

export function autoMigrateEnabled(): boolean {
  const flag = process.env.SALTBOX_AUTO_MIGRATE?.trim();
  if (flag === "false") return false;
  if (flag === "true") return true;
  // Production Postgres fails closed unless an operator opts into runtime migration.
  if (process.env.SALTBOX_REQUIRE_POSTGRES === "true") return false;
  return true;
}

export async function pendingMigrationIds(client: PoolClient): Promise<string[]> {
  const tables = await client.query<{ exists: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists",
  );
  if (!tables.rows[0]?.exists) return MIGRATIONS.map((migration) => migration.id);
  const applied = await client.query<{ id: string }>("SELECT id FROM schema_migrations");
  const appliedIds = new Set(applied.rows.map((row) => row.id));
  return MIGRATIONS.map((migration) => migration.id).filter((id) => !appliedIds.has(id));
}

export async function ensureDatabase(
  target?: Pool,
  options: { migrate?: boolean } = {},
): Promise<void> {
  const active = target ?? (usesPostgres() ? getPool() : undefined);
  if (!active) return;
  const shouldMigrate = options.migrate === true || autoMigrateEnabled();
  if (!target && migrated && shouldMigrate) {
    const client = await active.connect();
    try {
      await warnIfLogOwner(client);
    } finally {
      client.release();
    }
    return;
  }
  const client = await active.connect();
  try {
    await client.query("BEGIN");
    await acquireAdvisoryLock(client, MIGRATION_LOCK_KEY);
    if (!shouldMigrate) {
      const pending = await pendingMigrationIds(client);
      await client.query("COMMIT");
      if (pending.length > 0) {
        throw new Error(
          `Pending migrations require npm run db:migrate: ${pending.join(", ")}`,
        );
      }
      await warnIfLogOwner(client);
      if (!target) migrated = true;
      return;
    }
    await client.query("SELECT set_config('statement_timeout', $1, true)", [
      process.env.SALTBOX_DB_MIGRATE_STATEMENT_TIMEOUT_MS?.trim() || "300000",
    ]);
    await client.query("SELECT set_config('lock_timeout', $1, true)", [
      process.env.SALTBOX_DB_MIGRATE_LOCK_TIMEOUT_MS?.trim() || "60000",
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    for (const migration of MIGRATIONS) {
      const applied = await client.query<{ id: string }>(
        "SELECT id FROM schema_migrations WHERE id = $1",
        [migration.id],
      );
      if (applied.rows.length > 0) continue;
      await client.query(migrationSql(migration.file));
      await client.query(
        "INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING",
        [migration.id],
      );
    }
    await client.query("COMMIT");
    await warnIfLogOwner(client);
    if (!target) migrated = true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function warnIfLogOwner(client: PoolClient): Promise<void> {
  const result = await client.query<{ role: string; owner: string; elevated: boolean }>(
    `SELECT current_user AS role,
            pg_get_userbyid(c.relowner) AS owner,
            (r.rolsuper OR pg_has_role(current_user, c.relowner, 'USAGE')) AS elevated
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_roles r ON r.rolname = current_user
     WHERE n.nspname = 'public' AND c.relname = 'inventory_transactions'`,
  );
  const row = result.rows[0];
  if (!row || !row.elevated) return;
  const message =
    `Database role ${row.role} owns inventory_transactions and can disable the append-only triggers. ` +
    "Connect the app as a non-owner role. See README.md.";
  if (process.env.SALTBOX_REQUIRE_APP_DB_ROLE === "true") {
    throw new Error(message);
  }
  if (
    process.env.NODE_ENV === "production" ||
    process.env.SALTBOX_REQUIRE_POSTGRES === "true"
  ) {
    console.warn(message);
  }
}

export async function withInventoryLock<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  await ensureDatabase();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await acquireAdvisoryLock(client, INVENTORY_LOCK_KEY);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
