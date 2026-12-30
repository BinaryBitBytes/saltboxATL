import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "mocha";
import { expect } from "chai";
import { LocalDiskStorageAdapter } from "@/backend/server/storage/local-disk";
import { S3CompatibleStorageAdapter } from "@/backend/server/storage/s3";
import {
  createBinaryStorageAdapter,
  documentObjectKey,
  objectStorageConfigured,
  photoObjectKey,
  resetBinaryStorageForTests,
} from "@/backend/server/storage";
import { jpegBytes, pdfBytes } from "@/test/harness/fixture";

describe("binary storage adapter", () => {
  it("round-trips PDFs, redacted PDFs, and photos on local disk and builds a SHA-256 manifest", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saltbox-store-"));
    try {
      const adapter = new LocalDiskStorageAdapter(directory);
      const pdfKey = documentObjectKey("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
      const redactedKey = documentObjectKey("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", true);
      const photoKey = photoObjectKey("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", "jpg");
      await adapter.put(pdfKey, pdfBytes());
      await adapter.put(redactedKey, pdfBytes());
      await adapter.put(photoKey, jpegBytes());
      expect(await adapter.exists(pdfKey)).to.equal(true);
      expect(Buffer.from(await adapter.get(redactedKey)).equals(Buffer.from(pdfBytes()))).to.equal(
        true,
      );
      const manifest = await adapter.list();
      expect(manifest.map((entry) => entry.key).sort()).to.deep.equal(
        [pdfKey, photoKey, redactedKey].sort(),
      );
      expect(manifest.every((entry) => entry.sha256.length === 64)).to.equal(true);
      await adapter.delete(photoKey);
      expect(await adapter.exists(photoKey)).to.equal(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("selects local disk unless bucket, endpoint, and credentials are all set", () => {
    const previous = {
      bucket: process.env.SALTBOX_OBJECT_STORAGE_BUCKET,
      endpoint: process.env.SALTBOX_OBJECT_STORAGE_ENDPOINT,
      key: process.env.SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID,
      secret: process.env.SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY,
    };
    delete process.env.SALTBOX_OBJECT_STORAGE_BUCKET;
    delete process.env.SALTBOX_OBJECT_STORAGE_ENDPOINT;
    delete process.env.SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID;
    delete process.env.SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY;
    resetBinaryStorageForTests();
    expect(objectStorageConfigured()).to.equal(false);
    expect(createBinaryStorageAdapter().kind).to.equal("local-disk");
    process.env.SALTBOX_OBJECT_STORAGE_BUCKET = "saltbox";
    process.env.SALTBOX_OBJECT_STORAGE_ENDPOINT = "https://example.invalid";
    process.env.SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID = "key";
    process.env.SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY = "secret";
    resetBinaryStorageForTests();
    expect(objectStorageConfigured()).to.equal(true);
    expect(createBinaryStorageAdapter().kind).to.equal("s3");
    delete process.env.SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY;
    resetBinaryStorageForTests();
    expect(() => createBinaryStorageAdapter()).to.throw(/partially configured/);
    delete process.env.SALTBOX_OBJECT_STORAGE_BUCKET;
    delete process.env.SALTBOX_OBJECT_STORAGE_ENDPOINT;
    delete process.env.SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID;
    process.env.AWS_ACCESS_KEY_ID = "unrelated";
    process.env.AWS_SECRET_ACCESS_KEY = "unrelated";
    resetBinaryStorageForTests();
    expect(createBinaryStorageAdapter().kind).to.equal("local-disk");
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    if (previous.bucket === undefined) delete process.env.SALTBOX_OBJECT_STORAGE_BUCKET;
    else process.env.SALTBOX_OBJECT_STORAGE_BUCKET = previous.bucket;
    if (previous.endpoint === undefined) delete process.env.SALTBOX_OBJECT_STORAGE_ENDPOINT;
    else process.env.SALTBOX_OBJECT_STORAGE_ENDPOINT = previous.endpoint;
    if (previous.key === undefined) delete process.env.SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID;
    else process.env.SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID = previous.key;
    if (previous.secret === undefined) delete process.env.SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY;
    else process.env.SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY = previous.secret;
    resetBinaryStorageForTests();
  });

  it("sorts SigV4 query parameters and rejects a truncated list without a continuation token", async () => {
    const urls: string[] = [];
    const adapter = new S3CompatibleStorageAdapter(
      {
        bucket: "saltbox",
        endpoint: "https://storage.example.invalid",
        region: "us-east-2",
        accessKeyId: "AKIATEST",
        secretAccessKey: "secret",
      },
      (async (input) => {
        urls.push(String(input));
        if (urls.length === 1) {
          return new Response(
            "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page-2</NextContinuationToken><Contents><Key>photos/a.jpg</Key></Contents></ListBucketResult>",
            { status: 200 },
          );
        }
        if (String(input).includes("continuation-token=page-2")) {
          return new Response(
            "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
            { status: 200 },
          );
        }
        return new Response(Buffer.from(jpegBytes()), { status: 200 });
      }) as typeof fetch,
    );
    await adapter.list("photos");
    const pageTwo = urls.find((url) => url.includes("continuation-token=page-2"));
    expect(pageTwo).to.be.a("string");
    const query = pageTwo!.split("?")[1] ?? "";
    expect(query.startsWith("continuation-token=")).to.equal(true);
    expect(query.indexOf("continuation-token=")).to.be.lessThan(query.indexOf("list-type="));
    expect(query.indexOf("list-type=")).to.be.lessThan(query.indexOf("prefix="));

    const broken = new S3CompatibleStorageAdapter(
      {
        bucket: "saltbox",
        endpoint: "https://storage.example.invalid",
        region: "us-east-2",
        accessKeyId: "AKIATEST",
        secretAccessKey: "secret",
      },
      (async () =>
        new Response("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>", {
          status: 200,
        })) as typeof fetch,
    );
    try {
      await broken.list("photos");
      expect.fail("truncated list without a continuation token should fail");
    } catch (error) {
      expect(error).to.be.instanceOf(Error);
      expect((error as Error).message).to.match(/continuation token/);
    }
  });

  it("signs S3-compatible requests without extra runtime dependencies", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const adapter = new S3CompatibleStorageAdapter(
      {
        bucket: "saltbox",
        endpoint: "https://storage.example.invalid",
        region: "us-east-2",
        accessKeyId: "AKIATEST",
        secretAccessKey: "secret",
      },
      (async (input, init) => {
        calls.push({ url: String(input), method: init?.method });
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    );
    await adapter.put("photos/demo.jpg", jpegBytes());
    expect(calls[0]?.method).to.equal("PUT");
    expect(calls[0]?.url).to.include("/saltbox/photos/demo.jpg");
  });
});
