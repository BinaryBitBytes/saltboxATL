import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createSeedSystem, ensureDemoUsers, ensureSystemDefaults } from "@/backend/server/seed";
import { writePartition } from "@/backend/server/site-files";
import type { InventorySystem } from "@/lib/inventory-schema";

export const FIXTURE_PDF_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
export const FIXTURE_PHOTO_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
export const FIXTURE_TXN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
export const FIXTURE_ADJUSTMENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6";
export const LEADING_SKU = "000123";
export const LEADING_UPC = "000111222333";

export function jpegBytes(): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
}

export function pdfBytes(): Uint8Array {
  return Buffer.from("%PDF-1.1\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
}

export async function buildFixtureSystem(): Promise<InventorySystem> {
  const system = createSeedSystem();
  ensureSystemDefaults(system);
  await ensureDemoUsers(system);
  const location = system.locations[0];
  if (!location) throw new Error("Seed location missing.");
  system.inventoryItems.push({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
    sku: LEADING_SKU,
    upc: LEADING_UPC,
    batch: null,
    locationId: location.id,
    quantity: 2,
    description: "leading zero sku",
    manufacturer: "",
    color: null,
    fiber: null,
  });
  system.transactions.push({
    id: FIXTURE_TXN_ID,
    type: "receipt",
    occurredAt: "2026-01-02T03:04:05Z",
    sku: LEADING_SKU,
    upc: LEADING_UPC,
    batch: null,
    inventoryItemId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
    locationId: location.id,
    destinationLocationId: null,
    quantityDelta: 2,
    quantityBefore: 0,
    quantityAfter: 2,
    createdBy: "Harness",
  });
  system.transactions.push({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7",
    type: "damage",
    occurredAt: "2026-01-02T03:04:05Z",
    sku: LEADING_SKU,
    upc: LEADING_UPC,
    batch: null,
    inventoryItemId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
    locationId: location.id,
    destinationLocationId: null,
    quantityDelta: 0,
    quantityBefore: 2,
    quantityAfter: 2,
    referenceType: "adjustment",
    referenceId: FIXTURE_ADJUSTMENT_ID,
    createdBy: "Harness",
  });
  system.purchaseDocuments.push({
    id: FIXTURE_PDF_ID,
    purchaseOrderNumber: "PO-HARNESS",
    kind: "invoice",
    originalName: "invoice.pdf",
    mimeType: "application/pdf",
    size: pdfBytes().byteLength,
    pricesRedacted: true,
    recognitionSource: "embedded-text",
    recognitionNote: "",
    jobIdNumber: null,
    lines: [],
    createdAt: "2026-01-02T03:04:05Z",
  });
  system.photos.push({
    id: FIXTURE_PHOTO_ID,
    ownerType: "adjustment",
    ownerId: FIXTURE_ADJUSTMENT_ID,
    documentKind: "freight-proof",
    originalName: "proof.jpg",
    mimeType: "image/jpeg",
    size: jpegBytes().byteLength,
    caption: "",
    createdAt: "2026-01-02T03:04:05Z",
  });
  return system;
}

export async function writeLegacyFixture(dataDir: string): Promise<InventorySystem> {
  const system = await buildFixtureSystem();
  await mkdir(path.join(dataDir, "purchase-documents"), { recursive: true });
  await mkdir(path.join(dataDir, "photos"), { recursive: true });
  await writeFile(
    path.join(dataDir, "inventory.json"),
    `${JSON.stringify(system, null, 2)}\n`,
    "utf8",
  );
  await writeFile(path.join(dataDir, "purchase-documents", `${FIXTURE_PDF_ID}.pdf`), pdfBytes());
  await writeFile(
    path.join(dataDir, "purchase-documents", `${FIXTURE_PDF_ID}.redacted.pdf`),
    pdfBytes(),
  );
  await writeFile(path.join(dataDir, "photos", `${FIXTURE_PHOTO_ID}.jpg`), jpegBytes());
  return system;
}

export async function writePartitionedFixture(dataDir: string): Promise<InventorySystem> {
  const system = await writeLegacyFixture(dataDir);
  const previousJson = process.env.SALTBOX_JSON_DATA_DIR;
  const previousSites = process.env.SALTBOX_SITE_DATABASE_DIR;
  process.env.SALTBOX_JSON_DATA_DIR = dataDir;
  process.env.SALTBOX_SITE_DATABASE_DIR = path.join(dataDir, "site-databases");
  try {
    await writePartition(system);
  } finally {
    if (previousJson === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
    else process.env.SALTBOX_JSON_DATA_DIR = previousJson;
    if (previousSites === undefined) delete process.env.SALTBOX_SITE_DATABASE_DIR;
    else process.env.SALTBOX_SITE_DATABASE_DIR = previousSites;
  }
  return system;
}
