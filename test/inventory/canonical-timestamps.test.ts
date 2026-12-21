import { readdir, readFile } from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "mocha";
import { expect } from "chai";
import { applyAdjustment, setOnHandQuantity } from "@/backend/server/inventory-ops";
import { nowIso } from "@/backend/server/helperUtils";
import {
  assembleSystem,
  iso,
  mapItem,
  mapReceivingOrder,
  mapTransaction,
} from "@/backend/server/pg-mapper";
import { persistToJson, readJsonFile } from "@/backend/server/json-store";
import { createSeedSystem } from "@/backend/server/seed";
import {
  readAssembledSystem,
  writePartition,
} from "@/backend/server/site-files";
import { planPickAllocation } from "@/lib/allocation/workflow";
import {
  CANONICAL_SECOND_ISO,
  isCanonicalSecondIso,
} from "@/lib/datetime";
import { updateInboundEntry } from "@/lib/inbound/entry";
import { applyInventoryMove } from "@/lib/inventory/move";
import {
  inventoryRowsToSpreadsheet,
  parseInventorySpreadsheet,
  planInventoryImport,
} from "@/lib/inventory/spreadsheet";
import {
  CreateReceivingOrderInputSchema,
  DateTimeSchema,
  InventorySystemSchema,
  SaveBuyerPurchaseOrderInputSchema,
  UpdateInboundPurchaseOrderInputSchema,
  type InventorySystem,
} from "@/lib/inventory-schema";
import { placeRemoteOrder } from "@/lib/orders/release";
import { saveBuyerPurchaseOrder } from "@/lib/purchase-orders";
import { parseSiteDatabase, partitionSiteDatabases } from "@/lib/sites/database";
import { orderSiteTransfer } from "@/lib/sites/transfer";
import { loadFacilityTransfer } from "@/lib/transfers/facility";
import { DEFAULT_WAREHOUSE_LABEL_PRINTER } from "@/lib/orders/documents";

const MINUTE_ONLY = "2026-01-02T03:04Z";
const CANONICAL = "2026-01-02T03:04:00Z";
const ISO_LIKE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?/g;

function expectCanonical(value: string | undefined, label: string) {
  expect(value, label).to.be.a("string");
  expect(isCanonicalSecondIso(value!), `${label}: ${value}`).to.equal(true);
  expect(value, label).to.match(CANONICAL_SECOND_ISO);
}

function collectTimestamps(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") {
    const matches = value.match(ISO_LIKE);
    if (matches) found.push(...matches);
    return found;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectTimestamps(entry, found);
    return found;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectTimestamps(entry, found);
  }
  return found;
}

function expectCanonicalTree(value: unknown, label: string) {
  const stamps = collectTimestamps(value);
  expect(stamps.length, `${label} should contain timestamps`).to.be.greaterThan(0);
  for (const stamp of stamps) {
    expect(isCanonicalSecondIso(stamp), `${label}: ${stamp}`).to.equal(true);
  }
}

async function withIsolatedJsonStore<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-canonical-"));
  const previousJson = process.env.SALTBOX_JSON_DATA_DIR;
  const previousSites = process.env.SALTBOX_SITE_DATABASE_DIR;
  process.env.SALTBOX_JSON_DATA_DIR = directory;
  process.env.SALTBOX_SITE_DATABASE_DIR = path.join(directory, "site-databases");
  try {
    return await run(directory);
  } finally {
    if (previousJson === undefined) delete process.env.SALTBOX_JSON_DATA_DIR;
    else process.env.SALTBOX_JSON_DATA_DIR = previousJson;
    if (previousSites === undefined) delete process.env.SALTBOX_SITE_DATABASE_DIR;
    else process.env.SALTBOX_SITE_DATABASE_DIR = previousSites;
    await rm(directory, { recursive: true, force: true });
  }
}

async function walkTestFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const next = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkTestFiles(next)));
    else if (entry.name.endsWith(".ts")) files.push(next);
  }
  return files;
}

describe("canonical second-precision UTC timestamps", () => {
  it("keeps generated and fixture timestamps on the canonical UTC form", async () => {
    expectCanonical(nowIso(), "nowIso");
    expectCanonical(new Date().toISOString(), "toISOString");
    expectCanonical(DateTimeSchema.parse(MINUTE_ONLY), "normalized minute-only");

    const allowedLegacy = new Set([
      MINUTE_ONLY,
      "2026-01-02T03:04",
      "2026-01-02 03:04:00Z",
      "2026-13-02T03:04Z",
      "2026-02-30T03:04Z",
      "2026-01-02T03:04:00+05:00",
      "2026-01-02T03:04+05:00",
      "2026-01-02T04:05Z",
    ]);
    const files = await walkTestFiles(path.join(process.cwd(), "test"));
    for (const file of files) {
      const text = await readFile(file, "utf8");
      const stamps = text.match(ISO_LIKE) ?? [];
      for (const stamp of stamps) {
        if (allowedLegacy.has(stamp)) continue;
        expect(isCanonicalSecondIso(stamp), `${path.relative(process.cwd(), file)}: ${stamp}`).to.equal(
          true,
        );
      }
    }
  });

  it("persists canonical timestamps when receiving and purchase orders accept minute-only input", async () => {
    await withIsolatedJsonStore(async (directory) => {
      const system = createSeedSystem();
      const receiving = CreateReceivingOrderInputSchema.parse({
        poNumber: "PO-CANON-1",
        poGeneratedAt: MINUTE_ONLY,
        receivedAt: MINUTE_ONLY,
        vendor: "Corning",
        orderNumber: "SO-CANON-1",
        carrierInbound: "UPS",
        receiverName: "Avery Manager",
        loadPalletCount: 1,
      });
      expectCanonical(receiving.receivedAt, "receivedAt");
      expectCanonical(receiving.poGeneratedAt, "poGeneratedAt");
      expect(receiving.receivedAt).to.equal(CANONICAL);

      const now = nowIso();
      system.purchaseOrders.unshift({
        id: "17171717-1717-4717-8717-171717171717",
        purchaseOrderNumber: receiving.poNumber,
        generatedAt: receiving.poGeneratedAt ?? now,
        createdAt: now,
        jobIdNumber: receiving.jobIdNumber,
      });
      system.receivingOrders.unshift({
        id: "18181818-1818-4818-8818-181818181818",
        poNumber: receiving.poNumber,
        receivedAt: receiving.receivedAt ?? now,
        vendor: receiving.vendor,
        orderNumber: receiving.orderNumber,
        carrierInbound: receiving.carrierInbound,
        receiverName: receiving.receiverName,
        loadPalletCount: receiving.loadPalletCount,
        status: "in-progress",
        backorderLines: [],
        isPartialed: false,
        workingPalletId: null,
        pallets: [],
        createdAt: now,
        updatedAt: now,
      });

      const buyer = SaveBuyerPurchaseOrderInputSchema.parse({
        purchaseOrderNumber: "PO-CANON-2",
        vendor: "Corning",
        carrier: "Estes",
        expectedArrivalAt: MINUTE_ONLY,
        lines: [{ sku: "FBR-LC-12-100", quantity: 2 }],
      });
      expectCanonical(buyer.expectedArrivalAt, "buyer expectedArrivalAt");
      const saved = saveBuyerPurchaseOrder(system.purchaseOrders, {
        id: "19191919-1919-4919-8919-191919191919",
        purchaseOrderNumber: buyer.purchaseOrderNumber,
        generatedAt: buyer.expectedArrivalAt,
        createdAt: now,
        projectId: buyer.projectId,
        vendor: buyer.vendor,
        carrier: buyer.carrier,
        expectedArrivalAt: buyer.expectedArrivalAt,
        expectationStatus: buyer.expectationStatus,
        expectedPalletCount: buyer.expectedPalletCount,
        lines: buyer.lines.map((line, index) => ({
          id: `20202020-2020-4020-8020-${String(index + 1).padStart(12, "0")}`,
          sku: line.sku,
          upc: line.upc,
          description: line.description,
          quantity: line.quantity,
        })),
      });
      expectCanonical(saved.generatedAt, "buyer generatedAt");
      expectCanonical(saved.expectedArrivalAt ?? undefined, "buyer stored expectedArrivalAt");

      const inbound = UpdateInboundPurchaseOrderInputSchema.parse({
        id: saved.id,
        purchaseOrderNumber: buyer.purchaseOrderNumber,
        vendor: "Corning",
        carrier: "Estes",
        expectedArrivalAt: "2026-01-02T04:05Z",
        lines: [{ sku: "FBR-LC-12-100", quantity: 3 }],
      });
      expect(inbound.expectedArrivalAt).to.equal("2026-01-02T04:05:00Z");
      const updated = updateInboundEntry(system, {
        id: inbound.id,
        purchaseOrderNumber: inbound.purchaseOrderNumber,
        projectId: inbound.projectId,
        jobIdNumber: inbound.jobIdNumber,
        vendor: inbound.vendor,
        carrier: inbound.carrier,
        expectedArrivalAt: inbound.expectedArrivalAt,
        expectationStatus: inbound.expectationStatus,
        expectedPalletCount: inbound.expectedPalletCount,
        lines: inbound.lines.map((line, index) => ({
          id: `21212121-2121-4121-8121-${String(index + 1).padStart(12, "0")}`,
          sku: line.sku,
          upc: line.upc,
          description: line.description,
          quantity: line.quantity,
        })),
        now,
        nextId: () => "22222222-2222-4222-8222-222222222222",
      });
      expect(updated.ok).to.equal(true);
      if (updated.ok) {
        expect(updated.purchaseOrder.expectedArrivalAt).to.equal("2026-01-02T04:05:00Z");
        expectCanonical(updated.purchaseOrder.generatedAt, "updated generatedAt");
      }

      const parsed = InventorySystemSchema.parse(system);
      await persistToJson(parsed);
      const stored = JSON.parse(await readFile(path.join(directory, "inventory.json"), "utf8"));
      expectCanonicalTree(stored, "receiving and PO JSON write");
      const reloaded = await readJsonFile();
      expect(
        reloaded?.receivingOrders.find((order) => order.poNumber === "PO-CANON-1")?.receivedAt,
      ).to.equal(CANONICAL);
      expect(reloaded?.purchaseOrders.find((order) => order.purchaseOrderNumber === "PO-CANON-2")?.expectedArrivalAt).to.equal(
        "2026-01-02T04:05:00Z",
      );
    });
  });

  it("writes canonical timestamps for adjustments, moves, orders, allocations, and transfers", () => {
    const system = createSeedSystem();
    const location = system.locations.find((entry) => entry.code === "A-01-01");
    const destination = system.locations.find((entry) => entry.code === "A-01-02");
    const item = system.inventoryItems.find(
      (entry) => entry.sku === "CAT6-BLU-1000" && entry.locationId === location?.id,
    );
    expect(location && destination && item).to.not.equal(undefined);

    const adjusted = applyAdjustment({
      items: system.inventoryItems,
      target: item!,
      type: "overage",
      quantity: 1,
      now: DateTimeSchema.parse(MINUTE_ONLY),
    });
    const adjustedItem = adjusted.items.find((entry) => entry.id === item!.id);
    expectCanonical(adjustedItem?.lastMovedAt, "adjustment lastMovedAt");
    expectCanonical(adjustedItem?.updatedAt, "adjustment updatedAt");
    system.inventoryItems = adjusted.items;
    system.transactions.unshift({
      id: "23232323-2323-4323-8323-232323232323",
      type: "overage",
      occurredAt: DateTimeSchema.parse(MINUTE_ONLY),
      sku: item!.sku,
      batch: item!.batch,
      quantityDelta: 1,
      inventoryItemId: item!.id,
      locationId: item!.locationId,
      destinationLocationId: null,
    });

    const moved = applyInventoryMove(
      system,
      {
        inventoryItemId: item!.id,
        destinationLocationId: destination!.id,
        quantity: 1,
        confirmLargeInput: false,
      },
      nowIso(),
    );
    system.inventoryItems = moved.items;
    for (const row of moved.items.filter((entry) => entry.sku === item!.sku)) {
      if (row.lastMovedAt) expectCanonical(row.lastMovedAt, "move lastMovedAt");
      if (row.updatedAt) expectCanonical(row.updatedAt, "move updatedAt");
    }

    const orderItem = system.inventoryItems.find((entry) => entry.quantity > 0 && entry.sku === "CAT6-BLU-1000")
      ?? system.inventoryItems.find((entry) => entry.quantity > 1)!;
    const order = placeRemoteOrder({
      customer: "North site",
      placedBy: "Casey User",
      now: DateTimeSchema.parse(MINUTE_ONLY),
      printerName: DEFAULT_WAREHOUSE_LABEL_PRINTER,
      existingOrders: system.customerOrders,
      inventory: system.inventoryItems,
      locations: system.locations,
      lines: [{ inventoryItemId: orderItem.id, quantity: 1 }],
    });
    expectCanonical(order.submittedAt, "customer order submittedAt");
    expectCanonical(order.printBatch.dispatchedAt, "print batch dispatchedAt");
    expectCanonical(order.pickRequest.requestedAt, "pick request requestedAt");
    system.customerOrders.unshift(order);

    const allocation = planPickAllocation({
      item: orderItem,
      orders: system.customerOrders,
      allocations: system.allocations ?? [],
      quantity: 1,
      now: nowIso(),
      id: "24242424-2424-4424-8424-242424242424",
    });
    expect(allocation.ok).to.equal(true);
    if (allocation.ok) {
      expectCanonical(allocation.allocation.createdAt, "allocation createdAt");
      system.allocations = [allocation.allocation, ...(system.allocations ?? [])];
    }

    const sourceLocation = system.locations.find((entry) => entry.code === "A-01-01");
    const betaLocation = system.locations.find((entry) => entry.code === "BETA-001-B01-01-A01");
    const transferItem = system.inventoryItems.find(
      (entry) => entry.sku === "CAT6-BLU-1000" && entry.locationId === sourceLocation?.id,
    );
    expect(sourceLocation && betaLocation && transferItem).to.not.equal(undefined);
    const transfer = orderSiteTransfer(system, {
      inventoryItemId: transferItem!.id,
      destinationLocationId: betaLocation!.id,
      quantity: 1,
      orderedBy: "Avery Product",
      now: DateTimeSchema.parse(MINUTE_ONLY),
    });
    expectCanonical(transfer.orderedAt, "site transfer orderedAt");

    const alpha = system.sites.find((site) => site.codename === "ALPHA" && site.division !== "security");
    const beta = system.sites.find((site) => site.codename === "BETA" && site.division !== "security");
    const fiber = system.inventoryItems.find((entry) => entry.sku === "FBR-LC-12-100" && entry.quantity > 0);
    expect(alpha && beta && fiber).to.not.equal(undefined);
    const loaded = loadFacilityTransfer(system, {
      actingSiteId: alpha!.id,
      inventoryItemId: fiber!.id,
      destinationSiteId: beta!.id,
      trailerCode: "TN000142",
      quantity: 1,
      loadedBy: "Riley Associate",
      now: nowIso(),
    });
    expectCanonical(loaded.loadedAt, "facility transfer loadedAt");

    const parsed = InventorySystemSchema.parse(system);
    expectCanonicalTree(parsed, "workflow system");
    for (const txn of parsed.transactions) {
      expectCanonical(txn.occurredAt, `transaction ${txn.type}`);
    }
  });

  it("upgrades legacy stored timestamps on JSON, site database, spreadsheet, and mapper reads", async () => {
    await withIsolatedJsonStore(async (directory) => {
      const seed = createSeedSystem();
      const legacy: InventorySystem = {
        ...seed,
        inventoryItems: seed.inventoryItems.map((item, index) =>
          index === 0 ? { ...item, lastMovedAt: MINUTE_ONLY, updatedAt: MINUTE_ONLY } : item,
        ),
        transactions: [
          {
            id: "25252525-2525-4525-8525-252525252525",
            type: "import",
            occurredAt: MINUTE_ONLY,
            sku: seed.inventoryItems[0]?.sku ?? "FBR-LC-12-100",
            batch: null,
            inventoryItemId: seed.inventoryItems[0]?.id ?? null,
            locationId: seed.inventoryItems[0]?.locationId ?? null,
            destinationLocationId: null,
            quantityDelta: 1,
          },
          ...seed.transactions,
        ],
      };
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(legacy, null, 2)}\n`,
        "utf8",
      );

      const loaded = await readJsonFile();
      expect(loaded?.inventoryItems[0]?.lastMovedAt).to.equal(CANONICAL);
      expect(loaded?.transactions[0]?.occurredAt).to.equal(CANONICAL);

      const importedAt = nowIso();
      const imported = setOnHandQuantity(loaded!.inventoryItems, {
        sku: loaded!.inventoryItems[0]!.sku,
        upc: loaded!.inventoryItems[0]!.upc,
        batch: loaded!.inventoryItems[0]!.batch,
        locationId: loaded!.inventoryItems[0]!.locationId,
        quantity: loaded!.inventoryItems[0]!.quantity,
        description: loaded!.inventoryItems[0]!.description,
        now: importedAt,
      });
      loaded!.inventoryItems = imported.items;
      await writePartition(loaded!);
      const assembled = await readAssembledSystem();
      expectCanonical(assembled.inventoryItems[0]?.lastMovedAt, "assembled lastMovedAt");
      expectCanonicalTree(
        partitionSiteDatabases(assembled),
        "site database documents",
      );

      const location = assembled.locations.find(
        (entry) => entry.id === assembled.inventoryItems[0]?.locationId,
      );
      const room = assembled.rooms.find((entry) => entry.id === location?.roomId);
      const csv = inventoryRowsToSpreadsheet([
        {
          ...assembled.inventoryItems[0]!,
          locationCode: location?.code ?? "A-01-01",
          roomName: room?.name ?? "Room",
        },
      ]);
      expect(csv).to.include(assembled.inventoryItems[0]!.lastMovedAt);
      const parsedRows = parseInventorySpreadsheet(csv);
      const plan = planInventoryImport({
        rows: parsedRows,
        items: assembled.inventoryItems,
        locations: assembled.locations,
        rooms: assembled.rooms,
        products: [],
        mode: "set",
      });
      expect(plan.errors).to.deep.equal([]);

      const siteDoc = partitionSiteDatabases({
        ...assembled,
        inventoryItems: assembled.inventoryItems.map((item, index) =>
          index === 0 ? { ...item, lastMovedAt: MINUTE_ONLY, updatedAt: MINUTE_ONLY } : item,
        ),
      })[0];
      const parsedSite = parseSiteDatabase({
        ...siteDoc,
        inventoryItems: siteDoc!.inventoryItems.map((item, index) =>
          index === 0 ? { ...item, lastMovedAt: MINUTE_ONLY, updatedAt: MINUTE_ONLY } : item,
        ),
      });
      if (parsedSite.inventoryItems[0]?.lastMovedAt) {
        expect(parsedSite.inventoryItems[0].lastMovedAt).to.equal(CANONICAL);
      }

      const mappedItem = mapItem({
        id: assembled.inventoryItems[0]!.id,
        sku: assembled.inventoryItems[0]!.sku,
        upc: assembled.inventoryItems[0]!.upc ?? null,
        batch: assembled.inventoryItems[0]!.batch,
        location_id: assembled.inventoryItems[0]!.locationId,
        quantity: assembled.inventoryItems[0]!.quantity,
        description: assembled.inventoryItems[0]!.description ?? null,
        last_moved_at: MINUTE_ONLY,
        updated_at: MINUTE_ONLY,
      });
      expect(iso(MINUTE_ONLY)).to.equal(CANONICAL);
      expect(mappedItem.lastMovedAt).to.equal(CANONICAL);
      expect(mappedItem.updatedAt).to.equal(CANONICAL);

      const mappedTxn = mapTransaction({
        id: "26262626-2626-4626-8626-262626262626",
        type: "import",
        occurred_at: MINUTE_ONLY,
        sku: "FBR-LC-12-100",
        upc: "010000000001",
        batch: null,
        inventory_item_id: null,
        location_id: null,
        destination_location_id: null,
        quantity_delta: 1,
        quantity_before: 0,
        quantity_after: 1,
        reason: "Spreadsheet import",
        reference_type: "spreadsheet-import",
        reference_id: "27272727-2727-4727-8727-272727272727",
        scanned_code: null,
        created_by: "Avery Manager",
        notes: null,
      });
      expect(mappedTxn.occurredAt).to.equal(CANONICAL);

      const mappedReceiving = mapReceivingOrder({
        id: "28282828-2828-4828-8828-282828282828",
        po_number: "PO-MAP",
        received_at: MINUTE_ONLY,
        vendor: "Corning",
        order_number: "SO-MAP",
        carrier_inbound: "UPS",
        receiver_name: "Avery Manager",
        load_pallet_count: 1,
        status: "in-progress",
        is_partialed: false,
        partialed_at: MINUTE_ONLY,
        partialed_by: null,
        reopened_at: null,
        reopened_by: null,
        working_pallet_id: null,
        pallets: [],
        notes: null,
        created_at: MINUTE_ONLY,
        updated_at: MINUTE_ONLY,
        created_by: "Avery Manager",
      });
      expect(mappedReceiving.receivedAt).to.equal(CANONICAL);
      expect(mappedReceiving.partialedAt).to.equal(CANONICAL);

      const assembledMapped = InventorySystemSchema.parse(
        assembleSystem({
          rooms: assembled.rooms,
          locations: assembled.locations,
          users: [],
          inventoryItems: [mappedItem],
          transactions: [mappedTxn],
          photos: [],
          purchaseOrders: [],
          receivingOrders: [mappedReceiving],
          shippingOrders: [],
        }),
      );
      expectCanonicalTree(assembledMapped, "pg-mapper assemble");
    });
  });
});