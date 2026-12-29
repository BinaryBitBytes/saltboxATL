import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { InventorySystemSchema, type InventorySystem } from "@/lib/inventory-schema";
import {
  applySiteDocuments,
  parseSiteDatabase,
  type SiteDatabaseDocument,
} from "@/lib/sites/database";

export type SnapshotLayout = "legacy" | "partitioned";

export type LoadedSnapshot = {
  layout: SnapshotLayout;
  dataDir: string;
  system: InventorySystem;
  rawCatalog: unknown;
};

type Manifest = {
  version: number;
  databases: Array<{ databaseName: string; siteId: string; division: string }>;
};

function siteDir(dataDir: string): string {
  const override = process.env.SALTBOX_SITE_DATABASE_DIR?.trim();
  if (override && path.resolve(dataDir) === path.resolve(process.env.SALTBOX_JSON_DATA_DIR || path.join(process.cwd(), "data"))) {
    return override;
  }
  return path.join(dataDir, "site-databases");
}

async function readJson(filePath: string): Promise<unknown> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as unknown;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Read a frozen JSON snapshot without seeding demo users, writing files, or
 * calling the app's mutating JSON readers.
 */
export async function loadSnapshotReadOnly(dataDir: string): Promise<LoadedSnapshot> {
  const catalogPath = path.join(dataDir, "inventory.json");
  if (!(await fileExists(catalogPath))) {
    throw new Error(`Snapshot catalog is missing: ${catalogPath}`);
  }
  const rawCatalog = await readJson(catalogPath);
  const catalog = InventorySystemSchema.parse(rawCatalog);
  const manifestPath = path.join(siteDir(dataDir), "manifest.json");
  if (!(await fileExists(manifestPath))) {
    return { layout: "legacy", dataDir, system: catalog, rawCatalog };
  }
  const manifest = (await readJson(manifestPath)) as Manifest;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.databases)) {
    throw new Error("Site database manifest is invalid.");
  }
  const documents: SiteDatabaseDocument[] = [];
  for (const entry of manifest.databases) {
    const documentPath = path.join(siteDir(dataDir), `${entry.databaseName}.json`);
    if (!(await fileExists(documentPath))) {
      throw new Error(`Site database file is missing: ${entry.databaseName}.json`);
    }
    documents.push(parseSiteDatabase(await readJson(documentPath)));
  }
  return {
    layout: "partitioned",
    dataDir,
    system: applySiteDocuments(catalog, documents),
    rawCatalog,
  };
}

export async function hashDirectory(root: string): Promise<string> {
  const hash = createHash("sha256");
  await hashWalk(root, root, hash);
  return hash.digest("hex");
}

async function hashWalk(
  current: string,
  root: string,
  hash: ReturnType<typeof createHash>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of sorted) {
    const full = path.join(current, entry.name);
    const relative = path.relative(root, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      hash.update(`dir:${relative}\n`);
      await hashWalk(full, root, hash);
      continue;
    }
    if (!entry.isFile()) continue;
    const bytes = await readFile(full);
    hash.update(`file:${relative}:${bytes.byteLength}:`);
    hash.update(bytes);
    hash.update("\n");
  }
}
