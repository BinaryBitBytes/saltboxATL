import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "mocha";
import { expect } from "chai";
import { persistToJson, readJsonFile } from "@/backend/server/json-store";
import {
  iso,
  mapCustomerOrder,
  mapReceivingOrder,
  parseStoredPallets,
} from "@/backend/server/pg-mapper";
import { parseWithSchema } from "@/backend/server/safeParsing";
import { createSeedSystem } from "@/backend/server/seed";
import {
  readSiteDatabaseFile,
  writeSiteDatabaseFile,
} from "@/backend/server/site-files";
import {
  isCanonicalSecondIso,
  isMinutePrecisionIsoDateTime,
  normalizeIsoDateTime,
} from "@/lib/datetime";
import {
  BuyerPoLineSchema,
  CreateReceivingOrderInputSchema,
  CustomerOrderSchema,
  DateTimeSchema,
  InventorySystemSchema,
  ReceivingOrderSchema,
  SaveBuyerPurchaseOrderInputSchema,
  UpdateInboundPurchaseOrderInputSchema,
} from "@/lib/inventory-schema";
import { parseInventorySpreadsheet, planInventoryImport } from "@/lib/inventory/spreadsheet";
import { parseSiteDatabase, partitionSiteDatabases } from "@/lib/sites/database";
import {
  DescriptionSchema,
  OptionalNotesSchema,
  ReasonSchema,
} from "@/lib/validation/fields";
import { LIMITS } from "@/lib/validation/limits";
import { makeLocation } from "../helpers";

const MINUTE_ONLY = "2026-01-02T03:04Z";
const CANONICAL = "2026-01-02T03:04:00Z";
const WITH_SECONDS = "2026-01-02T03:04:05.000Z";
const EMOJI = "😀";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const LOCATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ITEM_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TXN_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SITE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ORDER_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const PALLET_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const CASE_ID = "12121212-1212-4212-8212-121212121212";
const LINE_ID = "13131313-1313-4313-8313-131313131313";
const PRINT_ID = "14141414-1414-4414-8414-141414141414";
const PICK_ID = "15151515-1515-4515-8515-151515151515";
const PO_ID = "16161616-1616-4616-8616-161616161616";

function receivingInput(overrides: Record<string, unknown> = {}) {
  return {
    poNumber: "PO-100",
    vendor: "Corning",
    orderNumber: "SO-100",
    carrierInbound: "UPS",
    receiverName: "Avery Manager",
    loadPalletCount: 1,
    ...overrides,
  };
}

function buyerInput(overrides: Record<string, unknown> = {}) {
  return {
    purchaseOrderNumber: "PO-200",
    vendor: "Corning",
    carrier: "Estes",
    expectedArrivalAt: WITH_SECONDS,
    lines: [{ sku: "FBR-LC-12-100", quantity: 1 }],
    ...overrides,
  };
}

async function withIsolatedJsonStore<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-compat-"));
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

describe("timestamp compatibility and UTF-16 length bounds", () => {
  it("normalizes minute-only ISO datetimes to canonical seconds", () => {
    expect(normalizeIsoDateTime(MINUTE_ONLY)).to.equal(CANONICAL);
    expect(DateTimeSchema.parse(MINUTE_ONLY)).to.equal(CANONICAL);
    expect(DateTimeSchema.parse(WITH_SECONDS)).to.equal(WITH_SECONDS);
    expect(DateTimeSchema.parse("2026-01-02T03:04:00Z")).to.equal("2026-01-02T03:04:00Z");
    expect(iso(MINUTE_ONLY)).to.equal(CANONICAL);
    expect(isMinutePrecisionIsoDateTime(MINUTE_ONLY)).to.equal(true);
    expect(isMinutePrecisionIsoDateTime("2026-01-02T03:04+05:00")).to.equal(false);
    expect(normalizeIsoDateTime("2026-01-02T03:04+05:00")).to.equal("2026-01-02T03:04+05:00");
    expect(iso("2026-01-02T03:04+05:00")).to.equal("2026-01-02T03:04+05:00");
    expect(isCanonicalSecondIso(CANONICAL)).to.equal(true);
    expect(isCanonicalSecondIso(WITH_SECONDS)).to.equal(true);
    expect(isCanonicalSecondIso(MINUTE_ONLY)).to.equal(false);
  });

  it("rejects malformed timestamps with a validation error", () => {
    for (const value of [
      "2026-01-02",
      "2026-01-02T03:04",
      "2026-01-02 03:04:00Z",
      "2026-13-02T03:04Z",
      "2026-02-30T03:04Z",
      "not-a-date",
      "2026-01-02T03:04:00+05:00",
      "2026-01-02T03:04+05:00",
    ]) {
      const result = DateTimeSchema.safeParse(value);
      expect(result.success, value).to.equal(false);
    }
    const parsed = parseWithSchema(DateTimeSchema, "yesterday");
    expect(parsed.success).to.equal(false);
    if (!parsed.success) {
      expect(parsed.error.length).to.be.greaterThan(0);
    }
  });

  it("normalizes the four receiving and purchase-order API datetime inputs", () => {
    const receiving = CreateReceivingOrderInputSchema.parse(
      receivingInput({ receivedAt: MINUTE_ONLY, poGeneratedAt: MINUTE_ONLY }),
    );
    expect(receiving.receivedAt).to.equal(CANONICAL);
    expect(receiving.poGeneratedAt).to.equal(CANONICAL);

    const buyer = SaveBuyerPurchaseOrderInputSchema.parse(
      buyerInput({ expectedArrivalAt: MINUTE_ONLY }),
    );
    expect(buyer.expectedArrivalAt).to.equal(CANONICAL);

    const inbound = UpdateInboundPurchaseOrderInputSchema.parse(
      buyerInput({ id: PO_ID, expectedArrivalAt: MINUTE_ONLY }),
    );
    expect(inbound.expectedArrivalAt).to.equal(CANONICAL);

    expect(
      CreateReceivingOrderInputSchema.safeParse(receivingInput({ receivedAt: "nope" })).success,
    ).to.equal(false);
    expect(
      SaveBuyerPurchaseOrderInputSchema.safeParse(buyerInput({ expectedArrivalAt: "2026-01-02" }))
        .success,
    ).to.equal(false);
  });

  it("reads a legacy JSON inventory file with a minute-only timestamp and rewrites seconds on persist", async () => {
    await withIsolatedJsonStore(async (directory) => {
      const seed = createSeedSystem();
      const location = seed.locations[0];
      const item = seed.inventoryItems[0];
      expect(location && item).to.not.equal(undefined);
      const legacy = {
        ...seed,
        receivingOrders: [
          {
            id: ORDER_ID,
            poNumber: "PO-LEGACY",
            receivedAt: MINUTE_ONLY,
            vendor: "Corning",
            orderNumber: "SO-LEGACY",
            carrierInbound: "UPS",
            receiverName: "Avery Manager",
            loadPalletCount: 1,
            status: "in-progress",
            pallets: [],
          },
        ],
        inventoryItems: seed.inventoryItems.map((entry, index) =>
          index === 0 ? { ...entry, lastMovedAt: MINUTE_ONLY, updatedAt: MINUTE_ONLY } : entry,
        ),
      };
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(legacy, null, 2)}\n`,
        "utf8",
      );

      const loaded = await readJsonFile();
      expect(loaded).to.not.equal(null);
      expect(loaded?.receivingOrders[0]?.receivedAt).to.equal(CANONICAL);
      expect(loaded?.inventoryItems[0]?.lastMovedAt).to.equal(CANONICAL);

      await persistToJson(loaded!);
      const rewritten = JSON.parse(await readFile(path.join(directory, "inventory.json"), "utf8")) as {
        receivingOrders: Array<{ receivedAt: string }>;
        inventoryItems: Array<{ lastMovedAt?: string }>;
      };
      expect(rewritten.receivingOrders[0]?.receivedAt).to.equal(CANONICAL);
      expect(rewritten.inventoryItems[0]?.lastMovedAt).to.equal(CANONICAL);

      const again = await readJsonFile();
      expect(again?.receivingOrders[0]?.receivedAt).to.equal(CANONICAL);
    });
  });

  it("parses site database JSONB payloads that store minute-only item and transaction timestamps", async () => {
    await withIsolatedJsonStore(async () => {
      const seed = createSeedSystem();
      const document = partitionSiteDatabases(seed).find(
        (entry) => entry.inventoryItems.length > 0 && entry.transactions.length >= 0,
      );
      expect(document).to.not.equal(undefined);
      const payload = {
        ...document!,
        inventoryItems: document!.inventoryItems.map((item, index) =>
          index === 0 ? { ...item, lastMovedAt: MINUTE_ONLY, updatedAt: MINUTE_ONLY } : item,
        ),
        transactions: [
          {
            id: TXN_ID,
            type: "adjustment",
            occurredAt: MINUTE_ONLY,
            sku: document!.inventoryItems[0]?.sku ?? "FBR-LC-12-100",
            quantityDelta: 1,
          },
          ...document!.transactions,
        ],
      };

      const parsed = parseSiteDatabase(payload);
      expect(parsed.inventoryItems[0]?.lastMovedAt).to.equal(CANONICAL);
      expect(parsed.inventoryItems[0]?.updatedAt).to.equal(CANONICAL);
      expect(parsed.transactions[0]?.occurredAt).to.equal(CANONICAL);

      await writeSiteDatabaseFile(parsed);
      const loaded = await readSiteDatabaseFile(parsed.databaseName);
      expect(loaded?.inventoryItems[0]?.lastMovedAt).to.equal(CANONICAL);
      expect(loaded?.transactions[0]?.occurredAt).to.equal(CANONICAL);
    });
  });

  it("parses customer-order and receiving JSONB timestamps stored without seconds", () => {
    const order = CustomerOrderSchema.parse({
      id: ORDER_ID,
      orderNumber: "ORD-1",
      customer: "North site",
      placedBy: "Casey User",
      status: "picking",
      submittedAt: MINUTE_ONLY,
      lines: [
        {
          id: LINE_ID,
          inventoryItemId: ITEM_ID,
          sku: "FBR-LC-12-100",
          upc: "010000000001",
          description: "Fiber",
          locationId: LOCATION_ID,
          quantity: 1,
        },
      ],
      printBatch: {
        id: PRINT_ID,
        printerName: "Warehouse",
        status: "printed",
        dispatchedAt: MINUTE_ONLY,
        printedAt: MINUTE_ONLY,
        documents: [
          { kind: "item-label", copies: 1, itemId: ITEM_ID, sku: "FBR-LC-12-100" },
          { kind: "pack-slip", copies: 1 },
          { kind: "loading-sheet", copies: 1 },
        ],
        itemLabelCount: 1,
        includesPackSlip: true,
        includesLoadingSheet: true,
      },
      pickRequest: {
        id: PICK_ID,
        requestNumber: "PK-1",
        status: "completed",
        triggeredByPrintBatchId: PRINT_ID,
        printerName: "Warehouse",
        requestedAt: MINUTE_ONLY,
        completedAt: MINUTE_ONLY,
      },
    });
    expect(order.submittedAt).to.equal(CANONICAL);
    expect(order.printBatch.dispatchedAt).to.equal(CANONICAL);
    expect(order.printBatch.printedAt).to.equal(CANONICAL);
    expect(order.pickRequest.requestedAt).to.equal(CANONICAL);
    expect(order.pickRequest.completedAt).to.equal(CANONICAL);

    const mapped = mapCustomerOrder({
      id: ORDER_ID,
      order_number: "ORD-1",
      customer: "North site",
      placed_by: "Casey User",
      notes: null,
      status: "picking",
      submitted_at: WITH_SECONDS,
      lines: order.lines,
      print_batch: {
        ...order.printBatch,
        dispatchedAt: MINUTE_ONLY,
        printedAt: MINUTE_ONLY,
      },
      pick_request: {
        ...order.pickRequest,
        requestedAt: MINUTE_ONLY,
        completedAt: MINUTE_ONLY,
      },
      created_at: MINUTE_ONLY,
      updated_at: MINUTE_ONLY,
      created_by: "Casey User",
    });
    expect(mapped.printBatch.dispatchedAt).to.equal(CANONICAL);
    expect(mapped.pickRequest.completedAt).to.equal(CANONICAL);
    expect(mapped.createdAt).to.equal(CANONICAL);

    const receiving = ReceivingOrderSchema.parse({
      id: ORDER_ID,
      poNumber: "PO-1",
      receivedAt: MINUTE_ONLY,
      vendor: "Corning",
      orderNumber: "SO-1",
      carrierInbound: "UPS",
      receiverName: "Avery Manager",
      loadPalletCount: 1,
      pallets: [
        {
          id: PALLET_ID,
          palletNumber: "P1",
          cases: [
            {
              id: CASE_ID,
              upc: "010000000001",
              sku: "FBR-LC-12-100",
              quantityInCase: 1,
              description: "Fiber",
              putawayPostedAt: MINUTE_ONLY,
            },
          ],
        },
      ],
    });
    expect(receiving.receivedAt).to.equal(CANONICAL);
    expect(receiving.pallets[0]?.cases[0]?.putawayPostedAt).to.equal(CANONICAL);

    const stored = parseStoredPallets(receiving.pallets.map((pallet) => ({
      ...pallet,
      cases: pallet.cases.map((item) => ({ ...item, putawayPostedAt: MINUTE_ONLY })),
    })));
    expect(stored[0]?.cases[0]?.putawayPostedAt).to.equal(CANONICAL);

    const mappedReceiving = mapReceivingOrder({
      id: ORDER_ID,
      po_number: "PO-1",
      received_at: MINUTE_ONLY,
      vendor: "Corning",
      order_number: "SO-1",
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
      pallets: [
        {
          id: PALLET_ID,
          palletNumber: "P1",
          cases: [
            {
              id: CASE_ID,
              upc: "010000000001",
              sku: "FBR-LC-12-100",
              quantityInCase: 1,
              description: "Fiber",
              putawayPostedAt: MINUTE_ONLY,
            },
          ],
        },
      ],
      notes: null,
      created_at: MINUTE_ONLY,
      updated_at: MINUTE_ONLY,
      created_by: "Avery Manager",
    });
    expect(mappedReceiving.receivedAt).to.equal(CANONICAL);
    expect(mappedReceiving.partialedAt).to.equal(CANONICAL);
    expect(mappedReceiving.pallets[0]?.cases[0]?.putawayPostedAt).to.equal(CANONICAL);
  });

  it("keeps InventorySystemSchema readable when stored timestamps omit seconds", () => {
    const parsed = InventorySystemSchema.parse({
      rooms: [{ id: ROOM_ID, name: "Fiber Room" }],
      locations: [
        {
          id: LOCATION_ID,
          code: "A-01-01",
          roomId: ROOM_ID,
        },
      ],
      inventoryItems: [
        {
          id: ITEM_ID,
          sku: "FBR-LC-12-100",
          upc: "010000000001",
          locationId: LOCATION_ID,
          quantity: 1,
          lastMovedAt: MINUTE_ONLY,
          updatedAt: MINUTE_ONLY,
        },
      ],
      sites: [
        {
          id: SITE_ID,
          codename: "ALPHA",
          state: "GA",
          city: "Atlanta",
          name: "Alpha",
        },
      ],
    });
    expect(parsed.inventoryItems[0]?.lastMovedAt).to.equal(CANONICAL);
    expect(parsed.inventoryItems[0]?.updatedAt).to.equal(CANONICAL);
  });

  it("enforces UTF-16 length on description, notes, reason, buyer lines, and spreadsheet import", () => {
    expect(DescriptionSchema.safeParse(EMOJI.repeat(120)).success).to.equal(true);
    expect(DescriptionSchema.parse(EMOJI.repeat(120)).length).to.equal(240);
    expect(DescriptionSchema.safeParse("a".repeat(240)).success).to.equal(true);
    expect(DescriptionSchema.safeParse(EMOJI.repeat(121)).success).to.equal(false);
    expect(DescriptionSchema.safeParse(`${"a".repeat(239)}${EMOJI}`).success).to.equal(false);

    expect(OptionalNotesSchema.safeParse(EMOJI.repeat(1000)).success).to.equal(true);
    expect(OptionalNotesSchema.parse(EMOJI.repeat(1000))?.length).to.equal(2000);
    expect(OptionalNotesSchema.safeParse(EMOJI.repeat(1001)).success).to.equal(false);

    expect(ReasonSchema.safeParse(EMOJI.repeat(120)).success).to.equal(true);
    expect(ReasonSchema.safeParse(EMOJI.repeat(121)).success).to.equal(false);

    expect(
      BuyerPoLineSchema.safeParse({
        id: LINE_ID,
        sku: "FBR-LC-12-100",
        description: EMOJI.repeat(120),
        quantity: 1,
      }).success,
    ).to.equal(true);
    expect(
      BuyerPoLineSchema.safeParse({
        id: LINE_ID,
        sku: "FBR-LC-12-100",
        description: EMOJI.repeat(121),
        quantity: 1,
      }).success,
    ).to.equal(false);
    expect(
      BuyerPoLineSchema.safeParse({
        id: LINE_ID,
        sku: "FBR-LC-12-100",
        description: `${"a".repeat(239)}${EMOJI}`,
        quantity: 1,
      }).success,
    ).to.equal(false);

    const location = makeLocation({
      id: LOCATION_ID,
      code: "A-01-01",
      roomId: ROOM_ID,
    });
    const tooLong = planInventoryImport({
      rows: parseInventorySpreadsheet(
        `SKU,Qty,Location,Description\nEMOJI-1,1,A-01-01,${EMOJI.repeat(121)}\nEMOJI-2,1,A-01-01,${"a".repeat(239)}${EMOJI}\n`,
      ),
      items: [],
      locations: [location],
      rooms: [{ id: ROOM_ID, name: "Fiber Room" }],
      products: [],
      mode: "set",
    });
    expect(tooLong.created).to.equal(0);
    expect(tooLong.errors.map((error) => error.message).join(" ")).to.match(/too long|invalid/i);

    const accepted = planInventoryImport({
      rows: parseInventorySpreadsheet(
        `SKU,Qty,Location,Description\nEMOJI-3,1,A-01-01,${EMOJI.repeat(120)}\nASCII-1,1,A-01-01,${"a".repeat(LIMITS.description)}\n`,
      ),
      items: [],
      locations: [location],
      rooms: [{ id: ROOM_ID, name: "Fiber Room" }],
      products: [],
      mode: "set",
    });
    expect(accepted.errors).to.deep.equal([]);
    expect(accepted.created).to.equal(2);
  });
});
