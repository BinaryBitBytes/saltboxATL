import { describe, it } from "mocha";
import { expect } from "chai";
import { canonicalSystemHash } from "@/backend/db/harness/verify-parity";
import { createSeedSystem } from "@/backend/server/seed";
import type { InventorySystem } from "@/lib/inventory-schema";

function clone(system: InventorySystem): InventorySystem {
  return JSON.parse(JSON.stringify(system)) as InventorySystem;
}

describe("harness parity verifier", () => {
  it("treats equivalent UTC timestamp instants as the same hash", () => {
    const left = createSeedSystem();
    const right = clone(left);
    if (left.users[0]) {
      left.users[0].createdAt = "2026-01-02T03:04:05Z";
      right.users[0]!.createdAt = "2026-01-02T03:04:05.000Z";
    }
    left.inventoryItems[0]!.lastMovedAt = "2026-01-02T03:04:05Z";
    right.inventoryItems[0]!.lastMovedAt = "2026-01-02T03:04:05.000Z";
    expect(canonicalSystemHash(left)).to.equal(canonicalSystemHash(right));
  });

  it("is independent of collection sort order", () => {
    const left = createSeedSystem();
    const right = clone(left);
    right.locations = [...right.locations].reverse();
    right.inventoryItems = [...right.inventoryItems].reverse();
    expect(canonicalSystemHash(left)).to.equal(canonicalSystemHash(right));
  });

  it("redacts password hashes from the canonical digest", () => {
    const left = createSeedSystem();
    const right = clone(left);
    left.users.push({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8",
      name: "Hash User",
      username: "hashuser",
      email: "hashuser@saltbox.local",
      passwordHash: "scrypt:aaaa:bbbb",
      role: "user",
      isActive: true,
    });
    right.users.push({
      ...left.users[left.users.length - 1]!,
      passwordHash: "scrypt:cccc:dddd",
    });
    expect(canonicalSystemHash(left)).to.equal(canonicalSystemHash(right));
  });

  it("treats omitted default fields as the stored defaults", () => {
    const left = createSeedSystem();
    const right = clone(left);
    if (left.inventoryItems[0]) {
      delete (left.inventoryItems[0] as { manufacturer?: string }).manufacturer;
      right.inventoryItems[0]!.manufacturer = "";
    }
    if (left.users[0]) {
      left.users[0].createdAt = "2026-01-02T03:04:05.000Z";
      right.users[0]!.createdAt = "2026-01-02T03:04:05Z";
    }
    expect(canonicalSystemHash(left)).to.equal(canonicalSystemHash(right));
  });

  it("detects a mismatched SKU", () => {
    const left = createSeedSystem();
    const right = clone(left);
    right.inventoryItems[0]!.sku = "CHANGED-SKU";
    expect(canonicalSystemHash(left)).to.not.equal(canonicalSystemHash(right));
  });
});
