/**
 * Stock and purchase-order identity helpers.
 * Identity is trim + case-insensitive. Display values and leading zeros stay intact.
 */

export function trimIdentity(value: string): string {
  return value.trim();
}

export function identityKey(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeSku(sku: string): string {
  return trimIdentity(sku);
}

export function skuIdentity(sku: string): string {
  return identityKey(sku);
}

export function normalizeBatch(batch: string | null | undefined): string | null {
  if (batch == null) return null;
  const trimmed = batch.trim();
  return trimmed ? trimmed : null;
}

export function batchIdentity(batch: string | null | undefined): string {
  return normalizeBatch(batch)?.toLowerCase() ?? "";
}

export function normalizeUpc(upc: string | null | undefined): string | undefined {
  if (upc == null) return undefined;
  const trimmed = upc.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizePurchaseOrderNumber(value: string): string {
  return value.trim();
}

export function purchaseOrderNumbersMatch(left: string, right: string): boolean {
  return identityKey(left) === identityKey(right);
}

export function stockIdentityKey(
  division: string | null | undefined,
  sku: string,
  batch: string | null | undefined,
  locationId: string,
): string {
  return `${division ?? "hyperscale"}::${skuIdentity(sku)}::${batchIdentity(batch)}::${locationId}`;
}
