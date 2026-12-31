import {
  MIGRATIONS,
  applyLocalTimeouts,
  ensureDatabase,
  getPool,
  readTlsActive,
  requirePostgres,
  usesPostgres,
} from "@/backend/server/db";

export type HealthBody = {
  status: "ok" | "degraded";
  storage: "postgres" | "json-file";
  database: "connected" | "disconnected" | "not configured";
  ok?: boolean;
  latencyMs?: number;
  migrationsApplied?: number;
  migrationsExpected?: number;
  postgresVersion?: string;
  tlsActive?: boolean;
  serverTime?: string;
  error?: string;
};

export type HealthResult = {
  statusCode: number;
  body: HealthBody;
};

const SAFE_HEALTH_ERROR = "PostgreSQL is unreachable.";

export async function checkDatabaseHealth(): Promise<HealthResult> {
  if (!usesPostgres()) {
    if (requirePostgres()) {
      return {
        statusCode: 503,
        body: {
          status: "degraded",
          storage: "postgres",
          database: "disconnected",
          ok: false,
          error: "SALTBOX_REQUIRE_POSTGRES=true but DATABASE_URL is not set.",
        },
      };
    }
    return {
      statusCode: 200,
      body: {
        status: "ok",
        storage: "json-file",
        database: "not configured",
        ok: true,
      },
    };
  }

  try {
    await ensureDatabase();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await applyLocalTimeouts(client);
      const started = Date.now();
      await client.query("SELECT 1 AS ok");
      const latencyMs = Date.now() - started;
      const version = await client.query<{ server_version: string }>(
        "SHOW server_version",
      );
      const migrations = await client.query<{ id: string }>(
        "SELECT id FROM schema_migrations",
      );
      const appliedIds = new Set(migrations.rows.map((row) => row.id));
      const migrationsApplied = MIGRATIONS.filter((migration) =>
        appliedIds.has(migration.id),
      ).length;
      const tlsActive = await readTlsActive(client);
      const now = await client.query<{ now: string }>("SELECT now()::text AS now");
      await client.query("COMMIT");
      return {
        statusCode: 200,
        body: {
          status: "ok",
          storage: "postgres",
          database: "connected",
          ok: true,
          latencyMs,
          migrationsApplied,
          migrationsExpected: MIGRATIONS.length,
          postgresVersion: version.rows[0]?.server_version,
          tlsActive,
          serverTime: now.rows[0]?.now,
        },
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("PostgreSQL health check failed.", error);
    const message = error instanceof Error ? error.message : "";
    const pending = message.startsWith("Pending migrations require npm run db:migrate:");
    return {
      statusCode: 503,
      body: {
        status: "degraded",
        storage: "postgres",
        database: pending ? "connected" : "disconnected",
        ok: false,
        error: pending
          ? "Database migrations are pending. Run npm run db:migrate."
          : SAFE_HEALTH_ERROR,
      },
    };
  }
}
