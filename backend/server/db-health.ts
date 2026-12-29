import {
  MIGRATIONS,
  applyLocalTimeouts,
  ensureDatabase,
  getPool,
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

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "PostgreSQL is unreachable.";
}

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
      const migrations = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM schema_migrations",
      );
      const ssl = await client.query<{ ssl: boolean }>(
        "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
      );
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
          migrationsApplied: migrations.rows[0]?.n ?? 0,
          migrationsExpected: MIGRATIONS.length,
          postgresVersion: version.rows[0]?.server_version,
          tlsActive: ssl.rows[0]?.ssl === true,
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
    return {
      statusCode: 503,
      body: {
        status: "degraded",
        storage: "postgres",
        database: "disconnected",
        ok: false,
        error: errorMessage(error),
      },
    };
  }
}
