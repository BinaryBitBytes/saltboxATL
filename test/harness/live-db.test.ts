import { mkdtemp, rm } from "node:fs/promises";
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
import { readFromPostgres } from "@/backend/server/pg-store";
import { GET } from "@/app/api/health/route";

const live = Boolean(process.env.DATABASE_URL?.trim());

async function truncateInventory(): Promise<void> {
  const url = unpooledDatabaseUrl();
  if (!url) throw new Error("DATABASE_URL is required.");
  const pool = createPool(url);
  try {
    await ensureDatabase(pool);
    await pool.query(
      "ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only_truncate",
    );
    await pool.query(
      "ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only",
    );
    await pool.query(`TRUNCATE ${INVENTORY_TABLES.join(", ")} CASCADE`);
  } finally {
    await pool.query(
      "ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only",
    ).catch(() => undefined);
    await pool.query(
      "ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only_truncate",
    ).catch(() => undefined);
    await pool.end();
  }
}

async function resetToFreshlyMigrated(): Promise<void> {
  const url = unpooledDatabaseUrl();
  if (!url) throw new Error("DATABASE_URL is required.");
  const pool = createPool(url);
  try {
    await ensureDatabase(pool);
    const tables = INVENTORY_TABLES.filter((table) => table !== "license_plate_ledger");
    await pool.query(
      "ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only_truncate",
    );
    await pool.query(
      "ALTER TABLE inventory_transactions DISABLE TRIGGER inventory_transactions_append_only",
    );
    await pool.query(`TRUNCATE ${tables.join(", ")} CASCADE`);
    await pool.query(`
      INSERT INTO license_plate_ledger (id, next_ordinal, active_users, reservations)
      VALUES (1, 0, '[]'::jsonb, '[]'::jsonb)
      ON CONFLICT (id) DO UPDATE
      SET next_ordinal = 0, active_users = '[]'::jsonb, reservations = '[]'::jsonb
    `);
  } finally {
    await pool.query(
      "ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only",
    ).catch(() => undefined);
    await pool.query(
      "ALTER TABLE inventory_transactions ENABLE TRIGGER inventory_transactions_append_only_truncate",
    ).catch(() => undefined);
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

  it("backfills a freshly migrated database that still has the default license plate ledger", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-live-fresh-"));
    try {
      await writeLegacyFixture(dataDir);
      await resetToFreshlyMigrated();
      const url = unpooledDatabaseUrl();
      const pool = createPool(url!);
      try {
        const ledger = await pool.query<{ n: number; next_ordinal: number }>(
          "SELECT count(*)::int AS n, min(next_ordinal)::int AS next_ordinal FROM license_plate_ledger",
        );
        expect(ledger.rows[0]?.n).to.equal(1);
        expect(ledger.rows[0]?.next_ordinal).to.equal(0);
        const migrationsBefore = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM schema_migrations",
        );
        const dryRun = await backfillFromSnapshot({ dataDir, dryRun: true });
        expect(dryRun.ok).to.equal(true);
        expect(dryRun.dryRun).to.equal(true);
        const migrationsAfter = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM schema_migrations",
        );
        expect(migrationsAfter.rows[0]?.n).to.equal(migrationsBefore.rows[0]?.n);
        const usersAfterDryRun = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM users",
        );
        expect(usersAfterDryRun.rows[0]?.n).to.equal(0);
      } finally {
        await pool.end();
      }
      const filled = await backfillFromSnapshot({ dataDir, dryRun: false });
      expect(filled.ok).to.equal(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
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
      const exported = await exportPostgresToJson(outDir, { overwrite: true });
      expect(exported.ok).to.equal(true);
      const revalidated = await validateSnapshot(outDir);
      expect(
        revalidated.ok,
        revalidated.issues.map((issue) => issue.message).join("; "),
      ).to.equal(true);
      expect(revalidated.issues.some((issue) => issue.code === "binary-missing")).to.equal(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("fails verify when Postgres has an unexpected non-demo user", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-live-user-"));
    try {
      await writeLegacyFixture(dataDir);
      await truncateInventory();
      await backfillFromSnapshot({ dataDir, dryRun: false });
      const url = unpooledDatabaseUrl();
      const pool = createPool(url!);
      try {
        await pool.query(
          `INSERT INTO users (id, name, username, email, password_hash, role, is_active, division)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa88",
            "Unexpected User",
            "unexpected",
            "unexpected@example.com",
            "scrypt:not-a-real-hash",
            "user",
            true,
            "hyperscale",
          ],
        );
        const report = await verifyParity({ dataDir });
        expect(report.ok).to.equal(false);
        expect(report.diffs.some((diff) => diff.path === "users.unexpected@example.com")).to.equal(
          true,
        );
      } finally {
        await pool.query("DELETE FROM users WHERE email = $1", ["unexpected@example.com"]);
        await pool.end();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("fails jsonbParity when Postgres has an extra site and matching site_databases row", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-live-extra-site-"));
    try {
      await writeLegacyFixture(dataDir);
      await truncateInventory();
      await backfillFromSnapshot({ dataDir, dryRun: false });
      const url = unpooledDatabaseUrl();
      const pool = createPool(url!);
      const extraSiteId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa77";
      const extraName = "saltbox_hyperscale_zulu";
      try {
        await pool.query(
          `INSERT INTO sites (id, division, codename, state, city, name, database_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [extraSiteId, "hyperscale", "ZULU", "GA", "Atlanta", "Zulu Extra", extraName],
        );
        await pool.query(
          `INSERT INTO site_databases (database_name, site_id, division, payload)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [
            extraName,
            extraSiteId,
            "hyperscale",
            JSON.stringify({
              databaseName: extraName,
              siteId: extraSiteId,
              division: "hyperscale",
              rooms: [],
              locations: [],
              buildings: [],
              zones: [],
              aisles: [],
              bays: [],
              trailers: [],
              licensePlates: [],
              containers: [],
              inventoryItems: [],
              transactions: [],
            }),
          ],
        );
        const report = await verifyParity({ dataDir });
        expect(report.ok).to.equal(false);
        expect(report.jsonbParity).to.equal(false);
        expect(report.diffs.some((diff) => diff.path === `site_databases.${extraName}`)).to.equal(
          true,
        );
      } finally {
        await pool.query("DELETE FROM site_databases WHERE database_name = $1", [extraName]);
        await pool.query("DELETE FROM sites WHERE id = $1", [extraSiteId]);
        await pool.end();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("fails verify when a site_databases row is missing", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-live-site-"));
    try {
      await writeLegacyFixture(dataDir);
      await truncateInventory();
      await backfillFromSnapshot({ dataDir, dryRun: false });
      const url = unpooledDatabaseUrl();
      const pool = createPool(url!);
      try {
        const deleted = await pool.query(
          "DELETE FROM site_databases WHERE database_name = (SELECT database_name FROM site_databases ORDER BY database_name LIMIT 1) RETURNING database_name",
        );
        expect(deleted.rowCount).to.equal(1);
        const report = await verifyParity({ dataDir });
        expect(report.ok).to.equal(false);
        expect(report.jsonbParity).to.equal(false);
      } finally {
        await pool.end();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not seed an empty Postgres database when auto-import is disabled", async () => {
    const previous = process.env.SALTBOX_DISABLE_AUTO_IMPORT;
    process.env.SALTBOX_DISABLE_AUTO_IMPORT = "true";
    try {
      await truncateInventory();
      await closePool();
      resetMigratedForTests();
      const system = await readFromPostgres();
      expect(system.users).to.have.length(0);
      expect(system.inventoryItems).to.have.length(0);
      expect(system.rooms).to.have.length(0);
    } finally {
      if (previous === undefined) delete process.env.SALTBOX_DISABLE_AUTO_IMPORT;
      else process.env.SALTBOX_DISABLE_AUTO_IMPORT = previous;
      await closePool();
    }
  });

  it("fails verify when normalized quantity, division, or password_hash is tampered", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-live-tamper-"));
    try {
      await writeLegacyFixture(dataDir);
      await truncateInventory();
      await backfillFromSnapshot({ dataDir, dryRun: false });
      const url = unpooledDatabaseUrl();
      const pool = createPool(url!);
      try {
        await pool.query("UPDATE inventory_items SET quantity = quantity + 1 WHERE sku = $1", [
          "000123",
        ]);
        let report = await verifyParity({ dataDir });
        expect(report.ok).to.equal(false);
        await pool.query("UPDATE inventory_items SET quantity = quantity - 1 WHERE sku = $1", [
          "000123",
        ]);

        let appendOnlyFailed = false;
        try {
          await pool.query(
            "UPDATE inventory_transactions SET division = 'security' WHERE sku = $1",
            ["000123"],
          );
        } catch {
          appendOnlyFailed = true;
        }
        expect(appendOnlyFailed).to.equal(true);
        report = await verifyParity({ dataDir });
        expect(report.ok).to.equal(true);

        const original = await pool.query<{ password_hash: string }>(
          "SELECT password_hash FROM users WHERE email = $1",
          ["manager@saltbox.local"],
        );
        await pool.query("UPDATE users SET password_hash = 'tampered' WHERE email = $1", [
          "manager@saltbox.local",
        ]);
        report = await verifyParity({ dataDir });
        expect(report.ok).to.equal(false);
        expect(JSON.stringify(report)).to.not.match(/tampered|scrypt:/);
        await pool.query("UPDATE users SET password_hash = $1 WHERE email = $2", [
          original.rows[0]?.password_hash,
          "manager@saltbox.local",
        ]);
      } finally {
        await pool.end();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
