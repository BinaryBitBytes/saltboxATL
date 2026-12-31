import type { PoolClient } from "pg";
import { InventorySystemSchema, type InventorySystem } from "@/lib/inventory-schema";
import { ensureDemoUsers, ensureSystemDefaults } from "@/backend/server/seed";
import { withInventoryLock } from "@/backend/server/db";
import { readAssembledSystem } from "@/backend/server/site-files";
import {
  ALLOCATION_SQL_COLUMNS,
  FACILITY_TRANSFER_SQL_COLUMNS,
  SITE_TRANSFER_SQL_COLUMNS,
} from "@/lib/db/persisted-columns";
import {
  applySiteDocuments,
  parseSiteDatabase,
} from "@/lib/sites/database";
import { saveSystemDiff } from "@/backend/server/pg-save";
import {
  parseStoredPalletsResult,
  parseBackorderLinesResult,
  storedCartonsResult,
  parseBuyerLinesResult,
  parseDeliveryResult,
  parseDocumentLinesResult,
} from "@/backend/server/pg-mapper";
import { STOCK_LOG_READ_LIMIT } from "@/lib/inventory/stock-log";
import {
  assembleSystem,
  mapAisle,
  mapBay,
  mapBuilding,
  mapContainer,
  mapItem,
  mapItemCube,
  mapLicensePlate,
  mapLicensePlateLedger,
  mapLocation,
  mapPhoto,
  mapPurchaseDocument,
  mapPurchaseOrder,
  mapReceivingOrder,
  mapRoom,
  mapCustomerOrder,
  mapShippingOrder,
  mapFacilityTransfer,
  mapInventoryAllocation,
  mapSite,
  mapSiteTransfer,
  mapTrailer,
  mapTransaction,
  mapUser,
  mapZone,
} from "@/backend/server/pg-mapper";

async function flagInvalidJson(
  client: PoolClient,
  ownerTable: string,
  ownerId: string,
  fieldName: string,
  payload: unknown,
  error: string,
): Promise<void> {
  await client.query(
    `INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (owner_table, owner_id, field_name) DO UPDATE SET
       payload = EXCLUDED.payload,
       error = EXCLUDED.error,
       flagged_at = now()`,
    [ownerTable, ownerId, fieldName, JSON.stringify(payload ?? null), error],
  );
}

export async function loadSystem(
  client: PoolClient,
  options: { overlaySiteDatabases?: boolean; transactionLimit?: number | null } = {},
): Promise<InventorySystem> {
  const rooms = await client.query("SELECT * FROM rooms ORDER BY name");
  const locations = await client.query("SELECT * FROM locations ORDER BY code");
  const users = await client.query("SELECT * FROM users ORDER BY email");
  const items = await client.query("SELECT * FROM inventory_items ORDER BY sku, batch, id");
  const transactionLimit = options.transactionLimit;
  const transactions =
    transactionLimit && transactionLimit > 0
      ? await client.query(
          `SELECT * FROM inventory_transactions
           ORDER BY occurred_at DESC, id DESC
           LIMIT $1`,
          [transactionLimit],
        )
      : await client.query(
          "SELECT * FROM inventory_transactions ORDER BY occurred_at, id",
        );
  const photos = await client.query("SELECT * FROM photos ORDER BY created_at, id");
  const purchaseOrders = await client.query(
    "SELECT * FROM purchase_orders ORDER BY generated_at, id",
  );
  const purchaseDocuments = await client.query(
    "SELECT * FROM purchase_documents ORDER BY created_at, id",
  );
  const receivingOrders = await client.query(
    "SELECT * FROM receiving_orders ORDER BY received_at, id",
  );
  const shippingOrders = await client.query(
    "SELECT * FROM shipping_orders ORDER BY shipped_at, id",
  );
  const customerOrders = await client.query(
    "SELECT * FROM customer_orders ORDER BY submitted_at, id",
  );
  const itemCubes = await client.query("SELECT * FROM item_cubes ORDER BY sku");
  const sites = await client.query("SELECT * FROM sites ORDER BY codename");
  const buildings = await client.query("SELECT * FROM buildings ORDER BY number");
  const zones = await client.query("SELECT * FROM zones ORDER BY letter");
  const aisles = await client.query("SELECT * FROM aisles ORDER BY number");
  const bays = await client.query("SELECT * FROM bays ORDER BY number");
  const trailers = await client.query("SELECT * FROM trailers ORDER BY code");
  const licensePlates = await client.query("SELECT * FROM license_plates ORDER BY code");
  const containers = await client.query("SELECT * FROM containers ORDER BY code");
  const ledger = await client.query(
    "SELECT next_ordinal, active_users, reservations FROM license_plate_ledger WHERE id = 1",
  );

  for (const row of receivingOrders.rows) {
    if (!["draft", "in-progress", "received", "completed", "cancelled"].includes(row.status)) {
      await flagInvalidJson(
        client,
        "receiving_orders",
        row.id,
        "status",
        row.status,
        "Invalid receiving status",
      );
    }
    const pallets = parseStoredPalletsResult(row.pallets);
    if (pallets.invalid) {
      await flagInvalidJson(
        client,
        "receiving_orders",
        row.id,
        "pallets",
        row.pallets,
        pallets.error ?? "Invalid pallets",
      );
    }
    const backorder = parseBackorderLinesResult(row.backorder_lines);
    if (backorder.invalid) {
      await flagInvalidJson(
        client,
        "receiving_orders",
        row.id,
        "backorder_lines",
        row.backorder_lines,
        backorder.error ?? "Invalid backorder lines",
      );
    }
  }
  for (const row of items.rows) {
    const cartons = storedCartonsResult(row.cartons);
    if (cartons.invalid) {
      await flagInvalidJson(
        client,
        "inventory_items",
        row.id,
        "cartons",
        row.cartons,
        cartons.error ?? "Invalid cartons",
      );
    }
  }
  for (const row of purchaseOrders.rows) {
    const lines = parseBuyerLinesResult(row.lines);
    if (lines.invalid) {
      await flagInvalidJson(
        client,
        "purchase_orders",
        row.id,
        "lines",
        row.lines,
        lines.error ?? "Invalid purchase-order lines",
      );
    }
  }
  for (const row of purchaseDocuments.rows) {
    const lines = parseDocumentLinesResult(row.lines);
    if (lines.invalid) {
      await flagInvalidJson(
        client,
        "purchase_documents",
        row.id,
        "lines",
        row.lines,
        lines.error ?? "Invalid purchase-document lines",
      );
    }
  }
  for (const row of shippingOrders.rows) {
    if (!["draft", "picking", "packed", "shipped", "cancelled"].includes(row.status)) {
      await flagInvalidJson(
        client,
        "shipping_orders",
        row.id,
        "status",
        row.status,
        "Invalid shipping status",
      );
    }
    const delivery = parseDeliveryResult(row.delivery);
    if (delivery.invalid) {
      await flagInvalidJson(
        client,
        "shipping_orders",
        row.id,
        "delivery",
        row.delivery,
        delivery.error ?? "Invalid delivery",
      );
    }
    const pallets = parseStoredPalletsResult(row.pallets);
    if (pallets.invalid) {
      await flagInvalidJson(
        client,
        "shipping_orders",
        row.id,
        "pallets",
        row.pallets,
        pallets.error ?? "Invalid pallets",
      );
    }
  }

  const system = InventorySystemSchema.parse(
    assembleSystem({
      rooms: rooms.rows.map(mapRoom),
      locations: locations.rows.map(mapLocation),
      users: users.rows.map(mapUser),
      inventoryItems: items.rows.map(mapItem),
      transactions: transactions.rows.map(mapTransaction),
      photos: photos.rows.map(mapPhoto),
      purchaseOrders: purchaseOrders.rows.map(mapPurchaseOrder),
      purchaseDocuments: purchaseDocuments.rows.map(mapPurchaseDocument),
      receivingOrders: receivingOrders.rows.map(mapReceivingOrder),
      shippingOrders: shippingOrders.rows.map(mapShippingOrder),
      customerOrders: customerOrders.rows.map(mapCustomerOrder),
      itemCubes: itemCubes.rows.map(mapItemCube),
      sites: sites.rows.map(mapSite),
      buildings: buildings.rows.map(mapBuilding),
      zones: zones.rows.map(mapZone),
      aisles: aisles.rows.map(mapAisle),
      bays: bays.rows.map(mapBay),
      trailers: trailers.rows.map(mapTrailer),
      licensePlates: licensePlates.rows.map(mapLicensePlate),
      licensePlateLedger: mapLicensePlateLedger(ledger.rows[0]),
      containers: containers.rows.map(mapContainer),
    }),
  );
  const transfers = await client.query(
    `SELECT ${SITE_TRANSFER_SQL_COLUMNS.join(", ")} FROM site_transfers ORDER BY ordered_at, id`,
  );
  system.siteTransfers = transfers.rows.map(mapSiteTransfer);
  const facilityTransfers = await client.query(
    `SELECT ${FACILITY_TRANSFER_SQL_COLUMNS.join(", ")} FROM facility_transfers ORDER BY loaded_at, id`,
  );
  system.facilityTransfers = facilityTransfers.rows.map(mapFacilityTransfer);
  const allocations = await client.query(
    `SELECT ${ALLOCATION_SQL_COLUMNS.join(", ")} FROM inventory_allocations ORDER BY created_at, id`,
  );
  system.allocations = allocations.rows.map(mapInventoryAllocation);
  if (options.overlaySiteDatabases === false) {
    return system;
  }
  const payloads = await client.query("SELECT payload FROM site_databases");
  if ((payloads.rowCount ?? 0) > 0) {
    const documents = payloads.rows.map((row) => parseSiteDatabase(row.payload));
    const overlaid = applySiteDocuments(system, documents);
    overlaid.siteTransfers = system.siteTransfers;
    overlaid.facilityTransfers = system.facilityTransfers;
    overlaid.allocations = system.allocations;
    if (transactionLimit && transactionLimit > 0) {
      overlaid.transactions = [...overlaid.transactions]
        .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
        .slice(0, transactionLimit);
    }
    return overlaid;
  }
  return system;
}

export async function loadNormalizedSystem(client: PoolClient): Promise<InventorySystem> {
  return loadSystem(client, { overlaySiteDatabases: false });
}

export async function saveSystem(
  client: PoolClient,
  system: InventorySystem,
): Promise<void> {
  await saveSystemDiff(client, system);
}

export async function updatePostgres<T>(
  mutator: (system: InventorySystem) => T | Promise<T>,
): Promise<T> {
  return withInventoryLock(async (client) => {
    const system = await loadSeededSystem(client);
    const result = await mutator(system);
    await saveSystem(client, InventorySystemSchema.parse(system));
    return result;
  });
}

function autoImportDisabled(): boolean {
  return (
    process.env.SALTBOX_DISABLE_AUTO_IMPORT === "true" ||
    process.env.SALTBOX_REQUIRE_POSTGRES === "true"
  );
}

async function loadSeededSystem(
  client: PoolClient,
  options: { transactionLimit?: number | null } = {},
): Promise<InventorySystem> {
  let system = await loadSystem(client, options);
  const empty =
    system.rooms.length === 0 &&
    system.users.length === 0 &&
    system.inventoryItems.length === 0;
  if (empty && autoImportDisabled()) {
    return system;
  }
  if (empty) {
    system = await readAssembledSystem();
  }
  const defaultsChanged = ensureSystemDefaults(system);
  const seededUsers = await ensureDemoUsers(system);
  if (empty || seededUsers || defaultsChanged) {
    await client.query("SAVEPOINT seed_users");
    try {
      await saveSystem(client, InventorySystemSchema.parse(system));
      await client.query("RELEASE SAVEPOINT seed_users");
    } catch (error) {
      console.error("Could not persist seeded demo accounts.", error);
      await client.query("ROLLBACK TO SAVEPOINT seed_users");
    }
  }
  return system;
}

export const ACCOUNT_USER_QUERY = "SELECT * FROM users ORDER BY email";
export const ACCOUNT_SITE_QUERY = "SELECT * FROM sites ORDER BY codename";

/**
 * Account rows for sign-in and session restore.
 * Does not read inventory, site_transfers, or site_databases. A missing
 * transfer column or a bad site payload must not block the login page.
 * An empty user table still runs the full seed so the first boot creates
 * the demo accounts.
 */
export async function readAccountRecords(): Promise<InventorySystem> {
  return withInventoryLock(async (client) => {
    const users = await client.query(ACCOUNT_USER_QUERY);
    if ((users.rowCount ?? 0) === 0) {
      return loadSeededSystem(client);
    }
    const sites = await client.query(ACCOUNT_SITE_QUERY);
    return InventorySystemSchema.parse({
      users: users.rows.map(mapUser),
      sites: sites.rows.map(mapSite),
    });
  });
}

export async function readFromPostgres(): Promise<InventorySystem> {
  return withInventoryLock((client) =>
    loadSeededSystem(client, { transactionLimit: STOCK_LOG_READ_LIMIT }),
  );
}
