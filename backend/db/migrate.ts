import {
  closePool,
  createPool,
  ensureDatabase,
  unpooledDatabaseUrl,
} from "@/backend/server/db";

async function main() {
  const url = unpooledDatabaseUrl();
  if (!url) {
    throw new Error(
      "Set DATABASE_URL_UNPOOLED or DATABASE_URL before running database migrations.",
    );
  }
  const pool = createPool(url);
  try {
    await ensureDatabase(pool, { migrate: true });
    console.log("PostgreSQL schema is ready.");
  } finally {
    await pool.end();
    await closePool();
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
