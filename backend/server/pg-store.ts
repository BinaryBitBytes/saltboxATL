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
import { saveSystemDiff } from "@/backend/server/pg-save";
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

export type StockLogScope = {
  division?: string;
  siteId?: string | null;
  includeUnscoped?: boolean;
};

export async function loadSystem(
  client: PoolClient,
  options: {
    overlaySiteDatabases?: boolean;
    transactionLimit?: number | null;
    logScope?: StockLogScope;
  } = {},
): Promise<InventorySystem> {
  const rooms = await client.query("SELECT * FROM rooms ORDER BY name");
  const locations = await client.query("SELECT * FROM locations ORDER BY code");
  const users = await client.query("SELECT * FROM users ORDER BY email");
  const items = await client.query("SELECT * FROM inventory_items ORDER BY sku, batch, id");
  const transactionLimit = options.transactionLimit;
  const transactions = await loadStockLog(client, transactionLimit, options.logScope);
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

  // Reads stay read-only. Mappers recover invalid nested JSON in memory.
  // The next save quarantines the original payload.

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
  // Normalized tables are the source of truth. Site payloads are a projection
  // rebuilt on save, so a stale payload cannot hide a direct table update.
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
    const system = await loadSeededSystem(client, { transactionLimit: null });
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
  options: {
    transactionLimit?: number | null;
    logScope?: StockLogScope;
    readOnly?: boolean;
  } = {},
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
  const defaultsChanged = ensureSystemDefaults(system, {
    reconcileAllocations: options.readOnly !== true,
  });
  // Demo accounts are seeded only into an empty store. A later read must not
  // recreate a deleted demo user or rewrite stock in a store that already has data.
  const seededUsers = empty ? await ensureDemoUsers(system) : false;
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
  const versions = await client.query<{ id: string; version: number }>(
    "SELECT id, version FROM inventory_items",
  );
  const versionById = new Map(versions.rows.map((row) => [row.id, Number(row.version) || 1]));
  for (const item of system.inventoryItems) {
    item.version = versionById.get(item.id) ?? item.version ?? 1;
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

export async function readFromPostgres(
  scope: StockLogScope & { transactionLimit?: number | null } = {},
): Promise<InventorySystem> {
  const transactionLimit =
    scope.transactionLimit === undefined ? STOCK_LOG_READ_LIMIT : scope.transactionLimit;
  return withInventoryLock((client) =>
    loadSeededSystem(client, {
      transactionLimit,
      readOnly: true,
      logScope: {
        division: scope.division,
        siteId: scope.siteId,
        includeUnscoped: scope.includeUnscoped,
      },
    }),
  );
}

async function loadStockLog(
  client: PoolClient,
  transactionLimit: number | null | undefined,
  scope: StockLogScope | undefined,
) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (scope?.division) {
    params.push(scope.division);
    clauses.push(`division = $${params.length}`);
  }
  if (scope?.siteId) {
    params.push(scope.siteId);
    clauses.push(
      scope.includeUnscoped
        ? `(COALESCE(site_id, site_id_corrected) = $${params.length} OR COALESCE(site_id, site_id_corrected) IS NULL)`
        : `COALESCE(site_id, site_id_corrected) = $${params.length}`,
    );
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  if (transactionLimit && transactionLimit > 0) {
    params.push(transactionLimit);
    return client.query(
      `SELECT * FROM inventory_transactions
       ${where}
       ORDER BY occurred_at DESC, id DESC
       LIMIT $${params.length}`,
      params,
    );
  }
  return client.query(
    `SELECT * FROM inventory_transactions ${where} ORDER BY occurred_at, id`,
    params,
  );
}

export async function adjustmentExists(
  ownerId: string,
  scope: { division: string; siteId?: string | null; includeUnscoped?: boolean },
): Promise<boolean> {
  const { getPool } = await import("@/backend/server/db");
  const params: unknown[] = [ownerId, scope.division];
  let siteClause = "";
  if (scope.siteId) {
    params.push(scope.siteId);
    siteClause = scope.includeUnscoped
      ? `AND (COALESCE(site_id, site_id_corrected) = $3 OR COALESCE(site_id, site_id_corrected) IS NULL)`
      : `AND COALESCE(site_id, site_id_corrected) = $3`;
  }
  const result = await getPool().query(
    `SELECT 1
     FROM inventory_transactions
     WHERE reference_type = 'adjustment'
       AND reference_id = $1
       AND division = $2
       ${siteClause}
     LIMIT 1`,
    params,
  );
  return result.rows.length > 0;
}

export async function countDockFreightDeletes(day: string, division: string): Promise<number> {
  const { getPool } = await import("@/backend/server/db");
  const result = await getPool().query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM inventory_transactions
     WHERE reference_type = 'dock-freight-delete'
       AND division = $2
       AND (occurred_at AT TIME ZONE 'UTC')::date = $1::date`,
    [day, division],
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function loadMergedItemKeepers(): Promise<Map<string, string>> {
  const { getPool } = await import("@/backend/server/db");
  const result = await getPool().query<{ merged_id: string; keeper_id: string }>(
    `SELECT merged_id::text, keeper_id::text
     FROM inventory_duplicate_merge_log
     WHERE merged_id <> keeper_id`,
  );
  return new Map(result.rows.map((row) => [row.merged_id, row.keeper_id]));
}

export async function loadDockPutawayRows(
  orderIds: readonly string[],
): Promise<InventorySystem["transactions"]> {
  if (orderIds.length === 0) return [];
  const { getPool } = await import("@/backend/server/db");
  const result = await getPool().query(
    `SELECT * FROM inventory_transactions
     WHERE reference_type = 'receiving-order'
       AND type = 'putaway'
       AND quantity_delta > 0
       AND reference_id = ANY($1::uuid[])`,
    [orderIds],
  );
  return result.rows.map((row) => mapTransaction(row));
}
