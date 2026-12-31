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
    const before = await readFromPostgres({ transactionLimit: null });
    const logCount = before.transactions.length;
    const receiving = before.receivingOrders[0];
    const purchase = before.purchaseOrders[0];
    const transfer = before.siteTransfers?.[0];
    if (!receiving && !purchase && !transfer) this.skip();
    await updatePostgres((system) => {
      if (receiving) {
        system.receivingOrders = system.receivingOrders.filter((row) => row.id !== receiving.id);
      }
      if (purchase) {
        system.purchaseOrders = system.purchaseOrders.filter((row) => row.id !== purchase.id);
      }
      if (transfer) {
        system.siteTransfers = (system.siteTransfers ?? []).filter((row) => row.id !== transfer.id);
      }
    });
    const after = await readFromPostgres({ transactionLimit: null });
    if (receiving) expect(after.receivingOrders.some((row) => row.id === receiving.id)).to.equal(false);
    if (purchase) expect(after.purchaseOrders.some((row) => row.id === purchase.id)).to.equal(false);
    if (transfer) expect((after.siteTransfers ?? []).some((row) => row.id === transfer.id)).to.equal(false);
    expect(after.transactions.length).to.equal(logCount);
    await updatePostgres((system) => {
      if (receiving && !system.receivingOrders.some((row) => row.id === receiving.id)) {
        system.receivingOrders.push(receiving);
      }
      if (purchase && !system.purchaseOrders.some((row) => row.id === purchase.id)) {
        system.purchaseOrders.push(purchase);
      }
      if (transfer && !(system.siteTransfers ?? []).some((row) => row.id === transfer.id)) {
        system.siteTransfers = [...(system.siteTransfers ?? []), transfer];
      }
    });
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
});
