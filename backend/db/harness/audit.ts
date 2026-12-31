import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyLocalTimeouts,
  createPool,
  unpooledDatabaseUrl,
} from "@/backend/server/db";
import { fail, printJson } from "@/backend/db/harness/cli";

export type AuditQueryResult = {
  id: string;
  title: string;
  rowCount: number;
  rows: unknown[];
};

export type AuditReport = {
  ok: boolean;
  queryCount: number;
  findings: number;
  results: AuditQueryResult[];
};

const QUERY_HEADER = /^--\s+(\d+[a-z]?)\.\s+(.*)$/;

export function splitAuditQueries(sql: string): Array<{ id: string; title: string; sql: string }> {
  const queries: Array<{ id: string; title: string; sql: string }> = [];
  let current: { id: string; title: string; lines: string[] } | null = null;
  for (const line of sql.split("\n")) {
    const header = QUERY_HEADER.exec(line);
    if (header) {
      if (current) {
        queries.push({
          id: current.id,
          title: current.title,
          sql: current.lines.join("\n").trim(),
        });
      }
      current = { id: header[1] ?? "", title: header[2] ?? "", lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) {
    queries.push({
      id: current.id,
      title: current.title,
      sql: current.lines.join("\n").trim(),
    });
  }
  return queries.filter((query) => /^(WITH|SELECT)\b/i.test(query.sql.replace(/^--.*$/gm, "").trim()));
}

function assertReadOnly(sql: string): void {
  const stripped = sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
  if (!/^(WITH|SELECT)\b/i.test(stripped)) {
    throw new Error("Audit queries must be read-only SELECT or WITH statements.");
  }
  if (/\b(INSERT INTO|UPDATE\s+\w|DELETE FROM|TRUNCATE|ALTER TABLE|DROP TABLE|CREATE TABLE|GRANT|REVOKE)\b/i.test(stripped)) {
    throw new Error("Audit queries must be read-only SELECT or WITH statements.");
  }
}

export async function runIntegrityAudit(): Promise<AuditReport> {
  const url = unpooledDatabaseUrl();
  if (!url) {
    throw new Error("DATABASE_URL_UNPOOLED or DATABASE_URL is required for the integrity audit.");
  }
  const sql = fs.readFileSync(
    path.join(process.cwd(), "backend/db/harness/audit-queries.sql"),
    "utf8",
  );
  const queries = splitAuditQueries(sql);
  const pool = createPool(url);
  const client = await pool.connect();
  const results: AuditQueryResult[] = [];
  try {
    await client.query("BEGIN");
    await client.query("SET TRANSACTION READ ONLY");
    await applyLocalTimeouts(client);
    for (const query of queries) {
      assertReadOnly(query.sql);
      const result = await client.query(query.sql);
      results.push({
        id: query.id,
        title: query.title,
        rowCount: result.rowCount ?? result.rows.length,
        rows: result.rows,
      });
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
  const findings = results.reduce(
    (sum, result) => sum + (result.id === "3c" || result.id === "6h" ? 0 : result.rowCount),
    0,
  );
  return {
    ok: findings === 0,
    queryCount: results.length,
    findings,
    results,
  };
}

async function main() {
  try {
    const report = await runIntegrityAudit();
    printJson(report);
    process.exit(report.ok ? 0 : 1);
  } catch (error) {
    fail(error instanceof Error ? error.message : "Integrity audit failed.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
