import { batchIdentity, skuIdentity } from "@/lib/inventory/normalize";

export function inventoryKey(
  sku: string,
  batch: string | null,
  locationId: string,
): string {
  return `${skuIdentity(sku)}::${batchIdentity(batch)}::${locationId}`;
}
