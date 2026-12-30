import { describe, it, afterEach } from "mocha";
import { expect } from "chai";
import { checkDatabaseHealth } from "@/backend/server/db-health";
import {
  closePool,
  inspectDatabaseTls,
  requirePostgres,
  resetMigratedForTests,
  socketTlsActive,
} from "@/backend/server/db";
import { GET } from "@/app/api/health/route";

const ORIGINAL = {
  databaseUrl: process.env.DATABASE_URL,
  requirePostgres: process.env.SALTBOX_REQUIRE_POSTGRES,
};

async function restoreEnv() {
  if (ORIGINAL.databaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL.databaseUrl;
  if (ORIGINAL.requirePostgres === undefined) delete process.env.SALTBOX_REQUIRE_POSTGRES;
  else process.env.SALTBOX_REQUIRE_POSTGRES = ORIGINAL.requirePostgres;
  resetMigratedForTests();
  await closePool();
}

describe("database health and fail-closed guards", () => {
  afterEach(async () => {
    await restoreEnv();
  });

  it("returns JSON-mode health when DATABASE_URL is unset", async () => {
    delete process.env.DATABASE_URL;
    delete process.env.SALTBOX_REQUIRE_POSTGRES;
    await closePool();
    const result = await checkDatabaseHealth();
    expect(result.statusCode).to.equal(200);
    expect(result.body.status).to.equal("ok");
    expect(result.body.storage).to.equal("json-file");
    const response = await GET();
    expect(response.status).to.equal(200);
    const body = (await response.json()) as { storage: string };
    expect(body.storage).to.equal("json-file");
  });

  it("fails closed when SALTBOX_REQUIRE_POSTGRES=true and DATABASE_URL is missing", async () => {
    delete process.env.DATABASE_URL;
    process.env.SALTBOX_REQUIRE_POSTGRES = "true";
    expect(requirePostgres()).to.equal(true);
    const result = await checkDatabaseHealth();
    expect(result.statusCode).to.equal(503);
    expect(result.body.status).to.equal("degraded");
    expect(result.body.storage).to.equal("postgres");
    expect(result.body.database).to.equal("disconnected");
  });

  it("returns 503 degraded when Postgres is configured but unreachable", async () => {
    process.env.DATABASE_URL = "postgres://saltbox:saltbox@127.0.0.1:1/saltbox";
    delete process.env.SALTBOX_REQUIRE_POSTGRES;
    resetMigratedForTests();
    await closePool();
    const result = await checkDatabaseHealth();
    expect(result.statusCode).to.equal(503);
    expect(result.body.status).to.equal("degraded");
    expect(result.body.storage).to.equal("postgres");
    expect(result.body.database).to.equal("disconnected");
    expect(result.body.error).to.equal("PostgreSQL is unreachable.");
    expect(result.body.error).to.not.match(/127\.0\.0\.1|saltbox|ECONNREFUSED/i);
    const response = await GET();
    expect(response.status).to.equal(503);
    const body = (await response.json()) as { error?: string };
    expect(body.error).to.equal("PostgreSQL is unreachable.");
  });

  it("treats an encrypted client socket as TLS even when the backend proxy hides pg_stat_ssl", () => {
    expect(
      socketTlsActive({
        connection: { stream: { encrypted: true, getProtocol: () => "TLSv1.3" } },
      } as never),
    ).to.equal(true);
    expect(
      socketTlsActive({
        connection: { stream: { encrypted: false } },
      } as never),
    ).to.equal(false);
  });

  it("treats localhost URLs as TLS-optional and remote URLs as TLS-aware", () => {
    expect(inspectDatabaseTls("postgres://saltbox@127.0.0.1:5432/saltbox").localhost).to.equal(
      true,
    );
    const remote = inspectDatabaseTls(
      "postgres://user:pass@ep-example.us-east-2.aws.neon.tech/neondb?sslmode=require",
    );
    expect(remote.localhost).to.equal(false);
    expect(remote.tlsRequested).to.equal(true);
  });
});
