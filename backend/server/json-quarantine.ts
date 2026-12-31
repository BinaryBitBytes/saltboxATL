import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@/backend/server/atomic-write";
import { jsonDataDir } from "@/backend/server/json-store";
import {
  parseBackorderLinesResult,
  parseBuyerLinesResult,
  parseDeliveryResult,
  parseDocumentLinesResult,
  parseStoredPalletsResult,
  receivingStatusOrDraft,
  shippingStatusOrDraft,
  storedCartonsResult,
} from "@/backend/server/pg-mapper";
import type { InventorySystem } from "@/lib/inventory-schema";

export type JsonQuarantineEntry = {
  ownerTable: string;
  ownerId: string;
  fieldName: string;
  original: unknown;
  supersededAt?: string | null;
};

function quarantinePath(): string {
  return path.join(jsonDataDir(), "json-quarantine.json");
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

export async function readJsonQuarantine(): Promise<JsonQuarantineEntry[]> {
  try {
    const raw = await readFile(quarantinePath(), "utf8");
    const parsed = JSON.parse(raw) as { entries?: JsonQuarantineEntry[] };
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function writeJsonQuarantine(entries: JsonQuarantineEntry[]): Promise<void> {
  await mkdir(jsonDataDir(), { recursive: true });
  await writeFileAtomic(
    quarantinePath(),
    `${JSON.stringify({ entries }, null, 2)}\n`,
  );
}

function remember(
  entries: JsonQuarantineEntry[],
  ownerTable: string,
  ownerId: string,
  fieldName: string,
  original: unknown,
): void {
  const index = entries.findIndex(
    (entry) =>
      entry.ownerTable === ownerTable &&
      entry.ownerId === ownerId &&
      entry.fieldName === fieldName,
  );
  const next = { ownerTable, ownerId, fieldName, original };
  if (index >= 0) entries[index] = next;
  else entries.push(next);
}

/** Record invalid nested JSON without rewriting the source file. */
export async function captureJsonQuarantine(raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object") return;
  const root = raw as Record<string, unknown>;
  const entries = await readJsonQuarantine();
  const before = entries.length;

  const scan = (
    rows: unknown,
    ownerTable: string,
    fields: Array<{ name: string; invalid: (value: unknown) => boolean }>,
  ) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (typeof record.id !== "string") continue;
      for (const field of fields) {
        if (field.invalid(record[field.name] ?? record[field.name === "backorderLines" ? "backorder_lines" : field.name])) {
          remember(
            entries,
            ownerTable,
            record.id,
            field.name,
            record[field.name] ?? record.backorder_lines,
          );
        }
      }
    }
  };

  scan(root.inventoryItems, "inventory_items", [
    { name: "cartons", invalid: (value) => storedCartonsResult(value).invalid },
  ]);
  scan(root.receivingOrders, "receiving_orders", [
    { name: "pallets", invalid: (value) => parseStoredPalletsResult(value).invalid },
    { name: "backorderLines", invalid: (value) => parseBackorderLinesResult(value).invalid },
    {
      name: "status",
      invalid: (value) => typeof value === "string" && receivingStatusOrDraft(value) !== value,
    },
  ]);
  scan(root.shippingOrders, "shipping_orders", [
    { name: "pallets", invalid: (value) => parseStoredPalletsResult(value).invalid },
    { name: "delivery", invalid: (value) => parseDeliveryResult(value).invalid },
    {
      name: "status",
      invalid: (value) => typeof value === "string" && shippingStatusOrDraft(value) !== value,
    },
  ]);
  scan(root.purchaseOrders, "purchase_orders", [
    { name: "lines", invalid: (value) => parseBuyerLinesResult(value).invalid },
  ]);
  scan(root.purchaseDocuments, "purchase_documents", [
    { name: "lines", invalid: (value) => parseDocumentLinesResult(value).invalid },
  ]);

  if (entries.length !== before || entries.length > 0) {
    await writeJsonQuarantine(entries);
  }
}

function recoveredValue(entry: JsonQuarantineEntry): unknown {
  switch (`${entry.ownerTable}.${entry.fieldName}`) {
    case "inventory_items.cartons":
      return storedCartonsResult(entry.original).value ?? [];
    case "receiving_orders.pallets":
    case "shipping_orders.pallets":
      return parseStoredPalletsResult(entry.original).value;
    case "receiving_orders.backorderLines":
      return parseBackorderLinesResult(entry.original).value ?? [];
    case "receiving_orders.status":
    case "shipping_orders.status":
      return entry.original;
    case "shipping_orders.delivery":
      return parseDeliveryResult(entry.original).value ?? null;
    case "purchase_orders.lines":
      return parseBuyerLinesResult(entry.original).value ?? [];
    case "purchase_documents.lines":
      return parseDocumentLinesResult(entry.original).value ?? [];
    default:
      return entry.original;
  }
}

function recordList(
  system: InventorySystem,
  ownerTable: string,
): Array<Record<string, unknown>> | undefined {
  const value = (system as unknown as Record<string, unknown>)[
    ownerTable === "inventory_items"
      ? "inventoryItems"
      : ownerTable === "receiving_orders"
        ? "receivingOrders"
        : ownerTable === "shipping_orders"
          ? "shippingOrders"
          : ownerTable === "purchase_orders"
            ? "purchaseOrders"
            : "purchaseDocuments"
  ];
  return Array.isArray(value) ? (value as Array<Record<string, unknown>>) : undefined;
}

/** Put quarantined originals back unless the in-memory field was repaired. */
export async function restoreJsonQuarantine(system: InventorySystem): Promise<InventorySystem> {
  const entries = await readJsonQuarantine();
  if (entries.length === 0) return system;
  const next = structuredClone(system);
  const kept: JsonQuarantineEntry[] = [];
  for (const entry of entries) {
    const rows = recordList(next, entry.ownerTable);
    const row = rows?.find((record) => record.id === entry.ownerId);
    if (!row) {
      kept.push(entry);
      continue;
    }
    const field = entry.fieldName;
    if (entry.supersededAt) {
      kept.push(entry);
      continue;
    }
    if (sameJson(row[field], recoveredValue(entry))) {
      row[field] = entry.original;
      kept.push(entry);
    } else {
      kept.push({ ...entry, supersededAt: new Date().toISOString() });
    }
  }
  if (JSON.stringify(kept) !== JSON.stringify(entries)) await writeJsonQuarantine(kept);
  return next;
}
