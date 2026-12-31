import { describe, it } from "mocha";
import { expect } from "chai";
import { createId } from "@/backend/server/helperUtils";
import { pushStockHistory } from "@/lib/inventory/stock-log";
import { inventoryKey } from "@/lib/inventory/keys";
import { mergeDivision, scopeSystem } from "@/lib/divisions";
import {
  commitWorkingCopy,
  mergeSite,
  openDivisionWorkingCopy,
  partitionSiteDatabases,
  scopeToSite,
} from "@/lib/sites/database";
import { findPurchaseOrder } from "@/lib/purchase-orders";
import {
  findCartonMismatches,
  syncCartonsToQuantity,
} from "@/lib/inventory/bin-container";
import { parseStoredPalletsResult, parseBackorderLinesResult } from "@/backend/server/pg-mapper";
import {
  ReceivingOrderStatusSchema,
  ReceivingOrderStatusWriteSchema,
  ShippingOrderStatusWriteSchema,
} from "@/lib/inventory-schema";
import { createSeedSystem } from "@/backend/server/seed";
import { usesPostgres, createPool, ensureDatabase, unpooledDatabaseUrl, resetMigratedForTests, closePool } from "@/backend/server/db";
import { loadSystem, saveSystem, updatePostgres, readFromPostgres } from "@/backend/server/pg-store";
import { ConflictError, DuplicateInventoryError } from "@/backend/server/persist-errors";
import type { InventorySystem, InventoryTransaction } from "@/lib/inventory-schema";
import { skuIdentity } from "@/lib/inventory/normalize";
import { addQuantity } from "@/backend/server/inventory-ops";
import { parseInventorySpreadsheet, planInventoryImport } from "@/lib/inventory/spreadsheet";
import { makeItem, makeLocation } from "../helpers";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { persistToJson, readJsonFile } from "@/backend/server/json-store";
import { enqueueJsonWrite, persistCatalog, readAllSiteDocuments, readCatalogFile } from "@/backend/server/site-files";
import { recoverInventoryJson } from "@/backend/server/recover-json";
import { receivingStatusOrDraft } from "@/backend/server/pg-mapper";
import { LIMITS } from "@/lib/validation/limits";
import { importInventorySpreadsheet } from "@/backend/server/inventory-service";

describe("data integrity protections", () => {
  it("keeps stock-log rows past the old 5000-row display cap", () => {
    const system = { transactions: [] as InventoryTransaction[] };
    for (let index = 0; index < 5001; index += 1) {
      pushStockHistory(system, {
        type: "import",
        sku: "SKU-1",
        occurredAt: "2026-01-02T03:04:00Z",
        reason: `row ${index}`,
      });
    }
    expect(system.transactions).to.have.length(5001);
  });

  it("treats SKU and batch identity as case-insensitive without changing keys for leading zeros", () => {
    expect(inventoryKey("abc-01", "Lot-A", "loc")).to.equal(inventoryKey("ABC-01", "lot-a", "loc"));
    expect(skuIdentity("000123")).to.equal("000123");
    expect(inventoryKey("000123", null, "loc")).to.include("000123");
  });

  it("matches purchase orders case-insensitively", () => {
    const orders = [
      { purchaseOrderNumber: "Po-100" },
    ] as InventorySystem["purchaseOrders"];
    expect(findPurchaseOrder(orders, "po-100")?.purchaseOrderNumber).to.equal("Po-100");
  });

  it("unions division logs instead of replacing them", () => {
    const full = createSeedSystem();
    const marker = {
      id: createId(),
      type: "import",
      occurredAt: "2026-01-02T03:04:00Z",
      sku: "KEEP-ME",
      batch: null,
      inventoryItemId: null,
      locationId: null,
      destinationLocationId: null,
      quantityDelta: 0,
      division: "hyperscale",
    } as InventoryTransaction;
    full.transactions = [marker];
    const scoped = scopeSystem(full, "hyperscale");
    scoped.transactions = [];
    mergeDivision(full, scoped, "hyperscale");
    expect(full.transactions.some((entry) => entry.id === marker.id)).to.equal(true);
  });

  it("keeps unscoped stock-log rows when partitioning site databases", () => {
    const seed = createSeedSystem();
    const orphan = {
      id: createId(),
      type: "import",
      occurredAt: "2026-01-02T03:04:00Z",
      sku: "ORPHAN",
      batch: null,
      inventoryItemId: null,
      locationId: null,
      destinationLocationId: null,
      quantityDelta: 1,
      division: "hyperscale",
    } as InventoryTransaction;
    seed.transactions = [orphan];
    const docs = partitionSiteDatabases(seed);
    const kept = docs.flatMap((document) => document.transactions);
    expect(kept.some((entry) => entry.id === orphan.id)).to.equal(false);
    expect(seed.transactions.some((entry) => entry.id === orphan.id)).to.equal(true);
  });

  it("keeps a new site-less log row through mergeSite and JSON commit", () => {
    const seed = createSeedSystem();
    const siteId = seed.sites?.[0]?.id;
    expect(siteId).to.be.a("string");
    const divisionView = openDivisionWorkingCopy(seed, "hyperscale", partitionSiteDatabases(seed));
    const working = scopeToSite(divisionView, siteId!, { includeUnscoped: true });
    const orphan = {
      id: createId(),
      type: "dock-freight-delete",
      occurredAt: "2026-01-02T03:04:00Z",
      sku: "PO-1",
      batch: null,
      inventoryItemId: null,
      locationId: null,
      destinationLocationId: null,
      quantityDelta: 0,
      referenceType: "dock-freight-delete",
      division: "hyperscale",
    } as InventoryTransaction;
    working.transactions.unshift(orphan);
    const merged = mergeSite(divisionView, working, siteId!);
    expect(merged.transactions.some((entry) => entry.id === orphan.id)).to.equal(true);
    const committed = commitWorkingCopy(seed, merged, "hyperscale", siteId!);
    expect((committed.catalog.transactions ?? []).some((entry) => entry.id === orphan.id)).to.equal(true);
  });

  it("persists a site-less log row in JSON mode", async function () {
    if (usesPostgres()) this.skip();
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-unscoped-log-"));
    const previous = process.env.SALTBOX_JSON_DATA_DIR;
    process.env.SALTBOX_JSON_DATA_DIR = directory;
    try {
      const seed = createSeedSystem();
      const siteId = seed.sites?.[0]?.id;
      expect(siteId).to.be.a("string");
      const { writePartition } = await import("@/backend/server/site-files");
      await writePartition(seed);
      const catalog = await readCatalogFile();
      const divisionView = openDivisionWorkingCopy(
        catalog,
        "hyperscale",
        await readAllSiteDocuments(),
      );
      const working = scopeToSite(divisionView, siteId!, { includeUnscoped: true });
      const orphanId = createId();
      working.transactions.unshift({
        id: orphanId,
        type: "dock-freight-delete",
        occurredAt: "2026-01-02T03:04:00Z",
        sku: "PO-1",
        batch: null,
        inventoryItemId: null,
        locationId: null,
        destinationLocationId: null,
        quantityDelta: 0,
        referenceType: "dock-freight-delete",
        division: "hyperscale",
      } as InventoryTransaction);
      const merged = mergeSite(divisionView, working, siteId!);
      const committed = commitWorkingCopy(catalog, merged, "hyperscale", siteId!);
      await persistCatalog(committed.catalog, catalog.storeVersion ?? 0, committed.sites);
      const saved = await readCatalogFile();
      expect((saved.transactions ?? []).some((entry) => entry.id === orphanId)).to.equal(true);
    } finally {
      if (previous === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
      else process.env.SALTBOX_JSON_DATA_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists a site-less log row in Postgres", async function () {
    if (!usesPostgres()) this.skip();
    const orphanId = createId();
    await updatePostgres((full) => {
      const siteId = full.sites?.[0]?.id;
      if (!siteId) throw new Error("missing site");
      const divisionScoped = scopeSystem(full, "hyperscale");
      const siteScoped = scopeToSite(divisionScoped, siteId, { includeUnscoped: true });
      siteScoped.transactions.unshift({
        id: orphanId,
        type: "dock-freight-delete",
        occurredAt: "2026-01-02T03:04:00Z",
        sku: "PO-1",
        batch: null,
        inventoryItemId: null,
        locationId: null,
        destinationLocationId: null,
        quantityDelta: 0,
        referenceType: "dock-freight-delete",
        division: "hyperscale",
      } as InventoryTransaction);
      const merged = mergeSite(divisionScoped, siteScoped, siteId);
      mergeDivision(full, merged, "hyperscale");
    });
    const loaded = await readFromPostgres({ transactionLimit: null });
    expect(loaded.transactions.some((entry) => entry.id === orphanId)).to.equal(true);
  });

  it("saves a site file after restoring quarantined cartons", async function () {
    if (usesPostgres()) this.skip();
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-catalog-quarantine-"));
    const previousData = process.env.SALTBOX_JSON_DATA_DIR;
    const previousSites = process.env.SALTBOX_SITE_DATABASE_DIR;
    process.env.SALTBOX_JSON_DATA_DIR = directory;
    process.env.SALTBOX_SITE_DATABASE_DIR = path.join(directory, "site-databases");
    try {
      const seed = createSeedSystem();
      const item = seed.inventoryItems[0];
      const site = seed.sites?.[0];
      expect(item).to.not.equal(undefined);
      expect(site).to.not.equal(undefined);
      const { writePartition } = await import("@/backend/server/site-files");
      await writePartition(seed);
      const documents = await readAllSiteDocuments();
      const document = documents.find((entry) =>
        entry.inventoryItems.some((row) => row.id === item!.id),
      );
      expect(document).to.not.equal(undefined);
      const bad = { licensePlateNumber: "bad", quantity: 1 };
      document!.inventoryItems = document!.inventoryItems.map((row) =>
        row.id === item!.id ? { ...row, cartons: [bad] as never } : row,
      );
      const { writeFile, readFile } = await import("node:fs/promises");
      const databaseName = document!.databaseName;
      await writeFile(
        path.join(directory, "site-databases", `${databaseName}.json`),
        `${JSON.stringify(document, null, 2)}\n`,
      );
      const { readSiteDatabaseFile } = await import("@/backend/server/site-files");
      await readSiteDatabaseFile(databaseName);
      const catalog = await readCatalogFile();
      await persistCatalog(catalog, catalog.storeVersion ?? 0, await readAllSiteDocuments());
      const saved = JSON.parse(
        await readFile(path.join(directory, "site-databases", `${databaseName}.json`), "utf8"),
      ) as { inventoryItems: Array<{ id: string; cartons?: unknown }> };
      const savedItem = saved.inventoryItems.find((entry) => entry.id === item!.id);
      expect(savedItem?.cartons).to.deep.equal([bad]);
    } finally {
      if (previousData === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
      else process.env.SALTBOX_JSON_DATA_DIR = previousData;
      if (previousSites === undefined) delete process.env.SALTBOX_SITE_DATABASE_DIR;
      else process.env.SALTBOX_SITE_DATABASE_DIR = previousSites;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps null pallets and backorder lines in JSON mode", async function () {
    if (usesPostgres()) this.skip();
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-null-arrays-"));
    const previous = process.env.SALTBOX_JSON_DATA_DIR;
    process.env.SALTBOX_JSON_DATA_DIR = directory;
    try {
      const seed = createSeedSystem();
      const orderId = createId();
      seed.receivingOrders = [
        {
          id: orderId,
          poNumber: "PO-NULL",
          receivedAt: "2026-01-02T03:04:00Z",
          vendor: "Vendor",
          orderNumber: "RO-NULL",
          carrierInbound: "Carrier",
          receiverName: "Receiver",
          loadPalletCount: 0,
          status: "draft",
          pallets: null,
          backorderLines: null,
          isPartialed: false,
          workingPalletId: null,
        } as never,
        ...seed.receivingOrders,
      ];
      const { writeFile, readFile } = await import("node:fs/promises");
      await writeFile(path.join(directory, "inventory.json"), `${JSON.stringify(seed, null, 2)}\n`);
      const { ensureSiteDatabases, readCatalogFile, persistCatalog, readAllSiteDocuments } = await import(
        "@/backend/server/site-files"
      );
      await ensureSiteDatabases();
      const catalog = await readCatalogFile();
      catalog.rooms.push({ id: createId(), name: "Null room", division: "hyperscale" });
      await persistCatalog(catalog, catalog.storeVersion ?? 0, await readAllSiteDocuments());
      const saved = JSON.parse(await readFile(path.join(directory, "inventory.json"), "utf8")) as {
        receivingOrders: Array<{ id: string; pallets: unknown; backorderLines: unknown }>;
      };
      const row = saved.receivingOrders.find((entry) => entry.id === orderId);
      expect(row?.pallets).to.equal(null);
      expect(row?.backorderLines).to.equal(null);
      const quarantine = JSON.parse(
        await readFile(path.join(directory, "json-quarantine.json"), "utf8"),
      ) as { entries: Array<{ ownerId: string; fieldName: string; original: unknown }> };
      const pallets = quarantine.entries.find(
        (entry) => entry.ownerId === orderId && entry.fieldName === "pallets",
      );
      const backorder = quarantine.entries.find(
        (entry) => entry.ownerId === orderId && entry.fieldName === "backorderLines",
      );
      expect(pallets?.original).to.equal(null);
      expect(backorder?.original).to.equal(null);
    } finally {
      if (previous === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
      else process.env.SALTBOX_JSON_DATA_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("flags invalid stored pallets and backorder lines without throwing", () => {
    const pallets = parseStoredPalletsResult([{ id: "bad" }]);
    expect(pallets.invalid).to.equal(true);
    expect(parseStoredPalletsResult(null).invalid).to.equal(true);
    expect(parseBackorderLinesResult(null).invalid).to.equal(true);
    const badCases = parseStoredPalletsResult([
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        palletNumber: "P1",
        cases: "not-an-array",
      },
    ]);
    expect(badCases.invalid).to.equal(true);
    const backorder = parseBackorderLinesResult([{ nope: true }]);
    expect(backorder.invalid).to.equal(true);
  });

  it("refuses to collapse duplicate inventory lines in memory", () => {
    const location = makeLocation();
    const first = makeItem({ sku: "DUP1", quantity: 5, locationId: location.id });
    const second = makeItem({ sku: "DUP1", quantity: 7, locationId: location.id });
    const unrelated = addQuantity([first, second], {
      sku: "OTHER",
      batch: null,
      locationId: location.id,
      quantity: 1,
      now: "2026-01-02T03:04:00Z",
    });
    expect(unrelated.items).to.have.length(3);
    expect(() =>
      addQuantity([first, second], {
        sku: "DUP1",
        batch: null,
        locationId: location.id,
        quantity: 1,
        now: "2026-01-02T03:04:00Z",
      }),
    ).to.throw(DuplicateInventoryError);
    try {
      addQuantity([first, second], {
        sku: "DUP1",
        batch: null,
        locationId: location.id,
        quantity: 1,
        now: "2026-01-02T03:04:00Z",
      });
    } catch (error) {
      expect(error).to.be.instanceOf(DuplicateInventoryError);
      expect((error as DuplicateInventoryError).status).to.equal(409);
    }
  });

  it("rejects an invalid spreadsheet license plate instead of blanking it", () => {
    const location = makeLocation({ code: "A-01-01" });
    const rows = parseInventorySpreadsheet(
      "SKU,Qty,Location,License plate\nCASE-1,2,A-01-01,not-a-plate\n",
    );
    const plan = planInventoryImport({
      rows,
      items: [],
      locations: [location],
      rooms: [],
      products: [],
      mode: "set",
    });
    expect(plan.errors[0]?.message).to.match(/License plate/i);
  });

  it("returns a lock timeout instead of a missing work site", async function () {
    if (usesPostgres()) this.skip();
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-lock-timeout-"));
    const previousDir = process.env.SALTBOX_JSON_DATA_DIR;
    const previousTimeout = process.env.SALTBOX_JSON_LOCK_TIMEOUT_MS;
    process.env.SALTBOX_JSON_DATA_DIR = directory;
    process.env.SALTBOX_JSON_LOCK_TIMEOUT_MS = "200";
    try {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(path.join(directory, ".inventory.lock"), `${process.pid} held\n`);
      const { withJsonFileLock } = await import("@/backend/server/json-lock");
      let message = "";
      try {
        await withJsonFileLock(async () => undefined);
      } catch (error) {
        message = error instanceof Error ? error.message : "";
      }
      expect(message).to.equal("Timed out waiting for the inventory file lock.");
      expect(message).to.not.match(/work site/i);
    } finally {
      if (previousDir === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
      else process.env.SALTBOX_JSON_DATA_DIR = previousDir;
      if (previousTimeout === undefined) delete process.env.SALTBOX_JSON_LOCK_TIMEOUT_MS;
      else process.env.SALTBOX_JSON_LOCK_TIMEOUT_MS = previousTimeout;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps both concurrent JSON writes or returns a conflict", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-json-race-"));
    const previous = process.env.SALTBOX_JSON_DATA_DIR;
    process.env.SALTBOX_JSON_DATA_DIR = directory;
    try {
      const seed = createSeedSystem();
      seed.storeVersion = 1;
      const first = seed.inventoryItems[0];
      const second = seed.inventoryItems[1];
      expect(first).to.not.equal(undefined);
      expect(second).to.not.equal(undefined);
      await persistToJson(seed);

      const writeOne = enqueueJsonWrite(async () => {
        const current = await readJsonFile();
        if (!current) throw new Error("missing json");
        const expected = current.storeVersion ?? 0;
        await new Promise((resolve) => setTimeout(resolve, 30));
        const item = current.inventoryItems.find((entry) => entry.id === first!.id);
        if (!item) throw new Error("missing first item");
        item.quantity += 1;
        await persistToJson(current, expected);
      });
      const writeTwo = enqueueJsonWrite(async () => {
        const current = await readJsonFile();
        if (!current) throw new Error("missing json");
        const expected = current.storeVersion ?? 0;
        await new Promise((resolve) => setTimeout(resolve, 30));
        const item = current.inventoryItems.find((entry) => entry.id === second!.id);
        if (!item) throw new Error("missing second item");
        item.quantity += 3;
        await persistToJson(current, expected);
      });

      const results = await Promise.allSettled([writeOne, writeTwo]);
      const loaded = await readJsonFile();
      const firstAfter = loaded?.inventoryItems.find((entry) => entry.id === first!.id)?.quantity;
      const secondAfter = loaded?.inventoryItems.find((entry) => entry.id === second!.id)?.quantity;
      const successes = results.filter((result) => result.status === "fulfilled").length;
      if (successes === 2) {
        expect(firstAfter).to.equal(first!.quantity + 1);
        expect(secondAfter).to.equal(second!.quantity + 3);
      } else {
        expect(results.some((result) => result.status === "rejected")).to.equal(true);
        expect(
          results.some(
            (result) =>
              result.status === "rejected" && result.reason instanceof ConflictError,
          ),
        ).to.equal(true);
      }
    } finally {
      if (previous === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
      else process.env.SALTBOX_JSON_DATA_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps legacy statuses readable and rejects them on new writes", () => {
    expect(ReceivingOrderStatusSchema.parse("partially-received")).to.equal("partially-received");
    expect(ReceivingOrderStatusWriteSchema.safeParse("partially-received").success).to.equal(false);
    expect(ReceivingOrderStatusWriteSchema.parse("draft")).to.equal("draft");
    expect(ShippingOrderStatusWriteSchema.safeParse("legacy-status").success).to.equal(false);
    expect(ShippingOrderStatusWriteSchema.parse("picking")).to.equal("picking");
  });

  it("flags an invalid receiving status instead of crashing the mapper", () => {
    expect(receivingStatusOrDraft("not-a-status")).to.equal("not-a-status");
  });

  it("keeps invalid JSON cartons on disk after an unrelated save", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-json-quarantine-"));
    const previous = process.env.SALTBOX_JSON_DATA_DIR;
    process.env.SALTBOX_JSON_DATA_DIR = directory;
    try {
      const seed = createSeedSystem();
      const item = seed.inventoryItems[0];
      expect(item).to.not.equal(undefined);
      const raw = {
        ...seed,
        inventoryItems: [
          { ...item!, cartons: [{ licensePlateNumber: "bad", quantity: 1 }] },
          ...seed.inventoryItems.slice(1),
        ],
      };
      const { writeFile, readFile } = await import("node:fs/promises");
      await writeFile(path.join(directory, "inventory.json"), `${JSON.stringify(raw, null, 2)}\n`);
      const loaded = await readJsonFile();
      expect(loaded?.inventoryItems[0]?.cartons ?? []).to.deep.equal([]);
      loaded!.rooms.push({
        id: createId(),
        name: "Quarantine room",
        division: "hyperscale",
      });
      await persistToJson(loaded!);
      const saved = JSON.parse(await readFile(path.join(directory, "inventory.json"), "utf8")) as {
        inventoryItems: Array<{ id: string; cartons?: unknown }>;
      };
      const savedItem = saved.inventoryItems.find((entry) => entry.id === item!.id);
      expect(savedItem?.cartons).to.deep.equal([{ licensePlateNumber: "bad", quantity: 1 }]);
    } finally {
      if (previous === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
      else process.env.SALTBOX_JSON_DATA_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps JSON mode readable when nested cartons are invalid", () => {
    const seed = createSeedSystem();
    const item = seed.inventoryItems[0];
    expect(item).to.not.equal(undefined);
    const recovered = recoverInventoryJson({
      ...seed,
      inventoryItems: [
        { ...item!, cartons: [{ licensePlateNumber: "bad", quantity: 1 }] },
        ...seed.inventoryItems.slice(1),
      ],
    });
    expect(recovered.inventoryItems.length).to.equal(seed.inventoryItems.length);
  });

  it("refuses to rewrite site files when the manifest version is newer", async function () {
    if (usesPostgres()) this.skip();
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-manifest-v2-"));
    const previousData = process.env.SALTBOX_JSON_DATA_DIR;
    const previousSites = process.env.SALTBOX_SITE_DATABASE_DIR;
    process.env.SALTBOX_JSON_DATA_DIR = directory;
    process.env.SALTBOX_SITE_DATABASE_DIR = path.join(directory, "site-databases");
    try {
      const seed = createSeedSystem();
      const { writePartition, ensureSiteDatabases } = await import("@/backend/server/site-files");
      await writePartition(seed);
      const manifestPath = path.join(directory, "site-databases", "manifest.json");
      const { readFile, writeFile } = await import("node:fs/promises");
      const beforeManifest = await readFile(manifestPath, "utf8");
      const siteFiles = (await import("node:fs/promises")).readdir;
      const names = await siteFiles(path.join(directory, "site-databases"));
      const beforeSites = new Map<string, string>();
      for (const name of names) {
        if (!name.endsWith(".json") || name === "manifest.json") continue;
        beforeSites.set(name, await readFile(path.join(directory, "site-databases", name), "utf8"));
      }
      await writeFile(
        manifestPath,
        `${JSON.stringify({ version: 2, databases: JSON.parse(beforeManifest).databases }, null, 2)}\n`,
      );
      let failed = false;
      try {
        await ensureSiteDatabases();
      } catch {
        failed = true;
      }
      expect(failed).to.equal(true);
      expect(await readFile(manifestPath, "utf8")).to.include('"version": 2');
      for (const [name, contents] of beforeSites) {
        expect(await readFile(path.join(directory, "site-databases", name), "utf8")).to.equal(contents);
      }
    } finally {
      if (previousData === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
      else process.env.SALTBOX_JSON_DATA_DIR = previousData;
      if (previousSites === undefined) delete process.env.SALTBOX_SITE_DATABASE_DIR;
      else process.env.SALTBOX_SITE_DATABASE_DIR = previousSites;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a line with more than 500 cartons readable", () => {
    const seed = createSeedSystem();
    const item = seed.inventoryItems[0];
    expect(item).to.not.equal(undefined);
    const cartons = Array.from({ length: 501 }, (_, index) => ({
      licensePlateNumber: String(index + 1).padStart(8, "0"),
      quantity: 1,
    }));
    const recovered = recoverInventoryJson({
      ...seed,
      inventoryItems: [{ ...item!, cartons }, ...seed.inventoryItems.slice(1)],
    });
    expect(recovered.inventoryItems).to.have.length(seed.inventoryItems.length);
  });

  it("rejects a spreadsheet import when the version token is stale", async () => {
    const { readSystem } = await import("@/backend/server/store");
    const system = await readSystem();
    const item = system.inventoryItems[0];
    const location = system.locations.find((entry) => entry.id === item?.locationId);
    expect(item).to.not.equal(undefined);
    expect(location).to.not.equal(undefined);
    const csv = `SKU,UPC,Qty,Location\n${item!.sku},,${item!.quantity},${location!.code}`;
    const preview = await importInventorySpreadsheet({
      text: csv,
      mode: "set",
      dryRun: true,
    });
    expect(preview.version).to.be.a("number");
    let rejected = false;
    try {
      await importInventorySpreadsheet({
        text: csv,
        mode: "set",
        dryRun: true,
        expectedVersion: (preview.version ?? 0) + 1,
      });
    } catch (error) {
      rejected = error instanceof ConflictError && /Preview the spreadsheet again/.test(error.message);
    }
    expect(rejected).to.equal(true);
    const matched = await importInventorySpreadsheet({
      text: csv,
      mode: "set",
      dryRun: true,
      expectedVersion: preview.version,
    });
    expect(matched.dryRun).to.equal(true);
  });

  it("enforces the spreadsheet byte limit in the service layer", async () => {
    let failed = false;
    try {
      await importInventorySpreadsheet({
        text: "x".repeat(LIMITS.spreadsheetMaxBytes + 1),
        mode: "set",
        dryRun: true,
      });
    } catch (error) {
      failed = error instanceof Error && /MB or smaller/.test(error.message);
    }
    expect(failed).to.equal(true);
  });

  it("clears cartons at quantity zero and flags legacy mismatches", () => {
    const item = {
      quantity: 0,
      licensePlateNumber: "00000011",
      cartons: [{ licensePlateNumber: "00000011", quantity: 4 }],
    };
    syncCartonsToQuantity(item, 4, () => "00000012");
    expect(item.cartons).to.deep.equal([]);
    const overage = {
      quantity: 26,
      licensePlateNumber: "00000021",
      cartons: [
        { licensePlateNumber: "00000021", quantity: 6 },
        { licensePlateNumber: "00000022", quantity: 15 },
      ],
    };
    syncCartonsToQuantity(overage, 1, () => "00000023");
    expect(overage.cartons).to.deep.equal([
      { licensePlateNumber: "00000021", quantity: 6 },
      { licensePlateNumber: "00000022", quantity: 15 },
      { licensePlateNumber: "00000023", quantity: 5 },
    ]);
    const mismatches = findCartonMismatches([
      { sku: "CASE", quantity: 5, cartons: [{ licensePlateNumber: "00000011", quantity: 2 }] },
    ]);
    expect(mismatches).to.have.length(1);
  });
});

const live = Boolean(process.env.DATABASE_URL?.trim());

(live ? describe : describe.skip)("postgres data integrity", function () {
  this.timeout(60_000);

  it("does not rewrite the stock log or users on save, and rejects stale versions", async () => {
    resetMigratedForTests();
    await closePool();
    const url = unpooledDatabaseUrl();
    if (!url) throw new Error("DATABASE_URL required");
    const pool = createPool(url);
    try {
      await ensureDatabase(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const beforeUsers = await client.query("SELECT id, xmin FROM users ORDER BY id");
        const beforeLog = await client.query("SELECT id FROM inventory_transactions ORDER BY id");
        const system = await loadSystem(client, { overlaySiteDatabases: false });
        await saveSystem(client, system);
        const afterUsers = await client.query("SELECT id, xmin FROM users ORDER BY id");
        const afterLog = await client.query("SELECT id FROM inventory_transactions ORDER BY id");
        expect(afterUsers.rows.map((row) => row.id)).to.deep.equal(beforeUsers.rows.map((row) => row.id));
        expect(afterLog.rowCount).to.equal(beforeLog.rowCount);

        const item = system.inventoryItems[0];
        if (item) {
          item.version = (item.version ?? 1) + 99;
          item.quantity = item.quantity;
          let conflict = false;
          try {
            await saveSystem(client, system);
          } catch (error) {
            if (!(error instanceof ConflictError)) throw error;
            conflict = true;
          }
          expect(conflict).to.equal(true);
        }
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it("rejects UPDATE DELETE and TRUNCATE on the stock log", async function () {
    const url = unpooledDatabaseUrl();
    if (!url) throw new Error("DATABASE_URL required");
    const pool = createPool(url);
    try {
      await ensureDatabase(pool);
      const version = await pool.query<{ version: string }>("SELECT version() AS version");
      if (/pglite/i.test(version.rows[0]?.version ?? "") || process.env.SALTBOX_PGLITE === "true") {
        this.test!.title += " [skipped: PGlite does not enforce the inventory_transactions TRUNCATE trigger]";
        this.skip();
      }
      await pool.query(
        `INSERT INTO inventory_transactions (
           id, type, occurred_at, sku, quantity_delta, division, actor_kind
         ) VALUES ($1, 'import', now(), 'APPEND-ONLY', 0, 'hyperscale', 'system')
         ON CONFLICT (id) DO NOTHING`,
        [createId()],
      );
      for (const sql of [
        "UPDATE inventory_transactions SET notes = 'x'",
        "DELETE FROM inventory_transactions",
        "TRUNCATE inventory_transactions",
      ]) {
        let failed = false;
        try {
          await pool.query(sql);
        } catch {
          failed = true;
        }
        expect(failed, sql).to.equal(true);
      }
    } finally {
      await pool.end();
    }
  });

  it("rejects a stale overlay-path write and leaves a no-op save unchanged", async function () {
    if (!usesPostgres()) this.skip();
    const first = await readFromPostgres({ transactionLimit: null });
    const stale = structuredClone(first);
    const item = first.inventoryItems[0];
    const staleItem = stale.inventoryItems[0];
    if (!item || !staleItem) this.skip();
    expect(item!.version).to.be.a("number");
    await updatePostgres((system) => {
      const current = system.inventoryItems.find((entry) => entry.id === item!.id);
      if (!current) throw new Error("missing item");
      current.quantity += 1;
    });
    let conflict = false;
    try {
      await updatePostgres((system) => {
        const current = system.inventoryItems.find((entry) => entry.id === staleItem!.id);
        if (!current) throw new Error("missing stale item");
        current.quantity = staleItem!.quantity + 7;
        current.version = staleItem!.version;
      });
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      conflict = true;
    }
    expect(conflict).to.equal(true);
    const before = await readFromPostgres({ transactionLimit: null });
    const versionSum = before.inventoryItems.reduce((sum, entry) => sum + (entry.version ?? 0), 0);
    await updatePostgres(() => undefined);
    const after = await readFromPostgres({ transactionLimit: null });
    const nextSum = after.inventoryItems.reduce((sum, entry) => sum + (entry.version ?? 0), 0);
    expect(nextSum).to.equal(versionSum);
  });

  it("keeps null pallets and backorder lines across an unrelated Postgres save", async function () {
    if (!usesPostgres()) this.skip();
    const orderId = createId();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await pool.query(
        `INSERT INTO receiving_orders (
           id, po_number, received_at, vendor, order_number, carrier_inbound, receiver_name, status, pallets, backorder_lines
         ) VALUES ($1, 'PO-NULL', now(), 'Vendor', 'RO-NULL', 'Carrier', 'Receiver', 'draft', 'null'::jsonb, 'null'::jsonb)`,
        [orderId],
      );
      await updatePostgres((system) => {
        system.rooms.push({ id: createId(), name: "Null save room", division: "hyperscale" });
      });
      const saved = await pool.query<{ pallets: unknown; backorder_lines: unknown }>(
        "SELECT pallets, backorder_lines FROM receiving_orders WHERE id = $1",
        [orderId],
      );
      expect(saved.rows[0]?.pallets).to.equal(null);
      expect(saved.rows[0]?.backorder_lines).to.equal(null);
      const quarantine = await pool.query(
        `SELECT field_name FROM inventory_json_quarantine
         WHERE owner_table = 'receiving_orders' AND owner_id = $1 AND superseded_at IS NULL`,
        [orderId],
      );
      expect(quarantine.rows.map((row) => row.field_name)).to.include("pallets");
      expect(quarantine.rows.map((row) => row.field_name)).to.include("backorder_lines");
    } finally {
      await pool.query("DELETE FROM receiving_orders WHERE id = $1", [orderId]);
      await pool.end();
    }
  });

  it("does not confirm an adjustment from another division", async function () {
    if (!usesPostgres()) this.skip();
    const adjustmentId = createId();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await pool.query(
        `INSERT INTO inventory_transactions (
           id, type, occurred_at, sku, quantity_delta, reference_type, reference_id, division, actor_kind
         ) VALUES ($1, 'adjustment', now(), 'OTHER', 1, 'adjustment', $2, 'security', 'system')`,
        [createId(), adjustmentId],
      );
      const { adjustmentExists } = await import("@/backend/server/pg-store");
      expect(await adjustmentExists(adjustmentId, { division: "hyperscale" })).to.equal(false);
      expect(await adjustmentExists(adjustmentId, { division: "security" })).to.equal(true);
    } finally {
      await pool.end();
    }
  });

  it("does not confirm an adjustment from another site", async function () {
    if (!usesPostgres()) this.skip();
    const adjustmentId = createId();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await readFromPostgres({ transactionLimit: null });
      const sites = await pool.query<{ id: string }>(
        "SELECT id FROM sites WHERE division = 'hyperscale' ORDER BY codename LIMIT 2",
      );
      if ((sites.rowCount ?? 0) < 2) this.skip();
      const siteA = sites.rows[0]!.id;
      const siteB = sites.rows[1]!.id;
      await pool.query(
        `INSERT INTO inventory_transactions (
           id, type, occurred_at, sku, quantity_delta, reference_type, reference_id, division, site_id, actor_kind
         ) VALUES ($1, 'adjustment', now(), 'SITE', 1, 'adjustment', $2, 'hyperscale', $3, 'system')`,
        [createId(), adjustmentId, siteA],
      );
      const { adjustmentExists } = await import("@/backend/server/pg-store");
      expect(
        await adjustmentExists(adjustmentId, { division: "hyperscale", siteId: siteB }),
      ).to.equal(false);
      expect(
        await adjustmentExists(adjustmentId, { division: "hyperscale", siteId: siteA }),
      ).to.equal(true);
    } finally {
      await pool.end();
    }
  });

  it("finds an adjustment older than the newest 500 log rows", async function () {
    if (!usesPostgres()) this.skip();
    const adjustmentId = createId();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await pool.query(
        `INSERT INTO inventory_transactions (
           id, type, occurred_at, sku, quantity_delta, reference_type, reference_id, division, actor_kind
         ) VALUES ($1, 'adjustment', '2020-01-01T00:00:00Z', 'OLD', 1, 'adjustment', $2, 'hyperscale', 'system')`,
        [createId(), adjustmentId],
      );
      for (let index = 0; index < 501; index += 1) {
        await pool.query(
          `INSERT INTO inventory_transactions (
             id, type, occurred_at, sku, quantity_delta, division, actor_kind
           ) VALUES ($1, 'import', now(), 'NEW', 0, 'hyperscale', 'system')`,
          [createId()],
        );
      }
      const { adjustmentExists } = await import("@/backend/server/pg-store");
      expect(await adjustmentExists(adjustmentId, { division: "hyperscale" })).to.equal(true);
      const recent = await readFromPostgres({ transactionLimit: 500 });
      expect(
        recent.transactions.some((entry) => entry.referenceId === adjustmentId),
      ).to.equal(false);
    } finally {
      await pool.end();
    }
  });

  it("deletes one inventory item without removing the others", async function () {
    if (!usesPostgres()) this.skip();
    const before = await readFromPostgres({ transactionLimit: null });
    const victim = before.inventoryItems[0];
    if (!victim || before.inventoryItems.length < 2) this.skip();
    await updatePostgres((system) => {
      system.inventoryItems = system.inventoryItems.filter((item) => item.id !== victim!.id);
    });
    const after = await readFromPostgres({ transactionLimit: null });
    expect(after.inventoryItems.some((item) => item.id === victim!.id)).to.equal(false);
    expect(after.inventoryItems.length).to.equal(before.inventoryItems.length - 1);
    expect(after.locations.length).to.equal(before.locations.length);
    expect(after.users.length).to.equal(before.users.length);
  });

  it("deletes receiving orders, purchase orders, and site transfers without touching the log", async function () {
    if (!usesPostgres()) this.skip();
    const receivingId = createId();
    const purchaseId = createId();
    const transferId = createId();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await readFromPostgres({ transactionLimit: null });
      const sites = await pool.query<{ id: string }>(
        "SELECT id FROM sites WHERE division = 'hyperscale' ORDER BY codename LIMIT 2",
      );
      const locations = await pool.query<{ id: string }>(
        "SELECT id FROM locations WHERE division = 'hyperscale' ORDER BY code LIMIT 2",
      );
      if ((sites.rowCount ?? 0) < 2 || (locations.rowCount ?? 0) < 2) this.skip();
      await pool.query(
        `INSERT INTO receiving_orders (
           id, po_number, received_at, vendor, order_number, carrier_inbound, receiver_name, status
         ) VALUES ($1, 'PO-DEL', now(), 'Vendor', 'RO-DEL', 'Carrier', 'Receiver', 'draft')`,
        [receivingId],
      );
      await pool.query(
        `INSERT INTO purchase_orders (id, purchase_order_number, generated_at, division)
         VALUES ($1, 'PO-DEL', now(), 'hyperscale')`,
        [purchaseId],
      );
      await pool.query(
        `INSERT INTO site_transfers (
           id, division, status, sku, quantity, source_site_id, source_location_id,
           destination_site_id, destination_location_id, ordered_by, ordered_at
         ) VALUES ($1, 'hyperscale', 'ordered', 'CAT6', 1, $2, $3, $4, $5, 'tester', now())`,
        [transferId, sites.rows[0]!.id, locations.rows[0]!.id, sites.rows[1]!.id, locations.rows[1]!.id],
      );
      const before = await readFromPostgres({ transactionLimit: null });
      const logCount = before.transactions.length;
      await updatePostgres((system) => {
        system.receivingOrders = system.receivingOrders.filter((row) => row.id !== receivingId);
        system.purchaseOrders = system.purchaseOrders.filter((row) => row.id !== purchaseId);
        system.siteTransfers = (system.siteTransfers ?? []).filter((row) => row.id !== transferId);
      });
      const after = await readFromPostgres({ transactionLimit: null });
      expect(after.receivingOrders.some((row) => row.id === receivingId)).to.equal(false);
      expect(after.purchaseOrders.some((row) => row.id === purchaseId)).to.equal(false);
      expect((after.siteTransfers ?? []).some((row) => row.id === transferId)).to.equal(false);
      expect(after.transactions.length).to.equal(logCount);
    } finally {
      await pool.query("DELETE FROM receiving_orders WHERE id = $1", [receivingId]);
      await pool.query("DELETE FROM purchase_orders WHERE id = $1", [purchaseId]);
      await pool.query("DELETE FROM site_transfers WHERE id = $1", [transferId]);
      await pool.end();
    }
  });

  it("does not release an orphan allocation or drop a flagged JSON line on read", async function () {
    if (!usesPostgres()) this.skip();
    const allocationId = createId();
    const jsonOnlyId = createId();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await readFromPostgres({ transactionLimit: null });
      const location = await pool.query<{ id: string; site_id: string | null }>(
        "SELECT id, site_id FROM locations WHERE division = 'hyperscale' AND site_id IS NOT NULL LIMIT 1",
      );
      const site = await pool.query<{ database_name: string; site_id: string; payload: { inventoryItems?: unknown[] } }>(
        "SELECT database_name, site_id, payload FROM site_databases LIMIT 1",
      );
      if (!location.rows[0] || !site.rows[0]) this.skip();
      const logBefore = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM inventory_transactions");
      await pool.query(
        `INSERT INTO inventory_allocations (
           id, division, kind, status, sku, quantity, location_id, inventory_item_id, created_at
         ) VALUES ($1, 'hyperscale', 'pick', 'open', 'ORPHAN', 1, $2, $3, now())`,
        [allocationId, location.rows[0]!.id, createId()],
      );
      const payload = site.rows[0]!.payload ?? {};
      const items = Array.isArray(payload.inventoryItems) ? payload.inventoryItems : [];
      await pool.query(
        "UPDATE site_databases SET payload = $2::jsonb WHERE database_name = $1",
        [
          site.rows[0]!.database_name,
          JSON.stringify({
            ...payload,
            inventoryItems: [
              ...items,
              {
                id: jsonOnlyId,
                sku: "JSON-ONLY",
                locationId: location.rows[0]!.id,
                quantity: 2,
                division: "hyperscale",
              },
            ],
          }),
        ],
      );
      await readFromPostgres({ transactionLimit: null });
      const allocation = await pool.query<{ status: string }>(
        "SELECT status FROM inventory_allocations WHERE id = $1",
        [allocationId],
      );
      expect(allocation.rows[0]?.status).to.equal("open");
      const logAfter = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM inventory_transactions");
      expect(logAfter.rows[0]?.n).to.equal(logBefore.rows[0]?.n);
      const saved = await pool.query<{ payload: { inventoryItems?: Array<{ id: string }> } }>(
        "SELECT payload FROM site_databases WHERE database_name = $1",
        [site.rows[0]!.database_name],
      );
      expect(saved.rows[0]?.payload.inventoryItems?.some((item) => item.id === jsonOnlyId)).to.equal(true);
    } finally {
      await pool.query("DELETE FROM inventory_allocations WHERE id = $1", [allocationId]);
      await pool.end();
    }
  });

  it("deactivates a missing user and keeps log rows after a location delete", async function () {
    if (!usesPostgres()) this.skip();
    const before = await readFromPostgres({ transactionLimit: null });
    const user = before.users.find((row) => row.isActive && row.role !== "manager");
    const location = before.locations.find(
      (row) =>
        !before.inventoryItems.some((item) => item.locationId === row.id) &&
        before.transactions.some((txn) => txn.locationId === row.id),
    );
    if (!user) this.skip();
    await updatePostgres((system) => {
      system.users = system.users.filter((row) => row.id !== user!.id);
    });
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      const stored = await pool.query<{ is_active: boolean }>(
        "SELECT is_active FROM users WHERE id = $1",
        [user!.id],
      );
      expect(stored.rows[0]?.is_active).to.equal(false);
      if (location) {
        const logId = before.transactions.find((txn) => txn.locationId === location.id)?.id;
        await updatePostgres((system) => {
          system.locations = system.locations.filter((row) => row.id !== location.id);
        });
        const kept = await pool.query("SELECT id FROM inventory_transactions WHERE id = $1", [logId]);
        expect(kept.rowCount).to.equal(1);
        await updatePostgres((system) => {
          if (!system.locations.some((row) => row.id === location.id)) system.locations.push(location);
        });
      }
    } finally {
      await pool.query("UPDATE users SET is_active = true WHERE id = $1", [user!.id]);
      await pool.end();
    }
  });

  it("round-trips a targeted save without dropping allocations or plates", async function () {
    if (!usesPostgres()) this.skip();
    const loaded = await readFromPostgres();
    const allocationCount = loaded.allocations?.length ?? 0;
    const plateCount = loaded.licensePlates.length;
    await updatePostgres((system) => {
      system.inventoryItems = system.inventoryItems.filter((item) => item.sku !== "NO-SUCH-SKU");
    });
    const again = await readFromPostgres();
    expect(again.allocations?.length ?? 0).to.equal(allocationCount);
    expect(again.licensePlates.length).to.equal(plateCount);
  });

  it("upgrades a master schema that still has legacy log rows, statuses, and JSON duplicates", async function () {
    this.timeout(120_000);
    const base = unpooledDatabaseUrl();
    if (!base) throw new Error("DATABASE_URL required");
    const adminUrl = new URL(base);
    adminUrl.pathname = "/postgres";
    const dbName = `saltbox_upgrade_${process.pid}`;
    const admin = createPool(adminUrl.toString());
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }

    const upgradeUrl = new URL(base);
    upgradeUrl.pathname = `/${dbName}`;
    const pool = createPool(upgradeUrl.toString());
    const roomId = createId();
    const locationId = createId();
    const keeperId = createId();
    const duplicateId = createId();
    const jsonOnlyId = createId();
    const siteId = createId();
    const receiptId = createId();
    const unbalancedId = createId();
    const receivingId = createId();
    const shippingId = createId();
    try {
      const { MIGRATIONS } = await import("@/backend/server/db");
      const { readFile } = await import("node:fs/promises");
      const client = await pool.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            id TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `);
        for (const migration of MIGRATIONS) {
          if (/^0(2[2-9]|3[0-9])_/.test(migration.id)) {
            continue;
          }
          const sql = await readFile(path.join(process.cwd(), "backend/db", migration.file), "utf8");
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
        }

        await client.query(
          `INSERT INTO rooms (id, name, division) VALUES ($1, 'Upgrade', 'hyperscale')`,
          [roomId],
        );
        await client.query(
          `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'A-01-01', $2, 'hyperscale')`,
          [locationId, roomId],
        );
        await client.query(
          `INSERT INTO sites (id, division, codename, state, city, name, database_name)
           VALUES ($1, 'hyperscale', 'ALPHA', 'GA', 'Atlanta', 'Alpha', 'saltbox_hyperscale_alpha')`,
          [siteId],
        );
        await client.query(
          `INSERT INTO inventory_items (id, sku, upc, batch, location_id, quantity, description, division)
           VALUES ($1, 'CAT6', '111', 'B1', $2, 4, 'Cable', 'hyperscale'),
                  ($3, 'CAT6', '111', 'B1', $2, 3, 'Cable', 'hyperscale')`,
          [keeperId, locationId, duplicateId],
        );
        await client.query(
          `INSERT INTO inventory_transactions (
             id, type, occurred_at, sku, quantity_delta, quantity_before, quantity_after, division
           ) VALUES
             ($1, 'receipt', now(), 'CAT6', 1, 0, 1, 'hyperscale'),
             ($2, 'adjustment', now(), 'CAT6', 2, 4, 9, 'hyperscale')`,
          [receiptId, unbalancedId],
        );
        await client.query(
          `INSERT INTO receiving_orders (
             id, po_number, received_at, vendor, order_number, carrier_inbound, receiver_name, status
           ) VALUES ($1, 'PO-1', now(), 'Vendor', 'RO-1', 'Carrier', 'Receiver', 'partially-received')`,
          [receivingId],
        );
        await client.query(
          `INSERT INTO shipping_orders (
             id, shipped_at, customer, shipment_number, carrier_outbound, shipper_name, status
           ) VALUES ($1, now(), 'Customer', 'SH-1', 'Carrier', 'Shipper', 'legacy-status')`,
          [shippingId],
        );
        await client.query(
          `INSERT INTO site_databases (database_name, site_id, division, payload)
           VALUES ('saltbox_hyperscale_alpha', $1, 'hyperscale', $2::jsonb)`,
          [
            siteId,
            JSON.stringify({
              inventoryItems: [
                {
                  id: jsonOnlyId,
                  sku: "CAT6",
                  upc: "111",
                  batch: "B1",
                  locationId,
                  quantity: 2,
                  description: "Cable",
                  division: "hyperscale",
                },
              ],
            }),
          ],
        );
      } finally {
        client.release();
      }

      await ensureDatabase(pool, { migrate: true });
      const types = await pool.query<{ type: string }>(
        "SELECT type FROM inventory_transactions ORDER BY type",
      );
      expect(types.rows.map((row) => row.type)).to.include("receipt");
      const balanced = await pool.query<{ quantity_after: number }>(
        "SELECT quantity_after FROM inventory_transactions WHERE id = $1",
        [unbalancedId],
      );
      expect(balanced.rows[0]?.quantity_after).to.equal(9);
      const corrected = await pool.query<{ quantity_after_corrected: number }>(
        "SELECT quantity_after_corrected FROM inventory_transactions WHERE id = $1",
        [unbalancedId],
      );
      expect(corrected.rows[0]?.quantity_after_corrected).to.equal(6);
      const statuses = await pool.query<{ status: string; status_needs_review: boolean }>(
        "SELECT status, status_needs_review FROM receiving_orders WHERE id = $1",
        [receivingId],
      );
      expect(statuses.rows[0]?.status).to.equal("partially-received");
      expect(statuses.rows[0]?.status_needs_review).to.equal(true);
      const items = await pool.query<{ quantity: number }>(
        "SELECT quantity FROM inventory_items WHERE sku = 'CAT6'",
      );
      expect(items.rowCount).to.equal(1);
      expect(items.rows[0]?.quantity).to.equal(7);
      const flagged = await pool.query<{ notes: string }>(
        "SELECT notes FROM inventory_duplicate_merge_log WHERE merged_id = $1",
        [jsonOnlyId],
      );
      expect(flagged.rows[0]?.notes).to.match(/Live quantity was not changed/);
      const saveClient = await pool.connect();
      try {
        const system = await loadSystem(saveClient, { overlaySiteDatabases: false });
        await saveSystem(saveClient, system);
      } finally {
        saveClient.release();
      }
    } finally {
      await pool.end();
      const cleanup = createPool(adminUrl.toString());
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await cleanup.end();
      }
    }
  });

  it("flags a merged line whose cartons did not match before the merge", async function () {
    if (!usesPostgres()) this.skip();
    const base = unpooledDatabaseUrl();
    if (!base) throw new Error("DATABASE_URL required");
    const adminUrl = new URL(base);
    adminUrl.pathname = "/postgres";
    const dbName = `saltbox_dup_mix_${process.pid}`;
    const admin = createPool(adminUrl.toString());
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    const upgradeUrl = new URL(base);
    upgradeUrl.pathname = `/${dbName}`;
    const pool = createPool(upgradeUrl.toString());
    const roomId = createId();
    const locationId = createId();
    const keeperId = createId();
    const mixedId = createId();
    try {
      const { MIGRATIONS } = await import("@/backend/server/db");
      const { readFile } = await import("node:fs/promises");
      const client = await pool.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            id TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `);
        for (const migration of MIGRATIONS) {
          if (/^0(2[2-9]|3[0-9])_/.test(migration.id)) continue;
          const sql = await readFile(path.join(process.cwd(), "backend/db", migration.file), "utf8");
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
        }
        await client.query(
          `INSERT INTO rooms (id, name, division) VALUES ($1, 'Mix', 'hyperscale')`,
          [roomId],
        );
        await client.query(
          `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'M-01-01', $2, 'hyperscale')`,
          [locationId, roomId],
        );
        await client.query(
          `INSERT INTO inventory_items (
             id, sku, upc, batch, location_id, quantity, description, division, cartons, updated_at
           ) VALUES
             ($1, 'FX-DUP-MIX', '111', 'B1', $3, 10, 'Cable', 'hyperscale', $4::jsonb, '2026-01-01T00:00:00Z'),
             ($2, 'FX-DUP-MIX', '111', 'B1', $3, 15, 'Cable', 'hyperscale', $5::jsonb, '2026-01-02T00:00:00Z')`,
          [
            keeperId,
            mixedId,
            locationId,
            JSON.stringify([{ licensePlateNumber: "00000011", quantity: 15 }]),
            JSON.stringify([{ licensePlateNumber: "00000012", quantity: 10 }]),
          ],
        );
      } finally {
        client.release();
      }

      await ensureDatabase(pool, { migrate: true });
      const merged = await pool.query<{ id: string; quantity: number; cartons: unknown }>(
        "SELECT id, quantity, cartons FROM inventory_items WHERE sku = 'FX-DUP-MIX'",
      );
      expect(merged.rowCount).to.equal(1);
      expect(merged.rows[0]?.id).to.equal(keeperId);
      expect(merged.rows[0]?.quantity).to.equal(25);
      const flag = await pool.query<{
        inventory_item_id: string;
        quantity: number;
        carton_quantity: number;
      }>(
        `SELECT inventory_item_id, quantity, carton_quantity
         FROM inventory_carton_mismatch_flags
         WHERE inventory_item_id = $1`,
        [keeperId],
      );
      expect(flag.rowCount).to.equal(1);
      expect(flag.rows[0]?.quantity).to.not.equal(flag.rows[0]?.carton_quantity);
      const loadClient = await pool.connect();
      try {
        const loaded = await loadSystem(loadClient, { overlaySiteDatabases: false });
        const keeper = loaded.inventoryItems.find((item) => item.id === keeperId);
        expect(keeper).to.not.equal(undefined);
        expect(flag.rows[0]?.quantity).to.not.equal(flag.rows[0]?.carton_quantity);
        const archived = await pool.query(
          "SELECT id FROM inventory_items_duplicate_archive WHERE id = $1",
          [mixedId],
        );
        expect(archived.rowCount).to.equal(1);
      } finally {
        loadClient.release();
      }
    } finally {
      await pool.end();
      const cleanup = createPool(adminUrl.toString());
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await cleanup.end();
      }
    }
  });

  it("upgrades a database that already ran the d6b4159 migrations", async function () {
    if (!usesPostgres()) this.skip();
    const base = unpooledDatabaseUrl();
    if (!base) throw new Error("DATABASE_URL required");
    const adminUrl = new URL(base);
    adminUrl.pathname = "/postgres";
    const dbName = `saltbox_d6_${process.pid}`;
    const admin = createPool(adminUrl.toString());
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    const upgradeUrl = new URL(base);
    upgradeUrl.pathname = `/${dbName}`;
    const pool = createPool(upgradeUrl.toString());
    const itemId = createId();
    const jsonOnlyId = createId();
    const locationId = createId();
    const roomId = createId();
    const siteId = createId();
    const txnId = createId();
    const receivingId = createId();
    try {
      const { MIGRATIONS } = await import("@/backend/server/db");
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const run = promisify(execFile);
      const client = await pool.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            id TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `);
        for (const migration of MIGRATIONS) {
          if (/^0(2[2-9]|3[0-9])_/.test(migration.id)) continue;
          const shown = await run("git", ["show", `d6b4159:backend/db/${migration.file}`], {
            cwd: process.cwd(),
            maxBuffer: 10_000_000,
          });
          await client.query(shown.stdout);
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
        }
        await client.query(`INSERT INTO rooms (id, name, division) VALUES ($1, 'Upgrade', 'hyperscale')`, [roomId]);
        await client.query(
          `INSERT INTO sites (id, division, codename, state, city, name, database_name)
           VALUES ($1, 'hyperscale', 'ALPHA', 'GA', 'Atlanta', 'Alpha', 'saltbox_hyperscale_alpha')`,
          [siteId],
        );
        await client.query(
          `INSERT INTO locations (id, code, room_id, division, site_id) VALUES ($1, 'A-01-01', $2, 'hyperscale', $3)`,
          [locationId, roomId, siteId],
        );
        await client.query(
          `INSERT INTO inventory_items (id, sku, upc, batch, location_id, quantity, description, division)
           VALUES ($1, 'CAT6', '111', 'B1', $2, 4, 'Cable', 'hyperscale')`,
          [itemId, locationId],
        );
        await client.query(
          `INSERT INTO inventory_transactions (
             id, type, occurred_at, sku, quantity_delta, quantity_before, quantity_after, division, location_id
           ) VALUES ($1, 'adjustment', now(), 'CAT6', 2, 4, 9, 'hyperscale', $2)`,
          [txnId, locationId],
        );
        await client.query(
          `INSERT INTO receiving_orders (
             id, po_number, received_at, vendor, order_number, carrier_inbound, receiver_name, status
           ) VALUES ($1, 'PO-1', now(), 'Vendor', 'RO-1', 'Carrier', 'Receiver', 'partially-received')`,
          [receivingId],
        );
        await client.query(
          `INSERT INTO site_databases (database_name, site_id, division, payload)
           VALUES ('saltbox_hyperscale_alpha', $1, 'hyperscale', $2::jsonb)`,
          [
            siteId,
            JSON.stringify({
              inventoryItems: [
                {
                  id: jsonOnlyId,
                  sku: "CAT6",
                  upc: "111",
                  batch: "B1",
                  locationId,
                  quantity: 2,
                  description: "Cable",
                  division: "hyperscale",
                },
              ],
            }),
          ],
        );
        for (const id of ["022_data_integrity", "023_legacy_transaction_types", "024_actor_and_legacy_types"]) {
          const file = id === "022_data_integrity" ? "022_data_integrity.sql" : `${id}.sql`;
          const shown = await run("git", ["show", `d6b4159:backend/db/${file}`], {
            cwd: process.cwd(),
            maxBuffer: 10_000_000,
          });
          await client.query(shown.stdout);
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [id]);
        }
      } finally {
        client.release();
      }
      await ensureDatabase(pool, { migrate: true });
      const qty = await pool.query<{ quantity_after: number; quantity_after_corrected: number }>(
        "SELECT quantity_after, quantity_after_corrected FROM inventory_transactions WHERE id = $1",
        [txnId],
      );
      expect(qty.rows[0]?.quantity_after).to.equal(9);
      expect(qty.rows[0]?.quantity_after_corrected).to.equal(6);
      const status = await pool.query<{ status: string; status_needs_review: boolean }>(
        "SELECT status, status_needs_review FROM receiving_orders WHERE id = $1",
        [receivingId],
      );
      expect(status.rows[0]?.status).to.equal("partially-received");
      expect(status.rows[0]?.status_needs_review).to.equal(true);
      const total = await pool.query<{ quantity: number }>(
        "SELECT COALESCE(SUM(quantity), 0)::int AS quantity FROM inventory_items",
      );
      expect(total.rows[0]?.quantity).to.equal(4);
      await ensureDatabase(pool, { migrate: true });
      const again = await pool.query<{ quantity: number }>(
        "SELECT COALESCE(SUM(quantity), 0)::int AS quantity FROM inventory_items",
      );
      expect(again.rows[0]?.quantity).to.equal(4);
    } finally {
      await pool.end();
      const cleanup = createPool(adminUrl.toString());
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await cleanup.end();
      }
    }
  });

  it("replaces the case-sensitive location code constraint with a case-insensitive index", async function () {
    if (!usesPostgres()) this.skip();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await ensureDatabase(pool, { migrate: true });
      const constraint = await pool.query(
        "SELECT conname FROM pg_constraint WHERE conname = 'locations_division_code_key'",
      );
      expect(constraint.rowCount).to.equal(0);
      const index = await pool.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE indexname = 'locations_division_code_ci_key'",
      );
      expect(index.rows[0]?.indexdef ?? "").to.match(/lower\((trim\(code\)|TRIM\(BOTH FROM code\))\)/i);
      const room = await pool.query<{ id: string }>(
        "SELECT id FROM rooms WHERE division = 'hyperscale' LIMIT 1",
      );
      if (!room.rows[0]) this.skip();
      await pool.query(
        `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'DK-07', $2, 'hyperscale')`,
        [createId(), room.rows[0].id],
      );
      let rejected = false;
      try {
        await pool.query(
          `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'dk-07', $2, 'hyperscale')`,
          [createId(), room.rows[0].id],
        );
      } catch {
        rejected = true;
      }
      expect(rejected).to.equal(true);
      await pool.query("DELETE FROM locations WHERE lower(trim(code)) = 'dk-07'");
    } finally {
      await pool.end();
    }
  });

  it("keeps facility-transfer cartons aligned and one trailer row in Postgres", async function () {
    if (!usesPostgres()) this.skip();
    const loaded = await readFromPostgres({ transactionLimit: null });
    const alpha = (loaded.sites ?? []).find((site) => site.codename === "ALPHA");
    const beta = (loaded.sites ?? []).find((site) => site.codename === "BETA");
    const fiber = loaded.inventoryItems.find((item) => item.sku === "FBR-LC-12-100");
    if (!alpha || !beta || !fiber) this.skip();
    const { loadFacilityTransfer, receiveFacilityTransfer } = await import("@/lib/transfers/facility");
    await updatePostgres((system) => {
      const item = system.inventoryItems.find((entry) => entry.id === fiber!.id);
      if (!item) throw new Error("missing fiber");
      item.cartons = [
        { licensePlateNumber: "00000051", quantity: 6 },
        { licensePlateNumber: "00000052", quantity: 4 },
      ];
      item.quantity = 10;
      loadFacilityTransfer(system, {
        actingSiteId: alpha!.id,
        inventoryItemId: item.id,
        destinationSiteId: beta!.id,
        trailerCode: "TN000189",
        quantity: 4,
        loadedBy: "Riley Associate",
        now: "2026-10-30T15:00:00.000Z",
      });
    });
    const afterLoad = await readFromPostgres({ transactionLimit: null });
    const source = afterLoad.inventoryItems.find((item) => item.id === fiber!.id);
    const cartonSum = (source?.cartons ?? []).reduce((sum, carton) => sum + carton.quantity, 0);
    expect(source?.quantity).to.equal(6);
    expect(cartonSum).to.equal(6);
    const transfer = (afterLoad.facilityTransfers ?? []).find((entry) => entry.trailerCode === "TN000189");
    expect(transfer).to.not.equal(undefined);
    await updatePostgres((system) => {
      receiveFacilityTransfer(system, {
        actingSiteId: beta!.id,
        transferId: transfer!.id,
        verified: true,
        lines: [{ lineId: transfer!.lines[0]!.id, quantity: 4 }],
        receivedBy: "Jordan Associate",
        now: "2026-10-30T16:00:00.000Z",
      });
    });
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      const trailers = await pool.query(
        "SELECT id FROM trailers WHERE division = 'hyperscale' AND code = 'TN000189'",
      );
      expect(trailers.rowCount).to.equal(1);
    } finally {
      await pool.end();
    }
  });

  it("flags a random transaction reference in the orphan audit query", async function () {
    if (!usesPostgres()) this.skip();
    const pool = createPool(unpooledDatabaseUrl()!);
    const txnId = createId();
    try {
      await pool.query(
        `INSERT INTO inventory_transactions (
           id, type, occurred_at, sku, quantity_delta, inventory_item_id, division, actor_kind
         ) VALUES ($1, 'import', now(), 'ORPHAN', 0, $2, 'hyperscale', 'system')`,
        [txnId, createId()],
      );
      const sql = await import("node:fs/promises").then((fs) =>
        fs.readFile(path.join(process.cwd(), "backend/db/harness/audit-queries.sql"), "utf8"),
      );
      const { splitAuditQueries } = await import("@/backend/db/harness/audit");
      const query = splitAuditQueries(sql).find((entry) => entry.id === "4e");
      expect(query).to.not.equal(undefined);
      const found = await pool.query(query!.sql);
      expect(found.rows.some((row) => row.record_id === txnId && row.flag === "orphan-reference")).to.equal(true);
    } finally {
      await pool.end();
    }
  });

  it("quarantines a corrupt site payload, invalid divisions, and ledger reservations", async function () {
    if (!usesPostgres()) this.skip();
    const pool = createPool(unpooledDatabaseUrl()!);
    try {
      await readFromPostgres({ transactionLimit: null });
      const site = await pool.query<{ database_name: string; site_id: string; payload: unknown }>(
        "SELECT database_name, site_id, payload FROM site_databases LIMIT 1",
      );
      const user = await pool.query<{ id: string }>("SELECT id FROM users LIMIT 1");
      if (!site.rows[0] || !user.rows[0]) this.skip();
      await pool.query(
        "UPDATE site_databases SET payload = $2::jsonb WHERE database_name = $1",
        [site.rows[0].database_name, JSON.stringify({ broken: true })],
      );
      await pool.query(
        "UPDATE users SET allowed_divisions = $2::jsonb WHERE id = $1",
        [user.rows[0].id, JSON.stringify(["not-a-division"])],
      );
      const ledgerBefore = await pool.query<{ next_ordinal: number }>(
        "SELECT next_ordinal FROM license_plate_ledger WHERE id = 1",
      );
      await pool.query(
        "UPDATE license_plate_ledger SET reservations = $1::jsonb WHERE id = 1",
        [JSON.stringify({ bad: true })],
      );
      await updatePostgres((system) => {
        system.rooms.push({ id: createId(), name: "Quarantine room", division: "hyperscale" });
      });
      const quarantined = await pool.query<{ field_name: string }>(
        `SELECT field_name FROM inventory_json_quarantine
         WHERE superseded_at IS NULL
           AND field_name IN ('payload', 'allowed_divisions', 'reservations')`,
      );
      expect(quarantined.rows.map((row) => row.field_name)).to.include("payload");
      expect(quarantined.rows.map((row) => row.field_name)).to.include("allowed_divisions");
      expect(quarantined.rows.map((row) => row.field_name)).to.include("reservations");
      const divisions = await pool.query<{ allowed_divisions: unknown }>(
        "SELECT allowed_divisions FROM users WHERE id = $1",
        [user.rows[0].id],
      );
      expect(divisions.rows[0]?.allowed_divisions).to.deep.equal(["not-a-division"]);
      const ledgerAfter = await pool.query<{ next_ordinal: number; reservations: unknown }>(
        "SELECT next_ordinal, reservations FROM license_plate_ledger WHERE id = 1",
      );
      expect(ledgerAfter.rows[0]?.next_ordinal ?? 0).to.be.at.least(ledgerBefore.rows[0]?.next_ordinal ?? 0);
      expect(ledgerAfter.rows[0]?.reservations).to.deep.equal({ bad: true });
      await pool.query(
        "UPDATE site_databases SET payload = $2::jsonb WHERE database_name = $1",
        [site.rows[0].database_name, JSON.stringify(site.rows[0].payload)],
      );
      await pool.query("UPDATE users SET allowed_divisions = NULL WHERE id = $1", [user.rows[0].id]);
      await pool.query(
        "UPDATE license_plate_ledger SET reservations = '[]'::jsonb WHERE id = 1",
      );
    } finally {
      await pool.end();
    }
  });

  it("does not reseed demo stock after a demo user is deleted", async function () {
    if (!usesPostgres()) this.skip();
    const before = await readFromPostgres({ transactionLimit: null });
    const { DEMO_ACCOUNTS } = await import("@/lib/auth/demo-accounts");
    const demoEmails = new Set(DEMO_ACCOUNTS.map((account) => account.email));
    const demo = before.users.find((user) => demoEmails.has(user.email) && user.role !== "manager");
    const itemCount = before.inventoryItems.length;
    const itemIds = before.inventoryItems.map((item) => item.id).sort();
    if (!demo) this.skip();
    await updatePostgres((system) => {
      system.users = system.users.filter((user) => user.id !== demo!.id);
    });
    const afterDelete = await readFromPostgres({ transactionLimit: null });
    expect(afterDelete.users.some((user) => user.id === demo!.id && user.isActive)).to.equal(false);
    expect(afterDelete.inventoryItems.map((item) => item.id).sort()).to.deep.equal(itemIds);
    expect(afterDelete.inventoryItems.length).to.equal(itemCount);
    const previous = process.env.SALTBOX_DISABLE_DEMO_USERS;
    process.env.SALTBOX_DISABLE_DEMO_USERS = "true";
    try {
      const disabled = await readFromPostgres({ transactionLimit: null });
      expect(disabled.inventoryItems.length).to.equal(itemCount);
    } finally {
      if (previous === undefined) delete process.env.SALTBOX_DISABLE_DEMO_USERS;
      else process.env.SALTBOX_DISABLE_DEMO_USERS = previous;
      const pool = createPool(unpooledDatabaseUrl()!);
      try {
        await pool.query("UPDATE users SET is_active = true WHERE id = $1", [demo!.id]);
      } finally {
        await pool.end();
      }
    }
  });

  it("creates the case-insensitive location index on a fresh database and an existing one", async function () {
    if (!usesPostgres()) this.skip();
    const base = unpooledDatabaseUrl();
    if (!base) throw new Error("DATABASE_URL required");
    const adminUrl = new URL(base);
    adminUrl.pathname = "/postgres";
    const dbName = `saltbox_dk07_${process.pid}`;
    const admin = createPool(adminUrl.toString());
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    const upgradeUrl = new URL(base);
    upgradeUrl.pathname = `/${dbName}`;
    const pool = createPool(upgradeUrl.toString());
    try {
      const { readFile } = await import("node:fs/promises");
      await pool.query(await readFile(path.join(process.cwd(), "backend/db/schema.sql"), "utf8"));
      await pool.query(await readFile(path.join(process.cwd(), "backend/db/008_divisions.sql"), "utf8"));
      const roomId = createId();
      await pool.query(`INSERT INTO rooms (id, name, division) VALUES ($1, 'DK', 'hyperscale')`, [roomId]);
      await pool.query(
        `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'Case-1', $2, 'hyperscale')`,
        [createId(), roomId],
      );
      await pool.query(
        `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'case-1', $2, 'hyperscale')`,
        [createId(), roomId],
      );
      await pool.query("DELETE FROM locations WHERE room_id = $1", [roomId]);
      await ensureDatabase(pool, { migrate: true });
      const index = await pool.query(
        "SELECT indexname FROM pg_indexes WHERE indexname = 'locations_division_code_ci_key'",
      );
      expect(index.rowCount).to.equal(1);
      await pool.query(
        `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'Case-1', $2, 'hyperscale')`,
        [createId(), roomId],
      );
      let rejected = false;
      try {
        await pool.query(
          `INSERT INTO locations (id, code, room_id, division) VALUES ($1, 'case-1', $2, 'hyperscale')`,
          [createId(), roomId],
        );
      } catch {
        rejected = true;
      }
      expect(rejected).to.equal(true);
    } finally {
      await pool.end();
      const cleanup = createPool(adminUrl.toString());
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await cleanup.end();
      }
    }
  });

  it("resyncs cartons when dock freight is deleted on Postgres", async function () {
    if (!usesPostgres()) this.skip();
    const { deleteInboundEntry } = await import("@/lib/inbound/entry");
    const { INBOUND_DOCK_DELETE_CONFIRMATION } = await import("@/lib/inventory-schema");
    const loaded = await readFromPostgres({ transactionLimit: null });
    const location = loaded.locations.find((entry) => entry.division !== "security") ?? loaded.locations[0];
    if (!location) this.skip();
    const poId = createId();
    const loadId = createId();
    const itemId = createId();
    await updatePostgres((system) => {
      system.purchaseOrders.push({
        id: poId,
        purchaseOrderNumber: "PO-CS15",
        generatedAt: "2026-10-30T15:00:00.000Z",
        jobIdNumber: null,
        division: "hyperscale",
        lines: [],
      });
      system.receivingOrders.push({
        id: loadId,
        poNumber: "PO-CS15",
        receivedAt: "2026-10-30T15:00:00.000Z",
        vendor: "Vendor",
        orderNumber: "RO-CS15",
        carrierInbound: "Carrier",
        receiverName: "Receiver",
        loadPalletCount: 1,
        status: "received",
        intake: "dock",
        backorderLines: [],
        isPartialed: false,
        workingPalletId: null,
        pallets: [],
      });
      system.inventoryItems.push({
        id: itemId,
        sku: "CS15-SKU",
        batch: null,
        locationId: location!.id,
        quantity: 4,
        cartons: [{ licensePlateNumber: "00000061", quantity: 4 }],
        division: "hyperscale",
        manufacturer: "",
        color: null,
        fiber: null,
      });
      system.transactions.unshift({
        id: createId(),
        type: "putaway",
        occurredAt: "2026-10-30T15:00:00.000Z",
        sku: "CS15-SKU",
        batch: null,
        inventoryItemId: itemId,
        locationId: location!.id,
        destinationLocationId: null,
        quantityDelta: 4,
        referenceType: "receiving-order",
        referenceId: loadId,
        division: "hyperscale",
      });
      const result = deleteInboundEntry(system, poId, {
        actorRole: "coordinator",
        actorId: "bbbb4444-4444-4444-8444-444444444444",
        dockConfirmText: INBOUND_DOCK_DELETE_CONFIRMATION,
        now: "2026-10-30T16:00:00.000Z",
      });
      if (!result.ok) throw new Error(result.error);
    });
    const after = await readFromPostgres({ transactionLimit: null });
    const item = after.inventoryItems.find((entry) => entry.id === itemId);
    const cartonSum = (item?.cartons ?? []).reduce((sum, carton) => sum + carton.quantity, 0);
    expect(item?.quantity ?? 0).to.equal(0);
    expect(cartonSum).to.equal(0);
  });

  it("keeps a flagged invalid carton in the JSON export", async function () {
    if (!usesPostgres()) this.skip();
    const { exportPostgresToJson } = await import("@/backend/db/harness/export-json");
    const { readdir, readFile } = await import("node:fs/promises");
    const pool = createPool(unpooledDatabaseUrl()!);
    const outDir = await mkdtemp(path.join(os.tmpdir(), "saltbox-export-carton-"));
    let itemId = "";
    let original: unknown = null;
    try {
      await readFromPostgres({ transactionLimit: null });
      const row = await pool.query<{ id: string; cartons: unknown }>(
        "SELECT id, cartons FROM inventory_items WHERE cartons IS NOT NULL LIMIT 1",
      );
      if (!row.rows[0]) this.skip();
      itemId = row.rows[0].id;
      original = row.rows[0].cartons;
      await pool.query(
        "UPDATE inventory_items SET cartons = $2::jsonb WHERE id = $1",
        [itemId, JSON.stringify([{ licensePlateNumber: "12", quantity: 1 }])],
      );
      const exported = await exportPostgresToJson(outDir, { overwrite: true });
      expect(exported.ok).to.equal(true);
      const siteDir = path.join(outDir, "site-databases");
      const files = (await readdir(siteDir)).filter((name) => name.endsWith(".json") && name !== "manifest.json");
      let kept = false;
      for (const file of files) {
        const payload = JSON.parse(await readFile(path.join(siteDir, file), "utf8")) as {
          inventoryItems?: Array<{ id?: string; cartons?: Array<{ licensePlateNumber?: string }> }>;
        };
        const item = payload.inventoryItems?.find((entry) => entry.id === itemId);
        if (item?.cartons?.some((carton) => carton.licensePlateNumber === "12")) kept = true;
      }
      expect(kept).to.equal(true);
    } finally {
      if (itemId) {
        await pool.query("UPDATE inventory_items SET cartons = $2::jsonb WHERE id = $1", [
          itemId,
          JSON.stringify(original),
        ]);
      }
      await pool.end();
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
