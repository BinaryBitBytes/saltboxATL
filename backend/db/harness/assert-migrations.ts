import { createPool, MIGRATIONS, unpooledDatabaseUrl } from "@/backend/server/db";

/** Ids recorded by older deploys and no longer registered. They are not pending work. */
const RETIRED_MIGRATION_IDS = new Set(["006_rf_moves"]);

async function main() {
  const url = unpooledDatabaseUrl();
  if (!url) throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is required.");
  const pool = createPool(url);
  try {
    const rows = await pool.query<{ id: string }>(
      "SELECT id FROM schema_migrations ORDER BY id",
    );
    const actual = rows.rows.map((row) => row.id);
    const expected: string[] = MIGRATIONS.map((migration) => migration.id);
    const missing = expected.filter((id) => !actual.includes(id));
    const unexpected = actual.filter(
      (id) => !expected.includes(id) && !RETIRED_MIGRATION_IDS.has(id),
    );
    if (missing.length > 0 || unexpected.length > 0) {
      console.error({ actual, expected, missing, unexpected });
      process.exit(1);
    }
    const retired = actual.filter((id) => RETIRED_MIGRATION_IDS.has(id));
    if (retired.length > 0) {
      console.log(`Retired migration ids left in schema_migrations: ${retired.join(", ")}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
