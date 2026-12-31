import { createPool, MIGRATIONS, unpooledDatabaseUrl } from "@/backend/server/db";

async function main() {
  const url = unpooledDatabaseUrl();
  if (!url) throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is required.");
  const pool = createPool(url);
  try {
    const rows = await pool.query<{ id: string }>(
      "SELECT id FROM schema_migrations ORDER BY id",
    );
    const actual = rows.rows.map((row) => row.id);
    const expected = MIGRATIONS.map((migration) => migration.id).slice().sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      console.error({ actual, expected });
      process.exit(1);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
