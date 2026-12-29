import { pathToFileURL } from "node:url";
import {
  MIGRATIONS,
  applyLocalTimeouts,
  createPool,
  databaseUrl,
  inspectDatabaseTls,
  unpooledDatabaseUrl,
} from "@/backend/server/db";
import { fail, printJson } from "@/backend/db/harness/cli";

export type EndpointCheck = {
  role: "pooled" | "unpooled";
  ok: boolean;
  latencyMs?: number;
  postgresVersion?: string;
  versionNum?: number;
  tlsActive?: boolean;
  sslmode?: string | null;
  migrationsApplied?: string[];
  migrationsMissing?: string[];
  advisoryLock?: boolean;
  error?: string;
};

export type ConnectivityReport = {
  ok: boolean;
  pooled: EndpointCheck;
  unpooled: EndpointCheck;
};

async function checkEndpoint(
  role: "pooled" | "unpooled",
  connectionString: string,
): Promise<EndpointCheck> {
  const pool = createPool(connectionString);
  const tls = inspectDatabaseTls(connectionString);
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await applyLocalTimeouts(client);
      const started = Date.now();
      await client.query("SELECT 1 AS ok");
      const latencyMs = Date.now() - started;
      const version = await client.query<{ server_version: string }>("SHOW server_version");
      const versionNum = await client.query<{ server_version_num: string }>(
        "SHOW server_version_num",
      );
      const ssl = await client.query<{ ssl: boolean }>(
        "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
      );
      await client.query("SELECT pg_advisory_xact_lock($1)", [1396789333]);
      const applied = await client.query<{ id: string }>(
        "SELECT id FROM schema_migrations ORDER BY id",
      );
      await client.query("COMMIT");
      const appliedIds = applied.rows.map((row) => row.id);
      const missing = MIGRATIONS.map((migration) => migration.id).filter(
        (id) => !appliedIds.includes(id),
      );
      const versionNumber = Number(versionNum.rows[0]?.server_version_num ?? 0);
      const tlsActive = ssl.rows[0]?.ssl === true;
      const remoteNeedsTls = !tls.localhost;
      const ok =
        missing.length === 0 &&
        versionNumber >= 160000 &&
        (!remoteNeedsTls || tlsActive);
      return {
        role,
        ok,
        latencyMs,
        postgresVersion: version.rows[0]?.server_version,
        versionNum: versionNumber,
        tlsActive,
        sslmode: tls.sslmode,
        migrationsApplied: appliedIds,
        migrationsMissing: missing,
        advisoryLock: true,
        error: ok
          ? undefined
          : missing.length > 0
            ? `Missing migrations: ${missing.join(", ")}`
            : versionNumber < 160000
              ? `PostgreSQL ${version.rows[0]?.server_version} is older than 16.`
              : "TLS is required for remote database hosts.",
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    return {
      role,
      ok: false,
      sslmode: tls.sslmode,
      error: error instanceof Error ? error.message : "Connection failed.",
    };
  } finally {
    await pool.end();
  }
}

export async function checkConnectivity(): Promise<ConnectivityReport> {
  const pooledUrl = databaseUrl();
  const unpooledUrl = unpooledDatabaseUrl();
  if (!pooledUrl) {
    throw new Error("DATABASE_URL is not set.");
  }
  if (!unpooledUrl) {
    throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is not set.");
  }
  const pooled = await checkEndpoint("pooled", pooledUrl);
  const unpooled = await checkEndpoint("unpooled", unpooledUrl);
  return {
    ok: pooled.ok && unpooled.ok,
    pooled,
    unpooled,
  };
}

async function main() {
  try {
    const report = await checkConnectivity();
    printJson(report);
    process.exit(report.ok ? 0 : 1);
  } catch (error) {
    fail(error instanceof Error ? error.message : "Connectivity check failed.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
