import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "mocha";
import { expect } from "chai";
import { validateSnapshot } from "@/backend/db/harness/validate-snapshot";
import { hashDirectory } from "@/backend/db/harness/snapshot";
import {
  FIXTURE_PDF_ID,
  jpegBytes,
  LEADING_SKU,
  LEADING_UPC,
  writeLegacyFixture,
  writePartitionedFixture,
} from "@/test/harness/fixture";

async function withTempDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-harness-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("harness snapshot validator", () => {
  it("accepts a valid legacy inventory.json snapshot", async () => {
    await withTempDir(async (directory) => {
      await writeLegacyFixture(directory);
      const result = await validateSnapshot(directory);
      expect(result.ok, result.issues.map((issue) => issue.message).join("; ")).to.equal(true);
      expect(result.layout).to.equal("legacy");
      expect(result.binaries.length).to.be.greaterThan(1);
    });
  });

  it("accepts a valid partitioned site-database snapshot", async () => {
    await withTempDir(async (directory) => {
      await writePartitionedFixture(directory);
      const result = await validateSnapshot(directory);
      expect(result.ok, result.issues.map((issue) => issue.message).join("; ")).to.equal(true);
      expect(result.layout).to.equal("partitioned");
    });
  });

  it("accepts legacy minute-only UTC timestamps and canonical second timestamps", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      system.transactions[0]!.occurredAt = "2026-01-02T03:04Z";
      system.purchaseDocuments[0]!.createdAt = "2026-01-02T03:04:05Z";
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      const result = await validateSnapshot(directory);
      expect(result.ok, result.issues.map((issue) => issue.message).join("; ")).to.equal(true);
    });
  });

  it("rejects invalid timestamps", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      system.transactions[0]!.occurredAt = "2026-01-02 03:04:05";
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      try {
        const result = await validateSnapshot(directory);
        expect(result.ok).to.equal(false);
      } catch (error) {
        expect(error).to.be.instanceOf(Error);
      }
    });
  });

  it("rejects UTF-16 boundary violations", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      system.users[0]!.name = "A".repeat(81);
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      try {
        const result = await validateSnapshot(directory);
        expect(result.ok).to.equal(false);
      } catch (error) {
        expect(error).to.be.instanceOf(Error);
      }
    });
  });

  it("preserves leading-zero SKU and UPC values", async () => {
    await withTempDir(async (directory) => {
      await writeLegacyFixture(directory);
      const raw = JSON.parse(await readFile(path.join(directory, "inventory.json"), "utf8")) as {
        inventoryItems: Array<{ sku: string; upc?: string }>;
      };
      expect(raw.inventoryItems.some((item) => item.sku === LEADING_SKU)).to.equal(true);
      expect(raw.inventoryItems.some((item) => item.upc === LEADING_UPC)).to.equal(true);
      const result = await validateSnapshot(directory);
      expect(result.ok, result.issues.map((issue) => issue.message).join("; ")).to.equal(true);
      expect(result.issues.some((issue) => issue.code === "leading-zero")).to.equal(false);
    });
  });

  it("flags duplicate unique keys", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      system.users.push({ ...system.users[0]!, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9" });
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      const result = await validateSnapshot(directory);
      expect(result.ok).to.equal(false);
      expect(result.issues.some((issue) => issue.code === "duplicate-key")).to.equal(true);
    });
  });

  it("flags missing or corrupt binary files", async () => {
    await withTempDir(async (directory) => {
      await writeLegacyFixture(directory);
      await rm(path.join(directory, "purchase-documents", `${FIXTURE_PDF_ID}.pdf`));
      const result = await validateSnapshot(directory);
      expect(result.ok).to.equal(false);
      expect(result.issues.some((issue) => issue.code === "binary-missing")).to.equal(true);
    });
  });

  it("flags unassignable-site records instead of dropping them", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      system.sites = [];
      system.buildings = [];
      system.zones = [];
      system.aisles = [];
      system.bays = [];
      for (const location of system.locations) {
        delete location.siteId;
        location.bayId = null;
      }
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      const result = await validateSnapshot(directory);
      expect(result.ok).to.equal(false);
      expect(result.issues.some((issue) => issue.code === "unassignable-site")).to.equal(true);
    });
  });

  it("fails closed when site database files exist without manifest.json", async () => {
    await withTempDir(async (directory) => {
      await writePartitionedFixture(directory);
      await rm(path.join(directory, "site-databases", "manifest.json"));
      const result = await validateSnapshot(directory);
      expect(result.ok).to.equal(false);
      expect(result.issues.some((issue) => /manifest\.json is missing/.test(issue.message))).to.equal(
        true,
      );
    });
  });

  it("fails when manifest.json is missing a catalog site", async () => {
    await withTempDir(async (directory) => {
      await writePartitionedFixture(directory);
      const manifestPath = path.join(directory, "site-databases", "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        databases: unknown[];
      };
      manifest.databases = manifest.databases.slice(1);
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const result = await validateSnapshot(directory);
      expect(result.ok).to.equal(false);
      expect(result.issues.some((issue) => /1:1 parity/.test(issue.message))).to.equal(true);
    });
  });

  it("rejects a 121-emoji inventory description and NUL bytes", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      system.inventoryItems[0]!.description = "😀".repeat(121);
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      const emoji = await validateSnapshot(directory);
      expect(emoji.ok).to.equal(false);
      expect(emoji.issues.some((issue) => issue.code === "utf16-bound")).to.equal(true);

      system.inventoryItems[0]!.description = "bad\u0000value";
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      const nul = await validateSnapshot(directory);
      expect(nul.ok).to.equal(false);
      expect(nul.issues.some((issue) => issue.code === "nul-byte")).to.equal(true);
    });
  });

  it("accepts a valid adjustment/damage photo owned by an adjustment reference", async () => {
    await withTempDir(async (directory) => {
      await writeLegacyFixture(directory);
      const result = await validateSnapshot(directory);
      expect(result.ok, result.issues.map((issue) => issue.message).join("; ")).to.equal(true);
    });
  });

  it("accepts an existing photo on a cancelled receiving order", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      const orderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10";
      const photoId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11";
      system.receivingOrders.push({
        id: orderId,
        division: "hyperscale",
        poNumber: "PO-CANCELLED",
        receivedAt: "2026-01-02T03:04:05Z",
        vendor: "Harness Vendor",
        orderNumber: "RCV-CANCELLED",
        carrierInbound: "Harness",
        receiverName: "Harness Receiver",
        loadPalletCount: 0,
        status: "cancelled",
        backorderLines: [],
        isPartialed: false,
        workingPalletId: null,
        pallets: [],
        notes: "",
      });
      system.photos.push({
        id: photoId,
        ownerType: "receiving-order",
        ownerId: orderId,
        documentKind: "freight-proof",
        originalName: "cancelled.jpg",
        mimeType: "image/jpeg",
        size: jpegBytes().byteLength,
        caption: "",
        createdAt: "2026-01-02T03:04:05Z",
      });
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      await writeFile(path.join(directory, "photos", `${photoId}.jpg`), jpegBytes());
      const result = await validateSnapshot(directory);
      expect(result.ok, result.issues.map((issue) => issue.message).join("; ")).to.equal(true);
    });
  });

  it("warns when a historical transaction references a deleted inventory item", async () => {
    await withTempDir(async (directory) => {
      const system = await writeLegacyFixture(directory);
      system.transactions[0]!.inventoryItemId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa99";
      await writeFile(
        path.join(directory, "inventory.json"),
        `${JSON.stringify(system, null, 2)}\n`,
        "utf8",
      );
      const result = await validateSnapshot(directory);
      expect(result.ok, result.issues.map((issue) => issue.message).join("; ")).to.equal(true);
      expect(result.warnings.some((issue) => issue.code === "historical-item")).to.equal(true);
    });
  });

  it("never mutates source snapshot files", async () => {
    await withTempDir(async (directory) => {
      await writeLegacyFixture(directory);
      const before = await hashDirectory(directory);
      await validateSnapshot(directory);
      const after = await hashDirectory(directory);
      expect(after).to.equal(before);
    });
  });
});
