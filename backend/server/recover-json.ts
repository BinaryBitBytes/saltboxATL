import {
  InventorySystemSchema,
  ReceivingOrderStatusSchema,
  ShippingOrderStatusSchema,
  type InventorySystem,
} from "@/lib/inventory-schema";
import {
  parseBackorderLinesResult,
  parseBuyerLinesResult,
  parseDeliveryResult,
  parseDocumentLinesResult,
  parseStoredPalletsResult,
  storedCartonsResult,
} from "@/backend/server/pg-mapper";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Keep the store readable: drop only the in-memory view of invalid nested JSON and flag it. */
export function recoverInventoryJson(raw: unknown): InventorySystem {
  const root = asRecord(raw) ?? {};
  const next = structuredClone(root);

  if (Array.isArray(next.inventoryItems)) {
    next.inventoryItems = next.inventoryItems.map((entry) => {
      const item = asRecord(entry);
      if (!item) return entry;
      const cartons = storedCartonsResult(item.cartons);
      if (cartons.invalid) {
        console.error("Flagged invalid JSON cartons.", { itemId: item.id, error: cartons.error });
        return { ...item, cartons: cartons.value ?? [] };
      }
      return item;
    });
  }

  if (Array.isArray(next.receivingOrders)) {
    next.receivingOrders = next.receivingOrders.map((entry) => {
      const order = asRecord(entry);
      if (!order) return entry;
      const pallets = parseStoredPalletsResult(order.pallets);
      const backorder = parseBackorderLinesResult(
        "backorderLines" in order ? order.backorderLines : order.backorder_lines,
      );
      const status = ReceivingOrderStatusSchema.safeParse(order.status);
      if (pallets.invalid || backorder.invalid || !status.success) {
        console.error("Flagged invalid receiving JSON.", {
          orderId: order.id,
          pallets: pallets.error,
          backorder: backorder.error,
          status: status.success ? undefined : order.status,
        });
      }
      return {
        ...order,
        pallets: pallets.value,
        backorderLines: backorder.value ?? [],
        status: status.success ? status.data : "draft",
      };
    });
  }

  if (Array.isArray(next.shippingOrders)) {
    next.shippingOrders = next.shippingOrders.map((entry) => {
      const order = asRecord(entry);
      if (!order) return entry;
      const pallets = parseStoredPalletsResult(order.pallets);
      const delivery = parseDeliveryResult(order.delivery);
      const status = ShippingOrderStatusSchema.safeParse(order.status);
      if (pallets.invalid || delivery.invalid || !status.success) {
        console.error("Flagged invalid shipping JSON.", {
          orderId: order.id,
          pallets: pallets.error,
          delivery: delivery.error,
          status: status.success ? undefined : order.status,
        });
      }
      return {
        ...order,
        pallets: pallets.value,
        delivery: delivery.value,
        status: status.success ? status.data : "draft",
      };
    });
  }

  if (Array.isArray(next.purchaseOrders)) {
    next.purchaseOrders = next.purchaseOrders.map((entry) => {
      const order = asRecord(entry);
      if (!order) return entry;
      const lines = parseBuyerLinesResult(order.lines);
      if (lines.invalid) {
        console.error("Flagged invalid purchase-order lines.", { orderId: order.id });
        return { ...order, lines: lines.value ?? [] };
      }
      return order;
    });
  }

  if (Array.isArray(next.purchaseDocuments)) {
    next.purchaseDocuments = next.purchaseDocuments.map((entry) => {
      const document = asRecord(entry);
      if (!document) return entry;
      const lines = parseDocumentLinesResult(document.lines);
      if (lines.invalid) {
        console.error("Flagged invalid purchase-document lines.", { documentId: document.id });
        return { ...document, lines: lines.value ?? [] };
      }
      return document;
    });
  }

  return InventorySystemSchema.parse(next);
}
