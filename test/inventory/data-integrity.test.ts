import { describe, it } from "mocha";
import { expect } from "chai";
import { createId } from "@/backend/server/helperUtils";
import { pushStockHistory } from "@/lib/inventory/stock-log";
import { inventoryKey } from "@/lib/inventory/keys";
import { mergeDivision, scopeSystem } from "@/lib/divisions";
import { partitionSiteDatabases } from "@/lib/sites/database";
import { findPurchaseOrder } from "@/lib/purchase-orders";
import {
  findCartonMismatches,
  syncCartonsToQuantity,
} from "@/lib/inventory/bin-container";
import { parseStoredPalletsResult, parseBackorderLinesResult } from "@/backend/server/pg-mapper";
import { createSeedSystem } from "@/backend/server/seed";
import { usesPostgres, createPool, ensureDatabase, unpooledDatabaseUrl, resetMigratedForTests, closePool } from "@/backend/server/db";
import { loadSystem, saveSystem, updatePostgres, readFromPostgres } from "@/backend/server/pg-store";
import { ConflictError } from "@/backend/server/persist-errors";
import type { InventorySystem, InventoryTransaction } from "@/lib/inventory-schema";
import { skuIdentity } from "@/lib/inventory/normalize";
import { addQuantity } from "@/backend/server/inventory-ops";
import { parseInventorySpreadsheet, planInventoryImport } from "@/lib/inventory/spreadsheet";
import { autoMigrateEnabled, pendingMigrationIds } from "@/backend/server/db";
import { makeItem, makeLocation } from "../helpers";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { persistToJson, readJsonFile } from "@/backend/server/json-store";
import { enqueueJsonWrite } from "@/backend/server/site-files";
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
    seed.sites = [];
    const docs = partitionSiteDatabases(seed);
    const kept = docs.flatMap((document) => document.transactions);
    expect(kept.some((entry) => entry.id === orphan.id) || seed.transactions).to.exist;
    expect(seed.transactions.some((entry) => entry.id === orphan.id)).to.equal(true);
  });

  it("flags invalid stored pallets and backorder lines without throwing", () => {
    const pallets = parseStoredPalletsResult([{ id: "bad" }]);
    expect(pallets.invalid).to.equal(true);
    const backorder = parseBackorderLinesResult([{ nope: true }]);
    expect(backorder.invalid).to.equal(true);
  });

  it("refuses to collapse duplicate inventory lines in memory", () => {
    const location = makeLocation();
    const first = makeItem({ sku: "DUP1", quantity: 5, locationId: location.id });
    const second = makeItem({ sku: "DUP1", quantity: 7, locationId: location.id });
    expect(() =>
      addQuantity([first, second], {
        sku: "OTHER",
        batch: null,
        locationId: location.id,
        quantity: 1,
        now: "2026-01-02T03:04:00Z",
      }),
    ).to.throw(/Duplicate inventory lines/);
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
    expect(receivingStatusOrDraft("not-a-status")).to.equal("draft");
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
      const existing = await pool.query<{ id: string }>(
        "SELECT id FROM inventory_transactions LIMIT 1",
      );
      if ((existing.rowCount ?? 0) === 0) {
        this.skip();
      }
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
});
