import type { PoolClient } from "pg";
import { InventorySystemSchema, type InventorySystem } from "@/lib/inventory-schema";
import { asDivision, divisionForRole } from "@/lib/divisions";
import { partitionSiteDatabases, siteDatabaseName } from "@/lib/sites/database";
import { licensePlateRegistryRows } from "@/lib/license-plate/query";
import { ConflictError } from "@/backend/server/persist-errors";
import { mapTransaction } from "@/backend/server/pg-mapper";
import { normalizeBatch, normalizeSku, normalizeUpc } from "@/lib/inventory/normalize";
import { actorUserId, currentActor } from "@/lib/inventory/actor";
import {
  parseBackorderLinesResult,
  parseBuyerLinesResult,
  parseDeliveryResult,
  parseDocumentLinesResult,
  parseStoredPalletsResult,
  storedCartonsResult,
  storedDivisionListResult,
} from "@/backend/server/pg-mapper";
import { parseSiteDatabase } from "@/lib/sites/database";
import { ordinalForPlateValue } from "@/lib/license-plate/sequence";

async function deleteMissing(
  client: PoolClient,
  table: string,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) {
    await client.query(`DELETE FROM ${table}`);
    return;
  }
  await client.query(`DELETE FROM ${table} WHERE NOT (id = ANY($1::uuid[]))`, [ids]);
}

async function quarantinedPayload(
  client: PoolClient,
  ownerTable: string,
  ownerId: string,
  fieldName: string,
): Promise<unknown | undefined> {
  const result = await client.query<{ payload: unknown }>(
    `SELECT payload FROM inventory_json_quarantine
     WHERE owner_table = $1 AND owner_id = $2 AND field_name = $3
       AND superseded_at IS NULL`,
    [ownerTable, ownerId, fieldName],
  );
  return result.rows[0]?.payload;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

const RECEIVING_STATUSES = new Set(["draft", "in-progress", "received", "completed", "cancelled"]);
const SHIPPING_STATUSES = new Set(["draft", "picking", "packed", "shipped", "cancelled"]);

/** Keep a legacy status and flag it. Saves must not rewrite the stored label to draft. */
async function statusForSave(
  client: PoolClient,
  ownerTable: string,
  ownerId: string,
  current: string,
  allowed: Set<string>,
): Promise<string> {
  const review = !allowed.has(current);
  if (review) {
    const existing = await client.query<{ status: string }>(
      `SELECT status FROM ${ownerTable} WHERE id = $1`,
      [ownerId],
    );
    if (!existing.rows[0]) {
      throw new Error(`New ${ownerTable} rows cannot use status ${current}.`);
    }
    const original = await quarantinedPayload(client, ownerTable, ownerId, "status");
    if (original === undefined) {
      await client.query(
        `INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
         VALUES ($1, $2, 'status', $3::jsonb, $4)
         ON CONFLICT (owner_table, owner_id, field_name) DO NOTHING`,
        [ownerTable, ownerId, JSON.stringify(current), "Invalid order status"],
      );
    }
  }
  return current;
}

const LIVE_JSON_COLUMNS: Record<string, string> = {
  "inventory_items.cartons": "cartons",
  "purchase_orders.lines": "lines",
  "receiving_orders.pallets": "pallets",
  "receiving_orders.backorder_lines": "backorder_lines",
  "purchase_documents.lines": "lines",
  "shipping_orders.pallets": "pallets",
  "shipping_orders.delivery": "delivery",
};

async function livePayload(
  client: PoolClient,
  ownerTable: string,
  ownerId: string,
  fieldName: string,
): Promise<unknown | undefined> {
  const column = LIVE_JSON_COLUMNS[`${ownerTable}.${fieldName}`];
  if (!column) return undefined;
  const result = await client.query<{ payload: unknown }>(
    `SELECT ${column} AS payload FROM ${ownerTable} WHERE id = $1`,
    [ownerId],
  );
  return result.rows[0]?.payload;
}

/** Keep an invalid stored payload until the saved value is a real repair. */
async function payloadForSave(
  client: PoolClient,
  ownerTable: string,
  ownerId: string,
  fieldName: string,
  current: unknown,
  recovered: (original: unknown) => unknown,
  invalid: (original: unknown) => boolean = (original) => !sameJson(recovered(original), original),
): Promise<unknown> {
  const live = await livePayload(client, ownerTable, ownerId, fieldName);
  const quarantined = await quarantinedPayload(client, ownerTable, ownerId, fieldName);
  const original = live !== undefined ? live : quarantined;
  if (original === undefined) return current;
  if (!invalid(original)) {
    await client.query(
      `UPDATE inventory_json_quarantine
       SET superseded_at = now()
       WHERE owner_table = $1 AND owner_id = $2 AND field_name = $3
         AND superseded_at IS NULL`,
      [ownerTable, ownerId, fieldName],
    );
    return current;
  }
  if (sameJson(current, recovered(original))) {
    await client.query(
      `INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (owner_table, owner_id, field_name) DO UPDATE SET
         payload = EXCLUDED.payload,
         flagged_at = now()
       WHERE inventory_json_quarantine.payload IS DISTINCT FROM EXCLUDED.payload`,
      [ownerTable, ownerId, fieldName, JSON.stringify(original ?? null), "Invalid stored JSON"],
    );
    return original;
  }
  await client.query(
    `UPDATE inventory_json_quarantine
     SET superseded_at = now()
     WHERE owner_table = $1 AND owner_id = $2 AND field_name = $3
       AND superseded_at IS NULL`,
    [ownerTable, ownerId, fieldName],
  );
  return current;
}

const LEDGER_OWNER_ID = "00000000-0000-4000-8000-000000000001";

async function quarantineOriginal(
  client: PoolClient,
  ownerTable: string,
  ownerId: string,
  fieldName: string,
  original: unknown,
  error: string,
): Promise<void> {
  await client.query(
    `INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (owner_table, owner_id, field_name) DO UPDATE SET
       payload = EXCLUDED.payload,
       flagged_at = now()
     WHERE inventory_json_quarantine.superseded_at IS NULL
       AND inventory_json_quarantine.payload IS DISTINCT FROM EXCLUDED.payload`,
    [ownerTable, ownerId, fieldName, JSON.stringify(original ?? null), error],
  );
}

async function allowedDivisionsForSave(
  client: PoolClient,
  userId: string,
  current: unknown,
): Promise<string | null> {
  const live = await client.query<{ allowed_divisions: unknown; role: string }>(
    "SELECT allowed_divisions, role FROM users WHERE id = $1",
    [userId],
  );
  const original = live.rows[0]?.allowed_divisions;
  const parsed = storedDivisionListResult(original);
  if (original !== undefined && parsed.invalid) {
    await quarantineOriginal(
      client,
      "users",
      userId,
      "allowed_divisions",
      original,
      "Invalid allowed_divisions",
    );
    const repaired = storedDivisionListResult(current);
    const home = live.rows[0]?.role?.startsWith("security") ? "security" : "hyperscale";
    const safeFallback = Array.isArray(current) && current.length === 1 && current[0] === home;
    if (repaired.invalid || current == null || safeFallback) return JSON.stringify(original);
    return JSON.stringify(current);
  }
  return current == null ? null : JSON.stringify(current);
}

function reservationsValid(value: unknown): boolean {
  return LicensePlateLedgerSchemaSafe(value);
}

function LicensePlateLedgerSchemaSafe(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof (entry as { userId?: unknown }).userId === "string" &&
      Array.isArray((entry as { plates?: unknown }).plates),
  );
}

async function reservationsForSave(
  client: PoolClient,
  live: unknown,
  current: unknown,
): Promise<unknown> {
  if (live !== undefined && !reservationsValid(live)) {
    await quarantineOriginal(
      client,
      "license_plate_ledger",
      LEDGER_OWNER_ID,
      "reservations",
      live,
      "Invalid license plate reservations",
    );
    if (!reservationsValid(current) || (Array.isArray(current) && current.length === 0)) {
      return live;
    }
  }
  return current;
}

function licensePlateFloor(system: InventorySystem): number {
  let highest = -1;
  const consider = (plate: string | null | undefined) => {
    if (!plate || !/^\d{8}$/.test(plate)) return;
    const ordinal = ordinalForPlateValue(Number(plate));
    if (ordinal > highest) highest = ordinal;
  };
  for (const item of system.inventoryItems) {
    consider(item.licensePlateNumber);
    for (const carton of item.cartons ?? []) consider(carton.licensePlateNumber);
  }
  for (const plate of system.licensePlates ?? []) consider(plate.code);
  return highest + 1;
}

function actorForInsert(txn: InventorySystem["transactions"][number]): {
  actorKind: "user" | "system";
  actorUserId: string | null;
} {
  const actor = currentActor();
  if (actor.kind === "user") {
    return { actorKind: "user", actorUserId: actorUserId(actor) };
  }
  if (txn.actorKind === "user" && txn.actorUserId) {
    return { actorKind: "user", actorUserId: txn.actorUserId };
  }
  return { actorKind: "system", actorUserId: null };
}

export async function saveSystemDiff(
  client: PoolClient,
  system: InventorySystem,
): Promise<void> {
  const parsed = InventorySystemSchema.parse(system);

  for (const room of parsed.rooms) {
    await client.query(
      `INSERT INTO rooms (id, name, description, division)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         division = EXCLUDED.division
       WHERE rooms.name IS DISTINCT FROM EXCLUDED.name OR rooms.description IS DISTINCT FROM EXCLUDED.description OR rooms.division IS DISTINCT FROM EXCLUDED.division`,
      [room.id, room.name, room.description ?? null, asDivision(room.division)],
    );
  }

  for (const site of parsed.sites) {
    await client.query(
      `INSERT INTO sites (id, division, codename, state, city, name, database_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division,
         codename = EXCLUDED.codename,
         state = EXCLUDED.state,
         city = EXCLUDED.city,
         name = EXCLUDED.name,
         database_name = EXCLUDED.database_name
       WHERE sites.division IS DISTINCT FROM EXCLUDED.division OR sites.codename IS DISTINCT FROM EXCLUDED.codename OR sites.state IS DISTINCT FROM EXCLUDED.state OR sites.city IS DISTINCT FROM EXCLUDED.city OR sites.name IS DISTINCT FROM EXCLUDED.name OR sites.database_name IS DISTINCT FROM EXCLUDED.database_name`,
      [
        site.id,
        asDivision(site.division),
        site.codename,
        site.state,
        site.city,
        site.name,
        site.databaseName ?? siteDatabaseName(site),
      ],
    );
  }

  for (const building of parsed.buildings) {
    await client.query(
      `INSERT INTO buildings (id, division, site_id, number, room_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division,
         site_id = EXCLUDED.site_id,
         number = EXCLUDED.number,
         room_id = EXCLUDED.room_id
       WHERE buildings.division IS DISTINCT FROM EXCLUDED.division OR buildings.site_id IS DISTINCT FROM EXCLUDED.site_id OR buildings.number IS DISTINCT FROM EXCLUDED.number OR buildings.room_id IS DISTINCT FROM EXCLUDED.room_id`,
      [building.id, asDivision(building.division), building.siteId, building.number, building.roomId],
    );
  }

  for (const zone of parsed.zones) {
    await client.query(
      `INSERT INTO zones (
         id, division, building_id, letter, item_type, cube_size, project_id, po_number,
         inbound_velocity, outbound_velocity
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division,
         building_id = EXCLUDED.building_id,
         letter = EXCLUDED.letter,
         item_type = EXCLUDED.item_type,
         cube_size = EXCLUDED.cube_size,
         project_id = EXCLUDED.project_id,
         po_number = EXCLUDED.po_number,
         inbound_velocity = EXCLUDED.inbound_velocity,
         outbound_velocity = EXCLUDED.outbound_velocity
       WHERE zones.division IS DISTINCT FROM EXCLUDED.division OR zones.building_id IS DISTINCT FROM EXCLUDED.building_id OR zones.letter IS DISTINCT FROM EXCLUDED.letter OR zones.item_type IS DISTINCT FROM EXCLUDED.item_type OR zones.cube_size IS DISTINCT FROM EXCLUDED.cube_size OR zones.project_id IS DISTINCT FROM EXCLUDED.project_id OR zones.po_number IS DISTINCT FROM EXCLUDED.po_number OR zones.inbound_velocity IS DISTINCT FROM EXCLUDED.inbound_velocity OR zones.outbound_velocity IS DISTINCT FROM EXCLUDED.outbound_velocity`,
      [
        zone.id,
        asDivision(zone.division),
        zone.buildingId,
        zone.letter,
        zone.itemType,
        zone.cubeSize,
        zone.projectId,
        zone.poNumber,
        zone.inboundVelocity,
        zone.outboundVelocity,
      ],
    );
  }

  for (const aisle of parsed.aisles) {
    await client.query(
      `INSERT INTO aisles (id, division, zone_id, number) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division, zone_id = EXCLUDED.zone_id, number = EXCLUDED.number
       WHERE aisles.division IS DISTINCT FROM EXCLUDED.division OR aisles.zone_id IS DISTINCT FROM EXCLUDED.zone_id OR aisles.number IS DISTINCT FROM EXCLUDED.number`,
      [aisle.id, asDivision(aisle.division), aisle.zoneId, aisle.number],
    );
  }

  for (const bay of parsed.bays) {
    await client.query(
      `INSERT INTO bays (id, division, aisle_id, number, cube_budget_cubic_inches)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division,
         aisle_id = EXCLUDED.aisle_id,
         number = EXCLUDED.number,
         cube_budget_cubic_inches = EXCLUDED.cube_budget_cubic_inches
       WHERE bays.division IS DISTINCT FROM EXCLUDED.division OR bays.aisle_id IS DISTINCT FROM EXCLUDED.aisle_id OR bays.number IS DISTINCT FROM EXCLUDED.number OR bays.cube_budget_cubic_inches IS DISTINCT FROM EXCLUDED.cube_budget_cubic_inches`,
      [bay.id, asDivision(bay.division), bay.aisleId, bay.number, bay.cubeBudgetCubicInches],
    );
  }

  for (const trailer of parsed.trailers) {
    await client.query(
      `INSERT INTO trailers (id, division, site_id, code, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division,
         site_id = EXCLUDED.site_id,
         code = EXCLUDED.code,
         status = EXCLUDED.status
       WHERE trailers.division IS DISTINCT FROM EXCLUDED.division OR trailers.site_id IS DISTINCT FROM EXCLUDED.site_id OR trailers.code IS DISTINCT FROM EXCLUDED.code OR trailers.status IS DISTINCT FROM EXCLUDED.status`,
      [trailer.id, asDivision(trailer.division), trailer.siteId, trailer.code, trailer.status],
    );
  }

  for (const location of parsed.locations) {
    await client.query(
      `INSERT INTO locations (
         id, code, room_id, description, is_active, storage_class, cube_capacity_cubic_inches,
         division, bay_id, slot_kind, height, position, side, site_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (id) DO UPDATE SET
         code = EXCLUDED.code,
         room_id = EXCLUDED.room_id,
         description = EXCLUDED.description,
         is_active = EXCLUDED.is_active,
         storage_class = EXCLUDED.storage_class,
         cube_capacity_cubic_inches = EXCLUDED.cube_capacity_cubic_inches,
         division = EXCLUDED.division,
         bay_id = EXCLUDED.bay_id,
         slot_kind = EXCLUDED.slot_kind,
         height = EXCLUDED.height,
         position = EXCLUDED.position,
         side = EXCLUDED.side,
         site_id = EXCLUDED.site_id
       WHERE locations.code IS DISTINCT FROM EXCLUDED.code OR locations.room_id IS DISTINCT FROM EXCLUDED.room_id OR locations.description IS DISTINCT FROM EXCLUDED.description OR locations.is_active IS DISTINCT FROM EXCLUDED.is_active OR locations.storage_class IS DISTINCT FROM EXCLUDED.storage_class OR locations.cube_capacity_cubic_inches IS DISTINCT FROM EXCLUDED.cube_capacity_cubic_inches OR locations.division IS DISTINCT FROM EXCLUDED.division OR locations.bay_id IS DISTINCT FROM EXCLUDED.bay_id OR locations.slot_kind IS DISTINCT FROM EXCLUDED.slot_kind OR locations.height IS DISTINCT FROM EXCLUDED.height OR locations.position IS DISTINCT FROM EXCLUDED.position OR locations.side IS DISTINCT FROM EXCLUDED.side OR locations.site_id IS DISTINCT FROM EXCLUDED.site_id`,
      [
        location.id,
        location.code,
        location.roomId,
        location.description ?? null,
        location.isActive,
        location.storageClass,
        location.cubeCapacityCubicInches,
        asDivision(location.division),
        location.bayId ?? null,
        location.slotKind ?? null,
        location.height ?? null,
        location.position ?? null,
        location.side ?? null,
        location.siteId ?? null,
      ],
    );
  }

  for (const plate of parsed.licensePlates) {
    await client.query(
      `INSERT INTO license_plates (id, division, code, location_id, trailer_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division,
         code = EXCLUDED.code,
         location_id = EXCLUDED.location_id,
         trailer_id = EXCLUDED.trailer_id
       WHERE license_plates.division IS DISTINCT FROM EXCLUDED.division OR license_plates.code IS DISTINCT FROM EXCLUDED.code OR license_plates.location_id IS DISTINCT FROM EXCLUDED.location_id OR license_plates.trailer_id IS DISTINCT FROM EXCLUDED.trailer_id`,
      [plate.id, asDivision(plate.division), plate.code, plate.locationId, plate.trailerId],
    );
  }

  for (const container of parsed.containers) {
    await client.query(
      `INSERT INTO containers (id, division, license_plate_id, code)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division,
         license_plate_id = EXCLUDED.license_plate_id,
         code = EXCLUDED.code
       WHERE containers.division IS DISTINCT FROM EXCLUDED.division OR containers.license_plate_id IS DISTINCT FROM EXCLUDED.license_plate_id OR containers.code IS DISTINCT FROM EXCLUDED.code`,
      [container.id, asDivision(container.division), container.licensePlateId, container.code],
    );
  }

  for (const user of parsed.users) {
    await client.query(
      `INSERT INTO users (
         id, name, username, email, password_hash, role, is_active,
         created_at, updated_at, created_by, division, site_id, allowed_site_ids,
         allowed_divisions
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         username = EXCLUDED.username,
         email = EXCLUDED.email,
         password_hash = EXCLUDED.password_hash,
         role = EXCLUDED.role,
         is_active = EXCLUDED.is_active,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         created_by = EXCLUDED.created_by,
         division = EXCLUDED.division,
         site_id = EXCLUDED.site_id,
         allowed_site_ids = EXCLUDED.allowed_site_ids,
         allowed_divisions = EXCLUDED.allowed_divisions
       WHERE users.name IS DISTINCT FROM EXCLUDED.name OR users.username IS DISTINCT FROM EXCLUDED.username OR users.email IS DISTINCT FROM EXCLUDED.email OR users.password_hash IS DISTINCT FROM EXCLUDED.password_hash OR users.role IS DISTINCT FROM EXCLUDED.role OR users.is_active IS DISTINCT FROM EXCLUDED.is_active OR users.created_at IS DISTINCT FROM EXCLUDED.created_at OR users.updated_at IS DISTINCT FROM EXCLUDED.updated_at OR users.created_by IS DISTINCT FROM EXCLUDED.created_by OR users.division IS DISTINCT FROM EXCLUDED.division OR users.site_id IS DISTINCT FROM EXCLUDED.site_id OR users.allowed_site_ids IS DISTINCT FROM EXCLUDED.allowed_site_ids OR users.allowed_divisions IS DISTINCT FROM EXCLUDED.allowed_divisions`,
      [
        user.id,
        user.name,
        user.username,
        user.email,
        user.passwordHash,
        user.role,
        user.isActive,
        user.createdAt ?? null,
        user.updatedAt ?? null,
        user.createdBy ?? null,
        user.division === "security" || user.division === "hyperscale"
          ? user.division
          : divisionForRole(user.role),
        user.siteId ?? null,
        user.allowedSiteIds == null ? null : JSON.stringify(user.allowedSiteIds),
        await allowedDivisionsForSave(client, user.id, user.allowedDivisions),
      ],
    );
  }

  const existingItems = await client.query<{ id: string; version: number }>(
    "SELECT id, version FROM inventory_items",
  );
  const versionById = new Map(existingItems.rows.map((row) => [row.id, Number(row.version) || 1]));

  for (const item of parsed.inventoryItems) {
    const sku = normalizeSku(item.sku);
    const batch = normalizeBatch(item.batch);
    const upc = normalizeUpc(item.upc) ?? null;
    const currentVersion = versionById.get(item.id);
    if (currentVersion == null) {
      await client.query(
        `INSERT INTO inventory_items (
           id, sku, upc, batch, location_id, quantity, description,
           manufacturer, color, is_fiber, connection_type, strand_count, length_meters,
           last_moved_at, updated_at, division, license_plate_id, container_id,
           license_plate_number, po_number, job_id_number, cartons, cube_forced, zone_id, version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, 1)`,
        [
          item.id, sku, upc, batch, item.locationId, item.quantity, item.description ?? null,
          item.manufacturer ?? "", item.color ?? null, item.fiber?.isFiber ?? false,
          item.fiber?.connectionType ?? null, item.fiber?.strandCount ?? null,
          item.fiber?.lengthMeters ?? null, item.lastMovedAt ?? null, item.updatedAt ?? null,
          asDivision(item.division), item.licensePlateId ?? null, item.containerId ?? null,
          item.licensePlateNumber ?? null, item.poNumber ?? null, item.jobIdNumber ?? null,
        JSON.stringify(
          (await payloadForSave(
            client,
            "inventory_items",
            item.id,
            "cartons",
            item.cartons ?? [],
            (original) => storedCartonsResult(original).value ?? [],
            (original) => storedCartonsResult(original).invalid,
          )) ?? [],
        ), item.cubeForced === true, item.zoneId ?? null,
      ],
    );
    continue;
  }
    const expected = item.version ?? currentVersion;
    if (expected == null) {
      throw new ConflictError();
    }
    const updated = await client.query(
      `UPDATE inventory_items SET
         sku = $2, upc = $3, batch = $4, location_id = $5, quantity = $6, description = $7,
         manufacturer = $8, color = $9, is_fiber = $10, connection_type = $11, strand_count = $12,
         length_meters = $13, last_moved_at = $14, updated_at = $15, division = $16,
         license_plate_id = $17, container_id = $18, license_plate_number = $19, po_number = $20,
         job_id_number = $21, cartons = $22::jsonb, cube_forced = $23, zone_id = $24,
         version = version + 1
       WHERE id = $1 AND version = $25
         AND (
           sku IS DISTINCT FROM $2 OR upc IS DISTINCT FROM $3 OR batch IS DISTINCT FROM $4
           OR location_id IS DISTINCT FROM $5 OR quantity IS DISTINCT FROM $6
           OR description IS DISTINCT FROM $7 OR manufacturer IS DISTINCT FROM $8
           OR color IS DISTINCT FROM $9 OR is_fiber IS DISTINCT FROM $10
           OR connection_type IS DISTINCT FROM $11 OR strand_count IS DISTINCT FROM $12
           OR length_meters IS DISTINCT FROM $13 OR last_moved_at IS DISTINCT FROM $14
           OR updated_at IS DISTINCT FROM $15 OR division IS DISTINCT FROM $16
           OR license_plate_id IS DISTINCT FROM $17 OR container_id IS DISTINCT FROM $18
           OR license_plate_number IS DISTINCT FROM $19 OR po_number IS DISTINCT FROM $20
           OR job_id_number IS DISTINCT FROM $21 OR cartons IS DISTINCT FROM $22::jsonb
           OR cube_forced IS DISTINCT FROM $23 OR zone_id IS DISTINCT FROM $24
         )`,
      [
        item.id, sku, upc, batch, item.locationId, item.quantity, item.description ?? null,
        item.manufacturer ?? "", item.color ?? null, item.fiber?.isFiber ?? false,
        item.fiber?.connectionType ?? null, item.fiber?.strandCount ?? null,
        item.fiber?.lengthMeters ?? null, item.lastMovedAt ?? null, item.updatedAt ?? null,
        asDivision(item.division), item.licensePlateId ?? null, item.containerId ?? null,
        item.licensePlateNumber ?? null, item.poNumber ?? null, item.jobIdNumber ?? null,
        JSON.stringify(
          (await payloadForSave(
            client,
            "inventory_items",
            item.id,
            "cartons",
            item.cartons ?? [],
            (original) => storedCartonsResult(original).value ?? [],
            (original) => storedCartonsResult(original).invalid,
          )) ?? [],
        ), item.cubeForced === true, item.zoneId ?? null,
        expected,
      ],
    );
    if ((updated.rowCount ?? 0) === 0) {
      const current = await client.query<{ version: number }>(
        "SELECT version FROM inventory_items WHERE id = $1",
        [item.id],
      );
      if (Number(current.rows[0]?.version) !== expected) {
        throw new ConflictError();
      }
    }
  }

  const knownSites = new Set(parsed.sites.map((site) => site.id));
  const existingLog = await client.query<{ id: string }>("SELECT id FROM inventory_transactions");
  const existingLogIds = new Set(existingLog.rows.map((row) => row.id));
  for (const txn of parsed.transactions) {
    if (existingLogIds.has(txn.id)) continue;
    const actor = actorForInsert(txn);
    const siteId = txn.siteId && knownSites.has(txn.siteId) ? txn.siteId : null;
    await client.query(
      `INSERT INTO inventory_transactions (
         id, type, occurred_at, sku, upc, batch, inventory_item_id, location_id,
         destination_location_id, quantity_delta, quantity_before, quantity_after,
         reason, reference_type, reference_id, scanned_code, created_by, notes, division,
         cube_forced, site_id, actor_user_id, actor_kind
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23
       )
       ON CONFLICT (id) DO NOTHING`,
      [
        txn.id, txn.type, txn.occurredAt, normalizeSku(txn.sku), txn.upc ?? null,
        normalizeBatch(txn.batch), txn.inventoryItemId, txn.locationId, txn.destinationLocationId,
        txn.quantityDelta, txn.quantityBefore ?? null, txn.quantityAfter ?? null, txn.reason ?? null,
        txn.referenceType ?? null, txn.referenceId ?? null, txn.scannedCode ?? null,
        txn.createdBy ?? null, txn.notes ?? null, asDivision(txn.division), txn.cubeForced === true,
        siteId,
        actor.actorUserId,
        actor.actorKind,
      ],
    );
  }

  for (const photo of parsed.photos) {
    await client.query(
      `INSERT INTO photos (
         id, owner_type, owner_id, document_kind, original_name, mime_type,
         size, caption, created_at, created_by, division
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         owner_type = EXCLUDED.owner_type, owner_id = EXCLUDED.owner_id,
         document_kind = EXCLUDED.document_kind, original_name = EXCLUDED.original_name,
         mime_type = EXCLUDED.mime_type, size = EXCLUDED.size, caption = EXCLUDED.caption,
         created_at = EXCLUDED.created_at, created_by = EXCLUDED.created_by,
         division = EXCLUDED.division
       WHERE photos.owner_type IS DISTINCT FROM EXCLUDED.owner_type OR photos.owner_id IS DISTINCT FROM EXCLUDED.owner_id OR photos.document_kind IS DISTINCT FROM EXCLUDED.document_kind OR photos.original_name IS DISTINCT FROM EXCLUDED.original_name OR photos.mime_type IS DISTINCT FROM EXCLUDED.mime_type OR photos.size IS DISTINCT FROM EXCLUDED.size OR photos.caption IS DISTINCT FROM EXCLUDED.caption OR photos.created_at IS DISTINCT FROM EXCLUDED.created_at OR photos.created_by IS DISTINCT FROM EXCLUDED.created_by OR photos.division IS DISTINCT FROM EXCLUDED.division`,
      [
        photo.id, photo.ownerType, photo.ownerId, photo.documentKind, photo.originalName,
        photo.mimeType, photo.size, photo.caption ?? null, photo.createdAt, photo.createdBy ?? null,
        asDivision(photo.division),
      ],
    );
  }

  for (const order of parsed.purchaseOrders) {
    await client.query(
      `INSERT INTO purchase_orders (
         id, purchase_order_number, generated_at, created_at, job_id_number,
         project_id, vendor, carrier, expected_arrival_at, buyer_name,
         expectation_notes, expectation_status, expected_pallet_count, lines,
         uploaded_by, source, division
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (id) DO UPDATE SET
         purchase_order_number = EXCLUDED.purchase_order_number,
         generated_at = EXCLUDED.generated_at, created_at = EXCLUDED.created_at,
         job_id_number = EXCLUDED.job_id_number, project_id = EXCLUDED.project_id,
         vendor = EXCLUDED.vendor, carrier = EXCLUDED.carrier,
         expected_arrival_at = EXCLUDED.expected_arrival_at, buyer_name = EXCLUDED.buyer_name,
         expectation_notes = EXCLUDED.expectation_notes,
         expectation_status = EXCLUDED.expectation_status,
         expected_pallet_count = EXCLUDED.expected_pallet_count, lines = EXCLUDED.lines,
         uploaded_by = EXCLUDED.uploaded_by, source = EXCLUDED.source, division = EXCLUDED.division
       WHERE purchase_orders.purchase_order_number IS DISTINCT FROM EXCLUDED.purchase_order_number OR purchase_orders.generated_at IS DISTINCT FROM EXCLUDED.generated_at OR purchase_orders.created_at IS DISTINCT FROM EXCLUDED.created_at OR purchase_orders.job_id_number IS DISTINCT FROM EXCLUDED.job_id_number OR purchase_orders.project_id IS DISTINCT FROM EXCLUDED.project_id OR purchase_orders.vendor IS DISTINCT FROM EXCLUDED.vendor OR purchase_orders.carrier IS DISTINCT FROM EXCLUDED.carrier OR purchase_orders.expected_arrival_at IS DISTINCT FROM EXCLUDED.expected_arrival_at OR purchase_orders.buyer_name IS DISTINCT FROM EXCLUDED.buyer_name OR purchase_orders.expectation_notes IS DISTINCT FROM EXCLUDED.expectation_notes OR purchase_orders.expectation_status IS DISTINCT FROM EXCLUDED.expectation_status OR purchase_orders.expected_pallet_count IS DISTINCT FROM EXCLUDED.expected_pallet_count OR purchase_orders.lines IS DISTINCT FROM EXCLUDED.lines OR purchase_orders.uploaded_by IS DISTINCT FROM EXCLUDED.uploaded_by OR purchase_orders.source IS DISTINCT FROM EXCLUDED.source OR purchase_orders.division IS DISTINCT FROM EXCLUDED.division`,
      [
        order.id, order.purchaseOrderNumber.trim(), order.generatedAt, order.createdAt ?? null,
        order.jobIdNumber ?? null, order.projectId ?? null, order.vendor ?? null, order.carrier ?? null,
        order.expectedArrivalAt ?? null, order.buyerName ?? null, order.expectationNotes ?? null,
        order.expectationStatus ?? null, order.expectedPalletCount ?? null,
        JSON.stringify(
          (await payloadForSave(
            client,
            "purchase_orders",
            order.id,
            "lines",
            order.lines ?? [],
            (original) => parseBuyerLinesResult(original).value ?? [],
            (original) => parseBuyerLinesResult(original).invalid,
          )) ?? [],
        ), order.uploadedBy ?? null, order.source ?? null,
        asDivision(order.division),
      ],
    );
  }

  for (const order of parsed.receivingOrders) {
    const pallets =
      (await payloadForSave(
        client,
        "receiving_orders",
        order.id,
        "pallets",
        order.pallets ?? [],
        (original) => parseStoredPalletsResult(original).value,
        (original) => parseStoredPalletsResult(original).invalid,
      ));
    const backorder =
      (await payloadForSave(
        client,
        "receiving_orders",
        order.id,
        "backorder_lines",
        order.backorderLines ?? [],
        (original) => parseBackorderLinesResult(original).value ?? [],
        (original) => parseBackorderLinesResult(original).invalid,
      ));
    await client.query(
      `INSERT INTO receiving_orders (
         id, po_number, received_at, vendor, order_number, carrier_inbound,
         receiver_name, load_pallet_count, status, is_partialed, partialed_at,
         partialed_by, reopened_at, reopened_by, working_pallet_id, pallets,
         notes, created_at, updated_at, created_by, division, intake, backorder_lines,
         status_needs_review
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
         $17, $18, $19, $20, $21, $22, $23, $24
       )
       ON CONFLICT (id) DO UPDATE SET
         po_number = EXCLUDED.po_number, received_at = EXCLUDED.received_at,
         vendor = EXCLUDED.vendor, order_number = EXCLUDED.order_number,
         carrier_inbound = EXCLUDED.carrier_inbound, receiver_name = EXCLUDED.receiver_name,
         load_pallet_count = EXCLUDED.load_pallet_count, status = EXCLUDED.status,
         is_partialed = EXCLUDED.is_partialed, partialed_at = EXCLUDED.partialed_at,
         partialed_by = EXCLUDED.partialed_by, reopened_at = EXCLUDED.reopened_at,
         reopened_by = EXCLUDED.reopened_by, working_pallet_id = EXCLUDED.working_pallet_id,
         pallets = EXCLUDED.pallets, notes = EXCLUDED.notes, created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at, created_by = EXCLUDED.created_by,
         division = EXCLUDED.division, intake = EXCLUDED.intake,
         backorder_lines = EXCLUDED.backorder_lines,
         status_needs_review = EXCLUDED.status_needs_review
       WHERE receiving_orders.po_number IS DISTINCT FROM EXCLUDED.po_number OR receiving_orders.received_at IS DISTINCT FROM EXCLUDED.received_at OR receiving_orders.vendor IS DISTINCT FROM EXCLUDED.vendor OR receiving_orders.order_number IS DISTINCT FROM EXCLUDED.order_number OR receiving_orders.carrier_inbound IS DISTINCT FROM EXCLUDED.carrier_inbound OR receiving_orders.receiver_name IS DISTINCT FROM EXCLUDED.receiver_name OR receiving_orders.load_pallet_count IS DISTINCT FROM EXCLUDED.load_pallet_count OR receiving_orders.status IS DISTINCT FROM EXCLUDED.status OR receiving_orders.is_partialed IS DISTINCT FROM EXCLUDED.is_partialed OR receiving_orders.partialed_at IS DISTINCT FROM EXCLUDED.partialed_at OR receiving_orders.partialed_by IS DISTINCT FROM EXCLUDED.partialed_by OR receiving_orders.reopened_at IS DISTINCT FROM EXCLUDED.reopened_at OR receiving_orders.reopened_by IS DISTINCT FROM EXCLUDED.reopened_by OR receiving_orders.working_pallet_id IS DISTINCT FROM EXCLUDED.working_pallet_id OR receiving_orders.pallets IS DISTINCT FROM EXCLUDED.pallets OR receiving_orders.notes IS DISTINCT FROM EXCLUDED.notes OR receiving_orders.created_at IS DISTINCT FROM EXCLUDED.created_at OR receiving_orders.updated_at IS DISTINCT FROM EXCLUDED.updated_at OR receiving_orders.created_by IS DISTINCT FROM EXCLUDED.created_by OR receiving_orders.division IS DISTINCT FROM EXCLUDED.division OR receiving_orders.intake IS DISTINCT FROM EXCLUDED.intake OR receiving_orders.backorder_lines IS DISTINCT FROM EXCLUDED.backorder_lines OR receiving_orders.status_needs_review IS DISTINCT FROM EXCLUDED.status_needs_review`,
      [
        order.id, order.poNumber.trim(), order.receivedAt, order.vendor, order.orderNumber,
        order.carrierInbound, order.receiverName, order.loadPalletCount,
        await statusForSave(client, "receiving_orders", order.id, order.status, RECEIVING_STATUSES),
        order.isPartialed, order.partialedAt ?? null, order.partialedBy ?? null,
        order.reopenedAt ?? null, order.reopenedBy ?? null, order.workingPalletId,
        JSON.stringify(pallets === undefined ? [] : pallets), order.notes ?? null, order.createdAt ?? null,
        order.updatedAt ?? null, order.createdBy ?? null, asDivision(order.division),
        order.intake ?? null, JSON.stringify(backorder === undefined ? [] : backorder),
        !RECEIVING_STATUSES.has(order.status),
      ],
    );
  }

  for (const document of parsed.purchaseDocuments ?? []) {
    await client.query(
      `INSERT INTO purchase_documents (
         id, purchase_order_number, kind, original_name, mime_type, size,
         prices_redacted, recognition_source, recognition_note, job_id_number,
         lines, inbound_load_id, created_at, created_by, division
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (id) DO UPDATE SET
         purchase_order_number = EXCLUDED.purchase_order_number, kind = EXCLUDED.kind,
         original_name = EXCLUDED.original_name, mime_type = EXCLUDED.mime_type,
         size = EXCLUDED.size, prices_redacted = EXCLUDED.prices_redacted,
         recognition_source = EXCLUDED.recognition_source,
         recognition_note = EXCLUDED.recognition_note, job_id_number = EXCLUDED.job_id_number,
         lines = EXCLUDED.lines, inbound_load_id = EXCLUDED.inbound_load_id,
         created_at = EXCLUDED.created_at, created_by = EXCLUDED.created_by,
         division = EXCLUDED.division
       WHERE purchase_documents.purchase_order_number IS DISTINCT FROM EXCLUDED.purchase_order_number OR purchase_documents.kind IS DISTINCT FROM EXCLUDED.kind OR purchase_documents.original_name IS DISTINCT FROM EXCLUDED.original_name OR purchase_documents.mime_type IS DISTINCT FROM EXCLUDED.mime_type OR purchase_documents.size IS DISTINCT FROM EXCLUDED.size OR purchase_documents.prices_redacted IS DISTINCT FROM EXCLUDED.prices_redacted OR purchase_documents.recognition_source IS DISTINCT FROM EXCLUDED.recognition_source OR purchase_documents.recognition_note IS DISTINCT FROM EXCLUDED.recognition_note OR purchase_documents.job_id_number IS DISTINCT FROM EXCLUDED.job_id_number OR purchase_documents.lines IS DISTINCT FROM EXCLUDED.lines OR purchase_documents.inbound_load_id IS DISTINCT FROM EXCLUDED.inbound_load_id OR purchase_documents.created_at IS DISTINCT FROM EXCLUDED.created_at OR purchase_documents.created_by IS DISTINCT FROM EXCLUDED.created_by OR purchase_documents.division IS DISTINCT FROM EXCLUDED.division`,
      [
        document.id, document.purchaseOrderNumber, document.kind, document.originalName,
        document.mimeType, document.size, document.pricesRedacted, document.recognitionSource,
        document.recognitionNote ?? null, document.jobIdNumber ?? null,
        JSON.stringify(
          (await payloadForSave(
            client,
            "purchase_documents",
            document.id,
            "lines",
            document.lines ?? [],
            (original) => parseDocumentLinesResult(original).value ?? [],
            (original) => parseDocumentLinesResult(original).invalid,
          )) ?? [],
        ), document.inboundLoadId ?? null, document.createdAt,
        document.createdBy ?? null, asDivision(document.division),
      ],
    );
  }

  for (const order of parsed.shippingOrders) {
    const pallets =
      (await payloadForSave(
        client,
        "shipping_orders",
        order.id,
        "pallets",
        order.pallets ?? [],
        (original) => parseStoredPalletsResult(original).value,
        (original) => parseStoredPalletsResult(original).invalid,
      ));
    const delivery = await payloadForSave(
      client,
      "shipping_orders",
      order.id,
      "delivery",
      order.delivery ?? null,
      (original) => parseDeliveryResult(original).value ?? null,
      (original) => parseDeliveryResult(original).invalid,
    );
    const status = await statusForSave(
      client,
      "shipping_orders",
      order.id,
      order.status,
      SHIPPING_STATUSES,
    );
    await client.query(
      `INSERT INTO shipping_orders (
         id, shipped_at, customer, shipment_number, carrier_outbound, shipper_name,
         load_pallet_count, waiting_on_items, items_in_jeopardy, status, pallets,
         notes, delivery, created_at, updated_at, created_by, division, status_needs_review
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT (id) DO UPDATE SET
         shipped_at = EXCLUDED.shipped_at, customer = EXCLUDED.customer,
         shipment_number = EXCLUDED.shipment_number, carrier_outbound = EXCLUDED.carrier_outbound,
         shipper_name = EXCLUDED.shipper_name, load_pallet_count = EXCLUDED.load_pallet_count,
         waiting_on_items = EXCLUDED.waiting_on_items, items_in_jeopardy = EXCLUDED.items_in_jeopardy,
         status = EXCLUDED.status, pallets = EXCLUDED.pallets, notes = EXCLUDED.notes,
         delivery = EXCLUDED.delivery, created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at, created_by = EXCLUDED.created_by,
         division = EXCLUDED.division, status_needs_review = EXCLUDED.status_needs_review
       WHERE shipping_orders.shipped_at IS DISTINCT FROM EXCLUDED.shipped_at OR shipping_orders.customer IS DISTINCT FROM EXCLUDED.customer OR shipping_orders.shipment_number IS DISTINCT FROM EXCLUDED.shipment_number OR shipping_orders.carrier_outbound IS DISTINCT FROM EXCLUDED.carrier_outbound OR shipping_orders.shipper_name IS DISTINCT FROM EXCLUDED.shipper_name OR shipping_orders.load_pallet_count IS DISTINCT FROM EXCLUDED.load_pallet_count OR shipping_orders.waiting_on_items IS DISTINCT FROM EXCLUDED.waiting_on_items OR shipping_orders.items_in_jeopardy IS DISTINCT FROM EXCLUDED.items_in_jeopardy OR shipping_orders.status IS DISTINCT FROM EXCLUDED.status OR shipping_orders.pallets IS DISTINCT FROM EXCLUDED.pallets OR shipping_orders.notes IS DISTINCT FROM EXCLUDED.notes OR shipping_orders.delivery IS DISTINCT FROM EXCLUDED.delivery OR shipping_orders.created_at IS DISTINCT FROM EXCLUDED.created_at OR shipping_orders.updated_at IS DISTINCT FROM EXCLUDED.updated_at OR shipping_orders.created_by IS DISTINCT FROM EXCLUDED.created_by OR shipping_orders.division IS DISTINCT FROM EXCLUDED.division OR shipping_orders.status_needs_review IS DISTINCT FROM EXCLUDED.status_needs_review`,
      [
        order.id, order.shippedAt, order.customer, order.shipmentNumber, order.carrierOutbound,
        order.shipperName, order.loadPalletCount, order.waitingOnItems,
        JSON.stringify(order.itemsInJeopardy ?? []),
        status ?? order.status,
        JSON.stringify(pallets === undefined ? [] : pallets),
        order.notes ?? null,
        delivery == null ? null : JSON.stringify(delivery),
        order.createdAt ?? null, order.updatedAt ?? null, order.createdBy ?? null,
        asDivision(order.division),
        !SHIPPING_STATUSES.has(status ?? order.status),
      ],
    );
  }

  for (const order of parsed.customerOrders ?? []) {
    await client.query(
      `INSERT INTO customer_orders (
         id, order_number, customer, placed_by, notes, status, submitted_at,
         lines, print_batch, pick_request, created_at, updated_at, created_by, division
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (id) DO UPDATE SET
         order_number = EXCLUDED.order_number, customer = EXCLUDED.customer,
         placed_by = EXCLUDED.placed_by, notes = EXCLUDED.notes, status = EXCLUDED.status,
         submitted_at = EXCLUDED.submitted_at, lines = EXCLUDED.lines,
         print_batch = EXCLUDED.print_batch, pick_request = EXCLUDED.pick_request,
         created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at,
         created_by = EXCLUDED.created_by, division = EXCLUDED.division
       WHERE customer_orders.order_number IS DISTINCT FROM EXCLUDED.order_number OR customer_orders.customer IS DISTINCT FROM EXCLUDED.customer OR customer_orders.placed_by IS DISTINCT FROM EXCLUDED.placed_by OR customer_orders.notes IS DISTINCT FROM EXCLUDED.notes OR customer_orders.status IS DISTINCT FROM EXCLUDED.status OR customer_orders.submitted_at IS DISTINCT FROM EXCLUDED.submitted_at OR customer_orders.lines IS DISTINCT FROM EXCLUDED.lines OR customer_orders.print_batch IS DISTINCT FROM EXCLUDED.print_batch OR customer_orders.pick_request IS DISTINCT FROM EXCLUDED.pick_request OR customer_orders.created_at IS DISTINCT FROM EXCLUDED.created_at OR customer_orders.updated_at IS DISTINCT FROM EXCLUDED.updated_at OR customer_orders.created_by IS DISTINCT FROM EXCLUDED.created_by OR customer_orders.division IS DISTINCT FROM EXCLUDED.division`,
      [
        order.id, order.orderNumber, order.customer, order.placedBy, order.notes ?? null,
        order.status, order.submittedAt, JSON.stringify(order.lines), JSON.stringify(order.printBatch),
        JSON.stringify(order.pickRequest), order.createdAt ?? null, order.updatedAt ?? null,
        order.createdBy ?? null, asDivision(order.division),
      ],
    );
  }

  for (const cube of parsed.itemCubes) {
    await client.query(
      `INSERT INTO item_cubes (
         sku, description, length_inches, width_inches, height_inches,
         cubic_inches, units_per_case, cubed_at, cubed_by, division
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (division, sku) DO UPDATE SET
         description = EXCLUDED.description, length_inches = EXCLUDED.length_inches,
         width_inches = EXCLUDED.width_inches, height_inches = EXCLUDED.height_inches,
         cubic_inches = EXCLUDED.cubic_inches, units_per_case = EXCLUDED.units_per_case,
         cubed_at = EXCLUDED.cubed_at, cubed_by = EXCLUDED.cubed_by
       WHERE item_cubes.description IS DISTINCT FROM EXCLUDED.description OR item_cubes.length_inches IS DISTINCT FROM EXCLUDED.length_inches OR item_cubes.width_inches IS DISTINCT FROM EXCLUDED.width_inches OR item_cubes.height_inches IS DISTINCT FROM EXCLUDED.height_inches OR item_cubes.cubic_inches IS DISTINCT FROM EXCLUDED.cubic_inches OR item_cubes.units_per_case IS DISTINCT FROM EXCLUDED.units_per_case OR item_cubes.cubed_at IS DISTINCT FROM EXCLUDED.cubed_at OR item_cubes.cubed_by IS DISTINCT FROM EXCLUDED.cubed_by`,
      [
        cube.sku, cube.description, cube.lengthInches, cube.widthInches, cube.heightInches,
        cube.cubicInches, cube.unitsPerCase, cube.cubedAt, cube.cubedBy ?? null,
        asDivision(cube.division),
      ],
    );
  }
  const cubeKeys = parsed.itemCubes.map((cube) => `${asDivision(cube.division)}::${cube.sku}`);
  if (cubeKeys.length === 0) {
    await client.query("DELETE FROM item_cubes");
  } else {
    await client.query(
      `DELETE FROM item_cubes WHERE NOT ((division || '::' || sku) = ANY($1::text[]))`,
      [cubeKeys],
    );
  }

  const ledgerRow = parsed.licensePlateLedger ?? {
    nextOrdinal: 0,
    activeUsers: [],
    reservations: [],
  };
  const liveLedger = await client.query<{ next_ordinal: number; reservations: unknown }>(
    "SELECT next_ordinal, reservations FROM license_plate_ledger WHERE id = 1",
  );
  const plateFloor = licensePlateFloor(parsed);
  const nextOrdinal = Math.max(
    ledgerRow.nextOrdinal,
    Number(liveLedger.rows[0]?.next_ordinal ?? 0),
    plateFloor,
  );
  const reservations = await reservationsForSave(
    client,
    liveLedger.rows[0]?.reservations,
    ledgerRow.reservations ?? [],
  );
  await client.query(
    `INSERT INTO license_plate_ledger (id, next_ordinal, active_users, reservations)
     VALUES (1, $1, $2::jsonb, $3::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       next_ordinal = GREATEST(license_plate_ledger.next_ordinal, EXCLUDED.next_ordinal),
       active_users = EXCLUDED.active_users,
       reservations = EXCLUDED.reservations
       WHERE license_plate_ledger.next_ordinal IS DISTINCT FROM GREATEST(license_plate_ledger.next_ordinal, EXCLUDED.next_ordinal) OR license_plate_ledger.active_users IS DISTINCT FROM EXCLUDED.active_users OR license_plate_ledger.reservations IS DISTINCT FROM EXCLUDED.reservations`,
    [
      nextOrdinal,
      JSON.stringify(ledgerRow.activeUsers ?? []),
      JSON.stringify(reservations),
    ],
  );

  const plateRows = licensePlateRegistryRows(parsed);
  for (const row of plateRows) {
    await client.query(
      `INSERT INTO license_plate_registry (number, owner_kind, owner_id) VALUES ($1, $2, $3)
       ON CONFLICT (number) DO UPDATE SET
         owner_kind = EXCLUDED.owner_kind,
         owner_id = EXCLUDED.owner_id
       WHERE license_plate_registry.owner_kind IS DISTINCT FROM EXCLUDED.owner_kind OR license_plate_registry.owner_id IS DISTINCT FROM EXCLUDED.owner_id`,
      [row.number, row.ownerKind, row.ownerId],
    );
  }
  if (plateRows.length === 0) {
    await client.query("DELETE FROM license_plate_registry");
  } else {
    await client.query(
      "DELETE FROM license_plate_registry WHERE NOT (number = ANY($1::text[]))",
      [plateRows.map((row) => row.number)],
    );
  }

  for (const transfer of parsed.siteTransfers ?? []) {
    await client.query(
      `INSERT INTO site_transfers (
         id, division, status, sku, batch, quantity, source_site_id, source_location_id,
         destination_site_id, destination_location_id, ordered_by, ordered_at, notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division, status = EXCLUDED.status, sku = EXCLUDED.sku,
         batch = EXCLUDED.batch, quantity = EXCLUDED.quantity,
         source_site_id = EXCLUDED.source_site_id, source_location_id = EXCLUDED.source_location_id,
         destination_site_id = EXCLUDED.destination_site_id,
         destination_location_id = EXCLUDED.destination_location_id,
         ordered_by = EXCLUDED.ordered_by, ordered_at = EXCLUDED.ordered_at, notes = EXCLUDED.notes
       WHERE site_transfers.division IS DISTINCT FROM EXCLUDED.division OR site_transfers.status IS DISTINCT FROM EXCLUDED.status OR site_transfers.sku IS DISTINCT FROM EXCLUDED.sku OR site_transfers.batch IS DISTINCT FROM EXCLUDED.batch OR site_transfers.quantity IS DISTINCT FROM EXCLUDED.quantity OR site_transfers.source_site_id IS DISTINCT FROM EXCLUDED.source_site_id OR site_transfers.source_location_id IS DISTINCT FROM EXCLUDED.source_location_id OR site_transfers.destination_site_id IS DISTINCT FROM EXCLUDED.destination_site_id OR site_transfers.destination_location_id IS DISTINCT FROM EXCLUDED.destination_location_id OR site_transfers.ordered_by IS DISTINCT FROM EXCLUDED.ordered_by OR site_transfers.ordered_at IS DISTINCT FROM EXCLUDED.ordered_at OR site_transfers.notes IS DISTINCT FROM EXCLUDED.notes`,
      [
        transfer.id, asDivision(transfer.division), transfer.status, transfer.sku, transfer.batch,
        transfer.quantity, transfer.sourceSiteId, transfer.sourceLocationId,
        transfer.destinationSiteId, transfer.destinationLocationId, transfer.orderedBy,
        transfer.orderedAt, transfer.notes ?? null,
      ],
    );
  }

  for (const transfer of parsed.facilityTransfers ?? []) {
    await client.query(
      `INSERT INTO facility_transfers (
         id, division, status, trailer_code, source_site_id, destination_site_id,
         source_nomenclature, destination_nomenclature, loaded_by, loaded_at,
         received_by, received_at, notes, lines
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division, status = EXCLUDED.status, trailer_code = EXCLUDED.trailer_code,
         source_site_id = EXCLUDED.source_site_id, destination_site_id = EXCLUDED.destination_site_id,
         source_nomenclature = EXCLUDED.source_nomenclature,
         destination_nomenclature = EXCLUDED.destination_nomenclature,
         loaded_by = EXCLUDED.loaded_by, loaded_at = EXCLUDED.loaded_at,
         received_by = EXCLUDED.received_by, received_at = EXCLUDED.received_at,
         notes = EXCLUDED.notes, lines = EXCLUDED.lines
       WHERE facility_transfers.division IS DISTINCT FROM EXCLUDED.division OR facility_transfers.status IS DISTINCT FROM EXCLUDED.status OR facility_transfers.trailer_code IS DISTINCT FROM EXCLUDED.trailer_code OR facility_transfers.source_site_id IS DISTINCT FROM EXCLUDED.source_site_id OR facility_transfers.destination_site_id IS DISTINCT FROM EXCLUDED.destination_site_id OR facility_transfers.source_nomenclature IS DISTINCT FROM EXCLUDED.source_nomenclature OR facility_transfers.destination_nomenclature IS DISTINCT FROM EXCLUDED.destination_nomenclature OR facility_transfers.loaded_by IS DISTINCT FROM EXCLUDED.loaded_by OR facility_transfers.loaded_at IS DISTINCT FROM EXCLUDED.loaded_at OR facility_transfers.received_by IS DISTINCT FROM EXCLUDED.received_by OR facility_transfers.received_at IS DISTINCT FROM EXCLUDED.received_at OR facility_transfers.notes IS DISTINCT FROM EXCLUDED.notes OR facility_transfers.lines IS DISTINCT FROM EXCLUDED.lines`,
      [
        transfer.id, asDivision(transfer.division), transfer.status, transfer.trailerCode,
        transfer.sourceSiteId, transfer.destinationSiteId, transfer.sourceNomenclature,
        transfer.destinationNomenclature, transfer.loadedBy, transfer.loadedAt,
        transfer.receivedBy ?? null, transfer.receivedAt ?? null, transfer.notes ?? null,
        JSON.stringify(transfer.lines ?? []),
      ],
    );
  }

  for (const allocation of parsed.allocations ?? []) {
    await client.query(
      `INSERT INTO inventory_allocations (
         id, division, kind, status, sku, batch, quantity, location_id,
         receiving_order_id, case_id, inventory_item_id, picks, created_at,
         created_by, released_at, completed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16)
       ON CONFLICT (id) DO UPDATE SET
         division = EXCLUDED.division, kind = EXCLUDED.kind, status = EXCLUDED.status,
         sku = EXCLUDED.sku, batch = EXCLUDED.batch, quantity = EXCLUDED.quantity,
         location_id = EXCLUDED.location_id, receiving_order_id = EXCLUDED.receiving_order_id,
         case_id = EXCLUDED.case_id, inventory_item_id = EXCLUDED.inventory_item_id,
         picks = EXCLUDED.picks, created_at = EXCLUDED.created_at, created_by = EXCLUDED.created_by,
         released_at = EXCLUDED.released_at, completed_at = EXCLUDED.completed_at
       WHERE inventory_allocations.division IS DISTINCT FROM EXCLUDED.division OR inventory_allocations.kind IS DISTINCT FROM EXCLUDED.kind OR inventory_allocations.status IS DISTINCT FROM EXCLUDED.status OR inventory_allocations.sku IS DISTINCT FROM EXCLUDED.sku OR inventory_allocations.batch IS DISTINCT FROM EXCLUDED.batch OR inventory_allocations.quantity IS DISTINCT FROM EXCLUDED.quantity OR inventory_allocations.location_id IS DISTINCT FROM EXCLUDED.location_id OR inventory_allocations.receiving_order_id IS DISTINCT FROM EXCLUDED.receiving_order_id OR inventory_allocations.case_id IS DISTINCT FROM EXCLUDED.case_id OR inventory_allocations.inventory_item_id IS DISTINCT FROM EXCLUDED.inventory_item_id OR inventory_allocations.picks IS DISTINCT FROM EXCLUDED.picks OR inventory_allocations.created_at IS DISTINCT FROM EXCLUDED.created_at OR inventory_allocations.created_by IS DISTINCT FROM EXCLUDED.created_by OR inventory_allocations.released_at IS DISTINCT FROM EXCLUDED.released_at OR inventory_allocations.completed_at IS DISTINCT FROM EXCLUDED.completed_at`,
      [
        allocation.id, asDivision(allocation.division), allocation.kind, allocation.status,
        allocation.sku, allocation.batch ?? null, allocation.quantity, allocation.locationId,
        allocation.receivingOrderId ?? null, allocation.caseId ?? null,
        allocation.inventoryItemId ?? null, JSON.stringify(allocation.picks ?? []),
        allocation.createdAt, allocation.createdBy ?? null, allocation.releasedAt ?? null,
        allocation.completedAt ?? null,
      ],
    );
  }

  await deleteMissing(client, "inventory_allocations", (parsed.allocations ?? []).map((row) => row.id));
  await deleteMissing(client, "facility_transfers", (parsed.facilityTransfers ?? []).map((row) => row.id));
  await deleteMissing(client, "site_transfers", (parsed.siteTransfers ?? []).map((row) => row.id));
  await deleteMissing(client, "photos", parsed.photos.map((row) => row.id));
  await deleteMissing(client, "inventory_items", parsed.inventoryItems.map((row) => row.id));
  await deleteMissing(client, "receiving_orders", parsed.receivingOrders.map((row) => row.id));
  await deleteMissing(client, "customer_orders", (parsed.customerOrders ?? []).map((row) => row.id));
  await deleteMissing(client, "shipping_orders", parsed.shippingOrders.map((row) => row.id));
  await deleteMissing(client, "purchase_documents", (parsed.purchaseDocuments ?? []).map((row) => row.id));
  await deleteMissing(client, "purchase_orders", parsed.purchaseOrders.map((row) => row.id));
  await deleteMissing(client, "containers", parsed.containers.map((row) => row.id));
  await deleteMissing(client, "license_plates", parsed.licensePlates.map((row) => row.id));
  await deleteMissing(client, "locations", parsed.locations.map((row) => row.id));
  await deleteMissing(client, "bays", parsed.bays.map((row) => row.id));
  await deleteMissing(client, "aisles", parsed.aisles.map((row) => row.id));
  await deleteMissing(client, "zones", parsed.zones.map((row) => row.id));
  await deleteMissing(client, "buildings", parsed.buildings.map((row) => row.id));
  await deleteMissing(client, "trailers", parsed.trailers.map((row) => row.id));
  await deleteMissing(client, "sites", parsed.sites.map((row) => row.id));
  await deleteMissing(client, "rooms", parsed.rooms.map((row) => row.id));
  // Users are deactivated rather than deleted so actor foreign keys stay valid.
  const keptUsers = parsed.users.map((user) => user.id);
  if (keptUsers.length === 0) {
    await client.query("UPDATE users SET is_active = false WHERE is_active = true");
  } else {
    await client.query(
      "UPDATE users SET is_active = false WHERE is_active = true AND NOT (id = ANY($1::uuid[]))",
      [keptUsers],
    );
  }

  // Superseded quarantine rows stay after the owner is deleted. They are history.

  const referencedSites = await client.query<{ site_id: string }>(
    `SELECT DISTINCT site_id FROM inventory_transactions
     WHERE site_id IS NOT NULL AND NOT (site_id = ANY($1::uuid[]))`,
    [parsed.sites.map((site) => site.id)],
  );
  if ((referencedSites.rowCount ?? 0) > 0) {
    throw new Error("A site referenced by the stock log cannot be deleted.");
  }

  const storedTransactions = await client.query(
    "SELECT * FROM inventory_transactions ORDER BY occurred_at, id",
  );
  const partitionSource = {
    ...parsed,
    transactions: storedTransactions.rows.map(mapTransaction),
  };
  const documents = partitionSiteDatabases(partitionSource);
  const flagged = await client.query<{ removed_row: { id?: string; locationId?: string } | null }>(
    `SELECT removed_row
     FROM inventory_duplicate_merge_log
     WHERE notes = 'Site JSON stock line matches a live key. Live quantity was not changed. Review before combining.'`,
  );
  for (const document of documents) {
    const items = [...document.inventoryItems];
    for (const row of flagged.rows) {
      const line = row.removed_row;
      if (!line?.id || items.some((item) => item.id === line.id)) continue;
      const location = parsed.locations.find((entry) => entry.id === line.locationId);
      if (location?.siteId && location.siteId !== document.siteId) continue;
      items.push(line as (typeof items)[number]);
    }
    document.inventoryItems = items;
  }
  for (const document of documents) {
    const stored = await client.query<{ payload: unknown }>(
      "SELECT payload FROM site_databases WHERE database_name = $1",
      [document.databaseName],
    );
    const original = stored.rows[0]?.payload;
    if (original !== undefined) {
      try {
        parseSiteDatabase(original);
      } catch {
        await client.query(
          `INSERT INTO inventory_json_quarantine (owner_table, owner_id, field_name, payload, error)
           VALUES ('site_databases', $1, 'payload', $2::jsonb, $3)
           ON CONFLICT (owner_table, owner_id, field_name) DO UPDATE SET
             payload = EXCLUDED.payload,
             flagged_at = now()
           WHERE inventory_json_quarantine.superseded_at IS NULL
             AND inventory_json_quarantine.payload IS DISTINCT FROM EXCLUDED.payload`,
          [document.siteId, JSON.stringify(original), "Invalid site database payload"],
        );
      }
    }
    await client.query(
      `INSERT INTO site_databases (database_name, site_id, division, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (database_name) DO UPDATE SET
         site_id = EXCLUDED.site_id,
         division = EXCLUDED.division,
         payload = EXCLUDED.payload
       WHERE site_databases.site_id IS DISTINCT FROM EXCLUDED.site_id OR site_databases.division IS DISTINCT FROM EXCLUDED.division OR site_databases.payload IS DISTINCT FROM EXCLUDED.payload`,
      [document.databaseName, document.siteId, document.division, JSON.stringify(document)],
    );
  }
  const names = documents.map((document) => document.databaseName);
  if (names.length === 0) {
    await client.query("DELETE FROM site_databases");
  } else {
    await client.query(
      "DELETE FROM site_databases WHERE NOT (database_name = ANY($1::text[]))",
      [names],
    );
  }
}
