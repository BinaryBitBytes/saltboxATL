import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, before } from "mocha";
import { expect } from "chai";
import {
  MIGRATIONS,
  closePool,
  createPool,
  databaseUrl,
  ensureDatabase,
  inspectDatabaseTls,
  resetMigratedForTests,
  unpooledDatabaseUrl,
} from "@/backend/server/db";
import { checkDatabaseHealth } from "@/backend/server/db-health";
import { checkConnectivity } from "@/backend/db/harness/check-connectivity";
import { backfillFromSnapshot } from "@/backend/db/harness/backfill";
import { exportPostgresToJson } from "@/backend/db/harness/export-json";
import { validateSnapshot } from "@/backend/db/harness/validate-snapshot";
import { verifyParity } from "@/backend/db/harness/verify-parity";
import { INVENTORY_TABLES } from "@/backend/db/harness/tables";
import { writeLegacyFixture } from "@/test/harness/fixture";
import { GET } from "@/app/api/health/route";

const live = Boolean(process.env.DATABASE_URL?.trim());

async function truncateInventory(): Promise<void> {
  const url = unpooledDatabaseUrl();
  if (!url) throw new Error("DATABASE_URL is required.");
  const pool = createPool(url);
  try {
    await ensureDatabase(pool);
    await pool.query(`TRUNCATE ${INVENTORY_TABLES.join(", ")} CASCADE`);
  } finally {
    await pool.end();
  }
}

(live ? describe : describe.skip)("live cloud database status and harness round-trip", function () {
  this.timeout(60_000);

  before(async () => {
    resetMigratedForTests();
    await closePool();
    const url = unpooledDatabaseUrl();
    if (!url) throw new Error("DATABASE_URL is required.");
    const pool = createPool(url);
    try {
      await ensureDatabase(pool);
    } finally {
      await pool.end();
    }
  });

  it("verifies pooled and unpooled connectivity, version, migrations, TLS, and advisory locks", async () => {
    const report = await checkConnectivity();
    expect(report.ok, JSON.stringify(report)).to.equal(true);
    expect(report.pooled.latencyMs).to.be.a("number");
    expect(report.unpooled.latencyMs).to.be.a("number");
    expect(report.pooled.versionNum ?? 0).to.be.at.least(160000);
    expect(report.pooled.migrationsMissing ?? []).to.deep.equal([]);
    for (const migration of MIGRATIONS) {
      expect(report.unpooled.migrationsApplied ?? []).to.include(migration.id);
    }
    expect(report.pooled.advisoryLock).to.equal(true);
    const pooledUrl = databaseUrl();
    expect(pooledUrl).to.be.a("string");
    const tls = inspectDatabaseTls(pooledUrl!);
    if (!tls.localhost) {
      expect(report.pooled.tlsActive).to.equal(true);
    } else {
      expect(report.pooled.tlsActive).to.be.a("boolean");
    }
  });

  it("reruns migrations idempotently", async () => {
    const url = unpooledDatabaseUrl();
    const pool = createPool(url!);
    try {
      await ensureDatabase(pool);
      await ensureDatabase(pool);
      const applied = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM schema_migrations",
      );
      expect(applied.rows[0]?.n ?? 0).to.be.at.least(MIGRATIONS.length);
    } finally {
      await pool.end();
    }
  });

  it("returns live /api/health postgres connected status", async () => {
    const health = await checkDatabaseHealth();
    expect(health.statusCode).to.equal(200);
    expect(health.body.status).to.equal("ok");
    expect(health.body.storage).to.equal("postgres");
    expect(health.body.database).to.equal("connected");
    const response = await GET();
    expect(response.status).to.equal(200);
    const body = (await response.json()) as { storage: string; database: string };
    expect(body.storage).to.equal("postgres");
    expect(body.database).to.equal("connected");
  });

  it("round-trips a validated snapshot through backfill, parity, and JSON export", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-live-src-"));
    const outDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-live-out-"));
    try {
      await writeLegacyFixture(dataDir);
      const validation = await validateSnapshot(dataDir);
      expect(validation.ok, validation.issues.map((issue) => issue.message).join("; ")).to.equal(
        true,
      );
      await truncateInventory();
      const dryRun = await backfillFromSnapshot({ dataDir, dryRun: true });
      expect(dryRun.ok).to.equal(true);
      expect(dryRun.dryRun).to.equal(true);
      const filled = await backfillFromSnapshot({ dataDir, dryRun: false });
      expect(filled.ok).to.equal(true);
      try {
        await backfillFromSnapshot({ dataDir, dryRun: false });
        expect.fail("second backfill should refuse a non-empty target");
      } catch (error) {
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.match(/non-empty/);
      }
      const parity = await verifyParity({ dataDir });
      expect(parity.ok, JSON.stringify(parity.diffs)).to.equal(true);
      expect(parity.diffs).to.have.length(0);
      const exported = await exportPostgresToJson(outDir);
      expect(exported.ok).to.equal(true);
      await cp(path.join(dataDir, "purchase-documents"), path.join(outDir, "purchase-documents"), {
        recursive: true,
      });
      await cp(path.join(dataDir, "photos"), path.join(outDir, "photos"), { recursive: true });
      const revalidated = await validateSnapshot(outDir);
      expect(
        revalidated.ok,
        revalidated.issues.map((issue) => issue.message).join("; "),
      ).to.equal(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
