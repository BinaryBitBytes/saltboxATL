import { mkdir, readFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { commitFilesAtomic, replayCommitJournals, writeFileAtomic } from "@/backend/server/atomic-write";
import { recoverInventoryJson } from "@/backend/server/recover-json";
import { ConflictError } from "@/backend/server/persist-errors";
import path from "node:path";
import { jsonDataDir, jsonDataPath, persistToJson, readJsonFile } from "@/backend/server/json-store";
import { withJsonFileLock } from "@/backend/server/json-lock";
import {
  createSeedSystem,
  ensureDemoUsers,
  ensureSystemDefaults,
} from "@/backend/server/seed";
import { DEMO_ACCOUNTS } from "@/lib/auth/demo-accounts";
import { divisionOf } from "@/lib/divisions";
import { InventorySystemSchema, type InventorySystem, type Site } from "@/lib/inventory-schema";
import { assignUserHomeSites } from "@/lib/sites/access";
import {
  applySiteDocuments,
  isSiteDatabaseName,
  parseSiteDatabase,
  partitionSiteDatabases,
  siteDatabaseName,
  withoutSiteInventory,
  type SiteDatabaseDocument,
} from "@/lib/sites/database";

const PARTITION_VERSION = 1;

type Manifest = {
  version: number;
  databases: Array<{ databaseName: string; siteId: string; division: string }>;
};

let chain: Promise<unknown> = Promise.resolve();
const jsonWriteScope = new AsyncLocalStorage<true>();

export function enqueueJsonWrite<T>(run: () => Promise<T>): Promise<T> {
  if (jsonWriteScope.getStore()) return run();
  const pending = chain.then(() =>
    jsonWriteScope.run(true, () => withJsonFileLock(run)),
  );
  chain = pending.then(
    () => undefined,
    () => undefined,
  );
  return pending;
}

export function siteDatabaseDirectory(): string {
  const override = process.env.SALTBOX_SITE_DATABASE_DIR?.trim();
  if (override) return override;
  return path.join(jsonDataDir(), "site-databases");
}

function manifestPath(): string {
  return path.join(siteDatabaseDirectory(), "manifest.json");
}

function documentPath(databaseName: string): string {
  if (!isSiteDatabaseName(databaseName)) {
    throw new Error("Invalid site database name.");
  }
  return path.join(siteDatabaseDirectory(), `${databaseName}.json`);
}

export async function readSiteDatabaseFile(
  databaseName: string,
): Promise<SiteDatabaseDocument | null> {
  try {
    const raw = await readFile(documentPath(databaseName), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    try {
      return parseSiteDatabase(parsed);
    } catch (error) {
      console.error("Flagged invalid site database JSON.", { databaseName, error });
      const { captureJsonQuarantine } = await import("@/backend/server/json-quarantine");
      await captureJsonQuarantine(parsed);
      const recovered = recoverInventoryJson({
        ...parsed,
        users: [],
        purchaseOrders: [],
        receivingOrders: [],
        shippingOrders: [],
      });
      return parseSiteDatabase({
        ...parsed,
        inventoryItems: recovered.inventoryItems,
        transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function writeSiteDatabaseFile(document: SiteDatabaseDocument): Promise<void> {
  const parsed = parseSiteDatabase(document);
  await mkdir(siteDatabaseDirectory(), { recursive: true });
  await writeFileAtomic(
    documentPath(parsed.databaseName),
    `${JSON.stringify(parsed, null, 2)}\n`,
  );
}

async function readManifest(): Promise<Manifest | null> {
  try {
    const raw = await readFile(manifestPath(), "utf8");
    const parsed = JSON.parse(raw) as Manifest;
    if (!parsed || parsed.version !== PARTITION_VERSION || !Array.isArray(parsed.databases)) {
      throw new Error("Site database manifest is not a supported version. The file was left unchanged.");
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readAllSiteDocuments(): Promise<SiteDatabaseDocument[]> {
  const manifest = await readManifest();
  if (!manifest) return [];
  const documents: SiteDatabaseDocument[] = [];
  for (const entry of manifest.databases) {
    if (!isSiteDatabaseName(entry.databaseName)) continue;
    const document = await readSiteDatabaseFile(entry.databaseName);
    if (!document) {
      throw new Error(
        `Site database ${entry.databaseName} is listed in the manifest but the file is missing.`,
      );
    }
    documents.push(document);
  }
  return documents;
}

function catalogReady(system: InventorySystem): boolean {
  const sites = system.sites ?? [];
  const hasBeta = sites.some(
    (site) => site.codename === "BETA" && divisionOf(site) === "hyperscale",
  );
  const hasSierra = sites.some(
    (site) => site.codename === "SIERRA" && divisionOf(site) === "security",
  );
  const hasDemos = DEMO_ACCOUNTS.every((account) =>
    system.users.some((user) => user.email === account.email),
  );
  return hasBeta && hasSierra && hasDemos && (system.inventoryItems ?? []).length === 0;
}

async function writeManifest(sites: readonly Site[]): Promise<void> {
  const manifest: Manifest = {
    version: PARTITION_VERSION,
    databases: sites.map((site) => ({
      databaseName: site.databaseName ?? siteDatabaseName(site),
      siteId: site.id,
      division: divisionOf(site),
    })),
  };
  await mkdir(siteDatabaseDirectory(), { recursive: true });
  await writeFileAtomic(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function writePartition(
  system: InventorySystem,
  options: { keepInvalidCartons?: boolean } = {},
): Promise<InventorySystem> {
  const documents = partitionSiteDatabases(system).map((document) =>
    options.keepInvalidCartons ? document : parseSiteDatabase(document),
  );
  for (const document of documents) {
    if (options.keepInvalidCartons) {
      await mkdir(siteDatabaseDirectory(), { recursive: true });
      await writeFileAtomic(
        documentPath(document.databaseName),
        `${JSON.stringify(document, null, 2)}\n`,
      );
    } else {
      await writeSiteDatabaseFile(document);
    }
  }
  const catalog = options.keepInvalidCartons
    ? withoutSiteInventory(system)
    : InventorySystemSchema.parse(withoutSiteInventory(system));
  await writeManifest(catalog.sites ?? []);
  await persistToJson(catalog);
  return catalog;
}

async function ensureUnlocked(): Promise<void> {
  await replayCommitJournals(jsonDataDir());
  await replayCommitJournals(siteDatabaseDirectory());
  const manifest = await readManifest();
  const raw = await readJsonFile();
  if (!raw) {
    const seed = createSeedSystem();
    await ensureDemoUsers(seed);
    await writePartition(seed);
    return;
  }
  if (manifest && catalogReady(raw)) {
    if (assignUserHomeSites(raw)) {
      await persistToJson(InventorySystemSchema.parse(raw));
    }
    return;
  }
  const assembled = manifest ? applySiteDocuments(raw, await readAllSiteDocuments()) : raw;
  ensureSystemDefaults(assembled);
  await ensureDemoUsers(assembled);
  await writePartition(assembled);
}

export async function ensureSiteDatabases(): Promise<void> {
  return enqueueJsonWrite(() => ensureUnlocked());
}

export async function readCatalogFile(): Promise<InventorySystem> {
  const catalog = await readJsonFile();
  if (catalog) return catalog;
  await ensureUnlocked();
  const created = await readJsonFile();
  if (!created) throw new Error("Site catalog is missing.");
  return created;
}

export async function readAccountCatalog(): Promise<InventorySystem> {
  await ensureSiteDatabases();
  return readCatalogFile();
}

export async function readAssembledSystem(): Promise<InventorySystem> {
  return enqueueJsonWrite(async () => {
    await ensureUnlocked();
    const catalog = await readCatalogFile();
    return applySiteDocuments(catalog, await readAllSiteDocuments());
  });
}

export async function persistCatalog(
  catalog: InventorySystem,
  expectedVersion?: number,
  siteDocuments: readonly SiteDatabaseDocument[] = [],
): Promise<void> {
  return withJsonFileLock(() =>
    persistCatalogUnlocked(catalog, expectedVersion, siteDocuments),
  );
}

async function persistCatalogUnlocked(
  catalog: InventorySystem,
  expectedVersion?: number,
  siteDocuments: readonly SiteDatabaseDocument[] = [],
): Promise<void> {
  await replayCommitJournals(jsonDataDir());
  await replayCommitJournals(siteDatabaseDirectory());
  const { restoreJsonQuarantine } = await import("@/backend/server/json-quarantine");
  const restoredCatalog = await restoreJsonQuarantine(catalog);
  const parsed = withoutSiteInventory(restoredCatalog);
  if (expectedVersion != null) {
    const current = await readJsonFile();
    const currentVersion = current?.storeVersion ?? 0;
    if (current && currentVersion !== expectedVersion) {
      throw new ConflictError("The inventory file changed. Reload and try again.");
    }
    parsed.storeVersion = expectedVersion + 1;
  } else if (parsed.storeVersion == null) {
    parsed.storeVersion = restoredCatalog.storeVersion ?? 1;
  }
  const manifest: Manifest = {
    version: PARTITION_VERSION,
    databases: (parsed.sites ?? []).map((site) => ({
      databaseName: site.databaseName ?? siteDatabaseName(site),
      siteId: site.id,
      division: divisionOf(site),
    })),
  };
  await mkdir(siteDatabaseDirectory(), { recursive: true });
  await mkdir(jsonDataDir(), { recursive: true });
  const files = [
    ...(await Promise.all(
      siteDocuments.map(async (document) => {
        const restored = await restoreJsonQuarantine({
          inventoryItems: document.inventoryItems,
        } as InventorySystem);
        const next = {
          ...document,
          inventoryItems: restored.inventoryItems ?? document.inventoryItems,
        };
        return {
          path: documentPath(next.databaseName),
          contents: `${JSON.stringify(next, null, 2)}\n`,
        };
      }),
    )),
    { path: manifestPath(), contents: `${JSON.stringify(manifest, null, 2)}\n` },
    { path: jsonDataPath(), contents: `${JSON.stringify(parsed, null, 2)}\n` },
  ];
  await commitFilesAtomic(files);
}
