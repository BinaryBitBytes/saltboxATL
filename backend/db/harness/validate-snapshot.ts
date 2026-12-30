import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  InventorySystemSchema,
  type InventorySystem,
} from "@/lib/inventory-schema";
import { LIMITS } from "@/lib/validation/limits";
import { utf16Length } from "@/lib/validation/utf16";
import { extensionForMime, sniffImageMime } from "@/lib/photos/image";
import { isPdf } from "@/lib/documents/pdf-text";
import { locationSiteId, primarySiteId } from "@/lib/sites/database";
import { divisionOf } from "@/lib/divisions";
import { sha256Hex } from "@/backend/server/storage/types";
import { argValue, fail, printJson } from "@/backend/db/harness/cli";
import { hashDirectory, loadSnapshotReadOnly } from "@/backend/db/harness/snapshot";

export type SnapshotIssue = {
  code: string;
  message: string;
};

export type BinaryManifestEntry = {
  kind: "purchase-document" | "purchase-document-redacted" | "photo";
  id: string;
  path: string;
  size: number;
  sha256: string;
};

export type SnapshotValidation = {
  ok: boolean;
  layout: "legacy" | "partitioned" | "unknown";
  dataDir: string;
  issues: SnapshotIssue[];
  warnings: SnapshotIssue[];
  counts: Record<string, number>;
  binaries: BinaryManifestEntry[];
  sourceHash: string;
};

function issue(code: string, message: string): SnapshotIssue {
  return { code, message };
}

function historicalPhotoOwnerExists(
  system: InventorySystem,
  ownerType: InventorySystem["photos"][number]["ownerType"],
  ownerId: string,
): boolean {
  if (ownerType === "receiving-order") {
    return system.receivingOrders.some((order) => order.id === ownerId);
  }
  if (ownerType === "shipping-order") {
    return system.shippingOrders.some((order) => order.id === ownerId);
  }
  return system.transactions.some(
    (entry) => entry.referenceType === "adjustment" && entry.referenceId === ownerId,
  );
}

function collectDuplicates(values: string[], label: string, issues: SnapshotIssue[]): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      issues.push(issue("duplicate-key", `${label} is duplicated: ${value}`));
    }
    seen.add(value);
  }
}

function walkStrings(
  value: unknown,
  visit: (text: string, pathLabel: string) => void,
  pathLabel = "",
): void {
  if (typeof value === "string") {
    visit(value, pathLabel);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walkStrings(entry, visit, `${pathLabel}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      walkStrings(entry, visit, pathLabel ? `${pathLabel}.${key}` : key);
    }
  }
}

function checkUtf16(system: InventorySystem, issues: SnapshotIssue[]): void {
  walkStrings(system, (text, pathLabel) => {
    if (text.includes("\u0000")) {
      issues.push(issue("nul-byte", `NUL byte is not allowed in ${pathLabel || "snapshot"}.`));
    }
  });
  for (const user of system.users) {
    if (utf16Length(user.name) > LIMITS.name) {
      issues.push(issue("utf16-bound", `User name exceeds ${LIMITS.name} UTF-16 units.`));
    }
  }
  for (const item of system.inventoryItems) {
    if (utf16Length(item.sku) > LIMITS.sku) {
      issues.push(issue("utf16-bound", `SKU exceeds ${LIMITS.sku} UTF-16 units: ${item.sku}`));
    }
    if (item.description && utf16Length(item.description) > LIMITS.description) {
      issues.push(
        issue("utf16-bound", `Inventory description exceeds ${LIMITS.description} UTF-16 units.`),
      );
    }
  }
}

function checkLeadingZeros(raw: unknown, parsed: InventorySystem, issues: SnapshotIssue[]): void {
  if (!raw || typeof raw !== "object") return;
  const catalog = raw as { inventoryItems?: Array<{ sku?: unknown; upc?: unknown }> };
  const rawItems = Array.isArray(catalog.inventoryItems) ? catalog.inventoryItems : [];
  for (const rawItem of rawItems) {
    if (typeof rawItem.sku === "string" && rawItem.sku.startsWith("0")) {
      const kept = parsed.inventoryItems.some((item) => item.sku === rawItem.sku);
      if (!kept) {
        issues.push(issue("leading-zero", `SKU lost leading zeros: ${rawItem.sku}`));
      }
    }
    if (typeof rawItem.upc === "string" && rawItem.upc.startsWith("0")) {
      const kept = parsed.inventoryItems.some((item) => item.upc === rawItem.upc);
      if (!kept) {
        issues.push(issue("leading-zero", `UPC lost leading zeros: ${rawItem.upc}`));
      }
    }
  }
}

function checkIntegrity(
  system: InventorySystem,
  issues: SnapshotIssue[],
  warnings: SnapshotIssue[],
): void {
  const siteIds = new Set((system.sites ?? []).map((site) => site.id));
  const roomIds = new Set(system.rooms.map((room) => room.id));
  const locationIds = new Set(system.locations.map((location) => location.id));

  collectDuplicates(system.users.map((user) => user.email), "user email", issues);
  collectDuplicates(system.users.map((user) => user.username), "username", issues);
  collectDuplicates(system.users.map((user) => user.id), "user id", issues);
  collectDuplicates(
    system.locations.map((location) => `${divisionOf(location)}:${location.code}`),
    "location code",
    issues,
  );
  collectDuplicates(system.inventoryItems.map((item) => item.id), "inventory item id", issues);
  collectDuplicates(
    (system.sites ?? []).map((site) => `${divisionOf(site)}:${site.codename}`),
    "site codename",
    issues,
  );
  collectDuplicates(
    (system.licensePlates ?? []).map((plate) => `${divisionOf(plate)}:${plate.code}`),
    "license plate code",
    issues,
  );
  const stockKeys = new Map<string, number>();
  for (const item of system.inventoryItems) {
    const key = `${divisionOf(item)}:${item.sku}:${item.batch ?? ""}:${item.locationId}`;
    stockKeys.set(key, (stockKeys.get(key) ?? 0) + 1);
  }
  for (const [key, count] of stockKeys) {
    if (count > 1) {
      warnings.push(
        issue("duplicate-stock", `division + SKU + batch + location is duplicated: ${key}`),
      );
    }
  }

  for (const location of system.locations) {
    if (!roomIds.has(location.roomId)) {
      issues.push(issue("fk", `Location ${location.code} references missing room ${location.roomId}.`));
    }
    if (location.siteId && !siteIds.has(location.siteId)) {
      issues.push(issue("unassignable-site", `Location ${location.code} references missing site ${location.siteId}.`));
    }
    const resolved =
      locationSiteId(system, location) ??
      (siteIds.size > 0 ? primarySiteId(system, divisionOf(location)) : null);
    if (!resolved) {
      issues.push(issue("unassignable-site", `Location ${location.code} cannot be assigned to a site.`));
    }
  }

  for (const item of system.inventoryItems) {
    if (item.quantity < 0) {
      issues.push(issue("negative-stock", `Item ${item.sku} has negative quantity.`));
    }
    if (!locationIds.has(item.locationId)) {
      issues.push(issue("fk", `Item ${item.sku} references missing location ${item.locationId}.`));
    }
    const location = system.locations.find((entry) => entry.id === item.locationId);
    if (location) {
      const resolved =
        locationSiteId(system, location) ??
        (siteIds.size > 0 ? primarySiteId(system, divisionOf(item)) : null);
      if (!resolved) {
        issues.push(issue("unassignable-site", `Item ${item.sku} cannot be assigned to a site.`));
      }
      if (divisionOf(item) !== divisionOf(location)) {
        issues.push(
          issue("cross-division", `Item ${item.sku} division does not match location ${location.code}.`),
        );
      }
    }
    for (const carton of item.cartons ?? []) {
      if (carton.quantity < 0) {
        issues.push(issue("negative-stock", `Item ${item.sku} has a negative carton quantity.`));
      }
    }
  }

  const itemIds = new Set(system.inventoryItems.map((item) => item.id));
  for (const txn of system.transactions) {
    if (txn.locationId && !locationIds.has(txn.locationId)) {
      issues.push(issue("fk", `Transaction ${txn.id} references missing location ${txn.locationId}.`));
    }
    if (txn.inventoryItemId && !itemIds.has(txn.inventoryItemId)) {
      warnings.push(
        issue(
          "historical-item",
          `Transaction ${txn.id} references deleted inventory item ${txn.inventoryItemId}.`,
        ),
      );
    }
  }

  for (const photo of system.photos) {
    if (!historicalPhotoOwnerExists(system, photo.ownerType, photo.ownerId)) {
      issues.push(
        issue("fk", `Photo ${photo.id} references missing owner ${photo.ownerId}.`),
      );
    }
  }

  for (const user of system.users) {
    if (user.siteId && !siteIds.has(user.siteId)) {
      issues.push(issue("fk", `User ${user.email} references missing site ${user.siteId}.`));
    }
  }

  const ledger = system.licensePlateLedger;
  if (ledger && ledger.nextOrdinal < 0) {
    issues.push(issue("negative-stock", "License plate ledger nextOrdinal is negative."));
  }

}

async function checkBinary(
  filePath: string,
  expectedSize: number | undefined,
  maxBytes: number,
  kind: BinaryManifestEntry["kind"],
  id: string,
  issues: SnapshotIssue[],
): Promise<BinaryManifestEntry | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      issues.push(issue("binary-missing", `${kind} ${id} is not a file.`));
      return null;
    }
    const bytes = await readFile(filePath);
    if (bytes.byteLength > maxBytes) {
      issues.push(issue("binary-size", `${kind} ${id} exceeds the ${maxBytes} byte limit.`));
    }
    if (expectedSize != null && bytes.byteLength !== expectedSize) {
      issues.push(
        issue("binary-size", `${kind} ${id} size ${bytes.byteLength} does not match metadata ${expectedSize}.`),
      );
    }
    if (kind === "photo") {
      if (!sniffImageMime(bytes)) {
        issues.push(issue("binary-corrupt", `${kind} ${id} is missing a recognized image header.`));
      }
    } else if (!isPdf(bytes)) {
      issues.push(issue("binary-corrupt", `${kind} ${id} is missing a %PDF- header.`));
    }
    return {
      kind,
      id,
      path: filePath,
      size: bytes.byteLength,
      sha256: sha256Hex(bytes),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      issues.push(issue("binary-missing", `${kind} ${id} file is missing.`));
      return null;
    }
    issues.push(issue("binary-corrupt", `${kind} ${id} could not be read.`));
    return null;
  }
}

async function listOrphanBinaries(
  dataDir: string,
  expected: Set<string>,
  issues: SnapshotIssue[],
): Promise<void> {
  for (const folder of ["purchase-documents", "photos"] as const) {
    const directory = path.join(dataDir, folder);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const relative = `${folder}/${entry.name}`;
      if (!expected.has(relative)) {
        issues.push(issue("orphan-binary", `Unreferenced file ${relative}.`));
      }
    }
  }
}

export async function validateSnapshot(dataDir: string): Promise<SnapshotValidation> {
  const before = await hashDirectory(dataDir);
  const issues: SnapshotIssue[] = [];
  const warnings: SnapshotIssue[] = [];
  let loaded;
  try {
    loaded = await loadSnapshotReadOnly(dataDir);
  } catch (error) {
    issues.push(
      issue("snapshot", error instanceof Error ? error.message : "Snapshot could not be read."),
    );
    const after = await hashDirectory(dataDir);
    return {
      ok: false,
      layout: "unknown",
      dataDir,
      issues,
      warnings,
      counts: {},
      binaries: [],
      sourceHash: after,
    };
  }
  const parsed = InventorySystemSchema.safeParse(loaded.system);
  if (!parsed.success) {
    issues.push(issue("schema", parsed.error.issues[0]?.message ?? "Inventory snapshot failed schema validation."));
  }
  const system = parsed.success ? parsed.data : loaded.system;
  checkUtf16(system, issues);
  checkLeadingZeros(loaded.rawCatalog, system, issues);
  checkLeadingZeros({ inventoryItems: system.inventoryItems }, system, issues);
  checkIntegrity(system, issues, warnings);

  const binaries: BinaryManifestEntry[] = [];
  for (const document of system.purchaseDocuments) {
    const pdf = await checkBinary(
      path.join(dataDir, "purchase-documents", `${document.id}.pdf`),
      document.size,
      LIMITS.purchaseDocumentMaxBytes,
      "purchase-document",
      document.id,
      issues,
    );
    if (pdf) binaries.push(pdf);
    if (document.pricesRedacted) {
      const redacted = await checkBinary(
        path.join(dataDir, "purchase-documents", `${document.id}.redacted.pdf`),
        undefined,
        LIMITS.purchaseDocumentMaxBytes,
        "purchase-document-redacted",
        document.id,
        issues,
      );
      if (redacted) binaries.push(redacted);
    }
  }
  for (const photo of system.photos) {
    const photoFile = await checkBinary(
      path.join(dataDir, "photos", `${photo.id}.${extensionForMime(photo.mimeType)}`),
      photo.size,
      LIMITS.photoMaxBytes,
      "photo",
      photo.id,
      issues,
    );
    if (photoFile) binaries.push(photoFile);
  }

  const expectedFiles = new Set<string>();
  for (const document of system.purchaseDocuments) {
    expectedFiles.add(`purchase-documents/${document.id}.pdf`);
    if (document.pricesRedacted) {
      expectedFiles.add(`purchase-documents/${document.id}.redacted.pdf`);
    }
  }
  for (const photo of system.photos) {
    expectedFiles.add(`photos/${photo.id}.${extensionForMime(photo.mimeType)}`);
  }
  await listOrphanBinaries(dataDir, expectedFiles, issues);

  const after = await hashDirectory(dataDir);
  if (before !== after) {
    issues.push(issue("mutated", "Validator mutated the source snapshot."));
  }

  return {
    ok: issues.length === 0,
    layout: loaded.layout,
    dataDir,
    issues,
    warnings,
    counts: {
      users: system.users.length,
      rooms: system.rooms.length,
      locations: system.locations.length,
      inventoryItems: system.inventoryItems.length,
      transactions: system.transactions.length,
      photos: system.photos.length,
      purchaseDocuments: system.purchaseDocuments.length,
      sites: system.sites?.length ?? 0,
    },
    binaries,
    sourceHash: after,
  };
}

async function main() {
  const dataDir =
    argValue("--data-dir") ||
    process.env.SALTBOX_JSON_DATA_DIR?.trim() ||
    path.join(process.cwd(), "data");
  try {
    const result = await validateSnapshot(dataDir);
    printJson(result);
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    fail(error instanceof Error ? error.message : "Snapshot validation failed.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
