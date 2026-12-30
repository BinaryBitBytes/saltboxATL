import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "mocha";
import { expect } from "chai";
import { assertExportTarget } from "@/backend/db/harness/export-json";

describe("harness JSON export target", () => {
  it("requires an explicit output directory", async () => {
    try {
      await assertExportTarget(undefined);
      expect.fail("missing output directory should fail");
    } catch (error) {
      expect(error).to.be.instanceOf(Error);
      expect((error as Error).message).to.match(/explicit output directory/);
    }
  });

  it("refuses to overwrite a non-empty output directory without --overwrite", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-export-"));
    try {
      await writeFile(path.join(directory, "inventory.json"), "{}\n", "utf8");
      try {
        await assertExportTarget(directory, false);
        expect.fail("overwrite should be refused");
      } catch (error) {
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.match(/Refusing to overwrite/);
      }
      const allowed = await assertExportTarget(directory, true);
      expect(allowed).to.equal(path.resolve(directory));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts an empty output directory", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-export-empty-"));
    try {
      await mkdir(directory, { recursive: true });
      const allowed = await assertExportTarget(directory, false);
      expect(allowed).to.equal(path.resolve(directory));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
