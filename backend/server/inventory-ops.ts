import { createId } from "@/backend/server/helperUtils";
import type {
  CaseItem,
  InventoryItem,
  Pallet,
  ReceivingOrder,
  ShippingPick,
} from "@/lib/inventory-schema";
import {
  applyInventoryDetails,
  inventoryDetailsDiffer,
  type InventoryLineDetails,
} from "@/lib/inventory/details";
import { inventoryKey } from "@/lib/inventory/keys";
import { DuplicateInventoryError } from "@/backend/server/persist-errors";
import { normalizeBatch, normalizeSku, normalizeUpc } from "@/lib/inventory/normalize";
import {
  assertDamageChangesBalance,
  resolveDamageHoldLocation,
} from "@/lib/inventory/damage";
import { ValidationError } from "@/lib/validation/errors";
import {
  assertEnoughOnHand,
  assertFiniteQuantity,
  assertPositiveQuantity,
  assertStockDoesNotGoNegative,
  findInventoryLine,
} from "@/lib/validation/inventory-guards";

export { inventoryKey };

export type StockChange = {
  inventoryItemId: string;
  sku: string;
  upc?: string;
  batch: string | null;
  locationId: string;
  destinationLocationId?: string;
  quantityDelta: number;
  quantityBefore: number;
  quantityAfter: number;
  description?: string;
  cubeForced?: boolean;
};

export function caseItemAttributesFromInbound(
  orders: ReceivingOrder[],
  sku: string,
  batch: string | null,
): { manufacturer: string; color: string | null } {
  let manufacturer = "";
  let color: string | null = null;
  for (const order of orders) {
    if (order.status === "cancelled") continue;
    for (const pallet of order.pallets) {
      for (const item of pallet.cases) {
        if (item.sku !== sku) continue;
        if ((item.batch ?? null) !== (batch ?? null)) continue;
        manufacturer = item.manufacturer ?? "";
        color = item.color ?? null;
      }
    }
  }
  return { manufacturer, color };
}

export function recountPallet(pallet: Pallet): Pallet {
  const skus = new Set(pallet.cases.map((item) => item.sku));
  return {
    ...pallet,
    cubeRoute: pallet.cubeRoute ?? null,
    actualCaseCount: pallet.cases.length,
    actualSkuCount: skus.size,
  };
}

function itemMap(items: InventoryItem[], key?: string) {
  const map = new Map<string, InventoryItem>();
  const duplicates = new Set<string>();
  for (const item of items) {
    const itemKey = inventoryKey(item.sku, item.batch, item.locationId);
    if (map.has(itemKey)) duplicates.add(itemKey);
    map.set(itemKey, item);
  }
  if (key && duplicates.has(key)) {
    const item = map.get(key);
    throw new DuplicateInventoryError(
      `Duplicate inventory lines share SKU ${item?.sku ?? ""}, batch ${item?.batch ?? ""}, and location ${item?.locationId ?? ""}.`,
    );
  }
  return map;
}

export function addQuantity(
  items: InventoryItem[],
  input: {
    sku: string;
    upc?: string;
    batch: string | null;
    locationId: string;
    quantity: number;
    description?: string;
    details?: InventoryLineDetails;
    now: string;
  },
): { items: InventoryItem[]; change: StockChange } {
  assertPositiveQuantity(input.quantity);
  input = {
    ...input,
    sku: normalizeSku(input.sku),
    batch: normalizeBatch(input.batch),
    upc: normalizeUpc(input.upc),
  };
  const key = inventoryKey(input.sku, input.batch, input.locationId);
  const map = itemMap(items, key);
  const existing = map.get(key);

  if (existing) {
    const quantityBefore = existing.quantity;
    const quantityAfter = quantityBefore + input.quantity;
    const next: InventoryItem = applyInventoryDetails(
      {
        ...existing,
        quantity: quantityAfter,
        upc: existing.upc ?? input.upc,
        description: existing.description ?? input.description,
        lastMovedAt: input.now,
        updatedAt: input.now,
      },
      input.details,
    );
    return {
      items: items.map((item) => (item.id === next.id ? next : item)),
      change: {
        inventoryItemId: next.id,
        sku: next.sku,
        upc: next.upc,
        batch: next.batch,
        locationId: next.locationId,
        quantityDelta: input.quantity,
        quantityBefore,
        quantityAfter,
        description: next.description,
      },
    };
  }

  const created: InventoryItem = applyInventoryDetails(
    {
      id: createId(),
      sku: input.sku,
      upc: input.upc,
      batch: input.batch,
      locationId: input.locationId,
      quantity: input.quantity,
      description: input.description,
      manufacturer: "",
      color: null,
      fiber: null,
      lastMovedAt: input.now,
      updatedAt: input.now,
    },
    input.details,
  );
  return {
    items: [...items, created],
    change: {
      inventoryItemId: created.id,
      sku: created.sku,
      upc: created.upc,
      batch: created.batch,
      locationId: created.locationId,
      quantityDelta: input.quantity,
      quantityBefore: 0,
      quantityAfter: created.quantity,
      description: created.description,
    },
  };
}

export function putAwayCases(
  items: InventoryItem[],
  cases: CaseItem[],
  now: string,
): { items: InventoryItem[]; changes: StockChange[] } {
  let next = items;
  const changes: StockChange[] = [];

  for (const caseItem of cases) {
    if (!caseItem.putawayLocationId) {
      throw new Error(
        `SKU ${caseItem.sku} is missing a putaway location. Assign a bin before putting this case away.`,
      );
    }

    const result = addQuantity(next, {
      sku: caseItem.sku,
      upc: caseItem.upc,
      batch: caseItem.batch,
      locationId: caseItem.putawayLocationId,
      quantity: caseItem.quantityInCase,
      description: caseItem.description,
      details: {
        ...(caseItem.manufacturer ? { manufacturer: caseItem.manufacturer } : {}),
        ...(caseItem.color ? { color: caseItem.color } : {}),
        ...(caseItem.fiber ? { fiber: caseItem.fiber } : {}),
        ...(caseItem.cubeForced ? { cubeForced: true } : {}),
      },
      now,
    });
    next = result.items;
    changes.push({ ...result.change, cubeForced: caseItem.cubeForced === true });
  }

  return { items: next, changes };
}

export function setOnHandQuantity(
  items: InventoryItem[],
  input: {
    sku: string;
    upc?: string;
    batch: string | null;
    locationId: string;
    quantity: number;
    description?: string;
    details?: InventoryLineDetails;
    now: string;
  },
): { items: InventoryItem[]; change: StockChange | null } {
  assertFiniteQuantity(input.quantity);
  input = {
    ...input,
    sku: normalizeSku(input.sku),
    batch: normalizeBatch(input.batch),
    upc: normalizeUpc(input.upc),
  };
  const key = inventoryKey(input.sku, input.batch, input.locationId);
  const map = itemMap(items, key);
  const existing = map.get(key);

  if (!existing) {
    if (input.quantity === 0) {
      return { items, change: null };
    }
    const created: InventoryItem = applyInventoryDetails(
      {
        id: createId(),
        sku: input.sku,
        upc: input.upc,
        batch: input.batch,
        locationId: input.locationId,
        quantity: input.quantity,
        description: input.description,
        manufacturer: "",
        color: null,
        fiber: null,
        lastMovedAt: input.now,
        updatedAt: input.now,
      },
      input.details,
    );
    return {
      items: [...items, created],
      change: {
        inventoryItemId: created.id,
        sku: created.sku,
        upc: created.upc,
        batch: created.batch,
        locationId: created.locationId,
        quantityDelta: created.quantity,
        quantityBefore: 0,
        quantityAfter: created.quantity,
        description: created.description,
      },
    };
  }

  const detailsChanged = inventoryDetailsDiffer(existing, input.details);
  if (existing.quantity === input.quantity && !detailsChanged) {
    return { items, change: null };
  }

  const quantityBefore = existing.quantity;
  const quantityChanged = existing.quantity !== input.quantity;
  const next: InventoryItem = applyInventoryDetails(
    {
      ...existing,
      quantity: input.quantity,
      upc: existing.upc ?? input.upc,
      description: existing.description ?? input.description,
      lastMovedAt: quantityChanged ? input.now : existing.lastMovedAt,
      updatedAt: input.now,
    },
    input.details,
  );
  return {
    items: items.map((item) => (item.id === next.id ? next : item)),
    change: {
      inventoryItemId: next.id,
      sku: next.sku,
      upc: next.upc,
      batch: next.batch,
      locationId: next.locationId,
      quantityDelta: input.quantity - quantityBefore,
      quantityBefore,
      quantityAfter: input.quantity,
      description: next.description,
    },
  };
}

export function pickFromInventory(
  items: InventoryItem[],
  picks: ShippingPick[],
  now: string,
): {
  remaining: InventoryItem[];
  shippedCases: CaseItem[];
  changes: StockChange[];
} {
  const remaining = items.map((item) => ({ ...item }));
  const shippedCases: CaseItem[] = [];
  const changes: StockChange[] = [];

  for (const pick of picks) {
    const item = findInventoryLine(remaining, pick.inventoryItemId);
    assertPositiveQuantity(pick.quantity, "Pick quantity");
    assertEnoughOnHand(item.quantity, pick.quantity, item.sku);

    const quantityBefore = item.quantity;
    item.quantity -= pick.quantity;
    assertStockDoesNotGoNegative(quantityBefore, item.quantity);
    item.lastMovedAt = now;
    item.updatedAt = now;

    changes.push({
      inventoryItemId: item.id,
      sku: item.sku,
      upc: item.upc,
      batch: item.batch,
      locationId: item.locationId,
      quantityDelta: -pick.quantity,
      quantityBefore,
      quantityAfter: item.quantity,
      description: item.description,
    });

    shippedCases.push({
      id: createId(),
      upc: item.upc ?? item.sku,
      sku: item.sku,
      batch: item.batch,
      quantityInCase: pick.quantity,
      description: item.description ?? item.sku,
      manufacturer: item.manufacturer ?? "",
      color: item.color ?? null,
      fiber: item.fiber ?? null,
      putawayRoomId: null,
      putawayLocationId: item.locationId,
      putawayPostedAt: null,
    });
  }

  return { remaining, shippedCases, changes };
}

export function applyAdjustment(input: {
  items: InventoryItem[];
  target: InventoryItem;
  type: "overage" | "shortage" | "damage";
  quantity: number;
  now: string;
  damagedLocationId?: string;
}): { items: InventoryItem[]; changes: StockChange[] } {
  const { target, type, quantity, now, damagedLocationId } = input;
  assertPositiveQuantity(quantity, "Adjustment quantity");
  let items = input.items.map((item) =>
    item.id === target.id ? { ...item } : item,
  );
  const current = items.find((item) => item.id === target.id);
  if (!current) {
    throw new Error("Inventory line was not found.");
  }

  if (type !== "overage") {
    assertEnoughOnHand(current.quantity, quantity, current.sku);
  }

  if (type === "overage") {
    const result = addQuantity(items, {
      sku: current.sku,
      upc: current.upc,
      batch: current.batch,
      locationId: current.locationId,
      quantity,
      description: current.description,
      now,
    });
    return { items: result.items, changes: [result.change] };
  }

  const holdLocationId =
    type === "damage"
      ? resolveDamageHoldLocation(current.locationId, damagedLocationId)
      : undefined;

  const quantityBefore = current.quantity;
  current.quantity -= quantity;
  assertStockDoesNotGoNegative(quantityBefore, current.quantity);
  current.lastMovedAt = now;
  current.updatedAt = now;

  const outbound: StockChange = {
    inventoryItemId: current.id,
    sku: current.sku,
    upc: current.upc,
    batch: current.batch,
    locationId: current.locationId,
    quantityDelta: -quantity,
    quantityBefore,
    quantityAfter: current.quantity,
    description: current.description,
    destinationLocationId: holdLocationId,
  };

  if (holdLocationId) {
    const moved = addQuantity(items, {
      sku: current.sku,
      upc: current.upc,
      batch: current.batch,
      locationId: holdLocationId,
      quantity,
      description: current.description,
      details: {
        manufacturer: current.manufacturer ?? "",
        color: current.color ?? null,
        fiber: current.fiber ?? null,
      },
      now,
    });
    items = moved.items;
    moved.change.destinationLocationId = holdLocationId;
    const changes = [outbound, moved.change];
    assertDamageChangesBalance(changes);
    return { items, changes };
  }

  if (type === "damage") {
    assertDamageChangesBalance([outbound]);
  }

  return { items, changes: [outbound] };
}

export function moveQuantity(input: {
  items: InventoryItem[];
  source: InventoryItem;
  destinationLocationId: string;
  quantity: number;
  now: string;
}): { items: InventoryItem[]; changes: StockChange[] } {
  const { source, destinationLocationId, quantity, now } = input;
  assertPositiveQuantity(quantity, "Move quantity");
  if (source.locationId === destinationLocationId) {
    throw new ValidationError("Scan a different destination bin.");
  }
  assertEnoughOnHand(source.quantity, quantity, source.sku);

  const items = input.items.map((item) =>
    item.id === source.id ? { ...item } : item,
  );
  const current = items.find((item) => item.id === source.id);
  if (!current) {
    throw new ValidationError("Inventory line was not found.");
  }

  const quantityBefore = current.quantity;
  current.quantity -= quantity;
  assertStockDoesNotGoNegative(quantityBefore, current.quantity);
  current.lastMovedAt = now;
  current.updatedAt = now;

  const outbound: StockChange = {
    inventoryItemId: current.id,
    sku: current.sku,
    upc: current.upc,
    batch: current.batch,
    locationId: current.locationId,
    destinationLocationId,
    quantityDelta: -quantity,
    quantityBefore,
    quantityAfter: current.quantity,
    description: current.description,
  };

  const moved = addQuantity(items, {
    sku: current.sku,
    upc: current.upc,
    batch: current.batch,
    locationId: destinationLocationId,
    quantity,
    description: current.description,
    details: {
      manufacturer: current.manufacturer ?? "",
      color: current.color ?? null,
      fiber: current.fiber ?? null,
    },
    now,
  });
  moved.change.destinationLocationId = destinationLocationId;
  return { items: moved.items, changes: [outbound, moved.change] };
}
