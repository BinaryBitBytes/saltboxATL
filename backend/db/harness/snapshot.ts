import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { InventorySystemSchema, type InventorySystem } from "@/lib/inventory-schema";
import {
  applySiteDocuments,
  parseSiteDatabase,
  siteDatabaseName,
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

export function siteDir(dataDir: string): string {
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

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function listSiteJsonFiles(dirPath: string): Promise<string[]> {
  if (!(await directoryExists(dirPath))) return [];
  const entries = await readdir(dirPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json") && entry.name !== "manifest.json")
    .map((entry) => entry.name.replace(/\.json$/, ""))
    .sort();
}

function catalogLooksPartitioned(catalog: InventorySystem): boolean {
  return (
    (catalog.sites ?? []).length > 0 &&
    catalog.rooms.length === 0 &&
    catalog.locations.length === 0 &&
    catalog.inventoryItems.length === 0
  );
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
  const databasesDir = siteDir(dataDir);
  const manifestPath = path.join(databasesDir, "manifest.json");
  const siteFiles = await listSiteJsonFiles(databasesDir);
  const manifestPresent = await fileExists(manifestPath);

  if (!manifestPresent) {
    if (
      siteFiles.length > 0 ||
      (await directoryExists(databasesDir)) ||
      catalogLooksPartitioned(catalog)
    ) {
      throw new Error(
        "site-databases/manifest.json is missing while site database files or catalog sites are present. Refusing to fall back to legacy mode.",
      );
    }
    return { layout: "legacy", dataDir, system: catalog, rawCatalog };
  }

  const manifest = (await readJson(manifestPath)) as Manifest;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.databases)) {
    throw new Error("Site database manifest is invalid.");
  }

  const manifestNames = manifest.databases.map((entry) => entry.databaseName).sort();
  const catalogNames = (catalog.sites ?? [])
    .map((site) => site.databaseName ?? siteDatabaseName(site))
    .sort();
  const fileNames = [...siteFiles].sort();
  const missingFromManifest = [
    ...catalogNames.filter((name) => !manifestNames.includes(name)),
    ...fileNames.filter((name) => !manifestNames.includes(name)),
  ];
  const missingFiles = manifestNames.filter((name) => !fileNames.includes(name));
  const missingCatalog = manifestNames.filter((name) => !catalogNames.includes(name));
  if (
    missingFromManifest.length > 0 ||
    missingFiles.length > 0 ||
    missingCatalog.length > 0 ||
    new Set(manifestNames).size !== manifestNames.length
  ) {
    throw new Error(
      "Site database manifest, catalog sites, and site JSON files are not in 1:1 parity.",
    );
  }

  const documents: SiteDatabaseDocument[] = [];
  for (const entry of manifest.databases) {
    const documentPath = path.join(databasesDir, `${entry.databaseName}.json`);
    if (!(await fileExists(documentPath))) {
      throw new Error(`Site database file is missing: ${entry.databaseName}.json`);
    }
    const document = parseSiteDatabase(await readJson(documentPath));
    if (document.siteId !== entry.siteId) {
      throw new Error(`Site database ${entry.databaseName} siteId does not match the manifest.`);
    }
    documents.push(document);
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
