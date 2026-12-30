import { createHash, createHmac } from "node:crypto";
import { sha256Hex, type BinaryObject, type BinaryStorageAdapter } from "@/backend/server/storage/types";

export type S3StorageConfig = {
  bucket: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

function hashHex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function amzDate(date: Date): { long: string; short: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { long: iso, short: iso.slice(0, 8) };
}

function encodeKey(key: string): string {
  return key
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()]
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => {
      const keyOrder = leftKey.localeCompare(rightKey);
      return keyOrder !== 0 ? keyOrder : leftValue.localeCompare(rightValue);
    })
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

export class S3CompatibleStorageAdapter implements BinaryStorageAdapter {
  readonly kind = "s3" as const;

  constructor(
    private readonly config: S3StorageConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private objectUrl(key: string): URL {
    const endpoint = this.config.endpoint.replace(/\/+$/, "");
    return new URL(`${endpoint}/${this.config.bucket}/${encodeKey(key)}`);
  }

  private async signedFetch(
    method: string,
    url: URL,
    body?: Uint8Array,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const now = amzDate(new Date());
    const payloadHash = hashHex(body ?? "");
    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": now.long,
    };
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers[name.toLowerCase()] = value;
    }
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames
      .map((name) => `${name}:${headers[name]}\n`)
      .join("");
    const canonicalRequest = [
      method,
      url.pathname,
      canonicalQuery(url),
      canonicalHeaders,
      signedHeaderNames.join(";"),
      payloadHash,
    ].join("\n");
    const credentialScope = `${now.short}/${this.config.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      now.long,
      credentialScope,
      hashHex(canonicalRequest),
    ].join("\n");
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.config.secretAccessKey}`, now.short), this.config.region), "s3"),
      "aws4_request",
    );
    const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`;
    const requestUrl = new URL(url.toString());
    requestUrl.search = canonicalQuery(url);
    return this.fetchImpl(requestUrl, {
      method,
      headers,
      body: body ? Buffer.from(body) : undefined,
    });
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const response = await this.signedFetch("PUT", this.objectUrl(key), bytes, {
      "content-type": "application/octet-stream",
    });
    if (!response.ok) {
      throw new Error(`Object storage put failed (${response.status}).`);
    }
  }

  async get(key: string): Promise<Uint8Array> {
    const response = await this.signedFetch("GET", this.objectUrl(key));
    if (response.status === 404) {
      const error = new Error("ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    if (!response.ok) {
      throw new Error(`Object storage get failed (${response.status}).`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const response = await this.signedFetch("DELETE", this.objectUrl(key));
    if (!response.ok && response.status !== 404) {
      throw new Error(`Object storage delete failed (${response.status}).`);
    }
  }

  async exists(key: string): Promise<boolean> {
    const response = await this.signedFetch("HEAD", this.objectUrl(key));
    if (response.status === 404) return false;
    if (!response.ok) {
      throw new Error(`Object storage exists failed (${response.status}).`);
    }
    return true;
  }

  async list(prefix = ""): Promise<BinaryObject[]> {
    const endpoint = this.config.endpoint.replace(/\/+$/, "");
    const keys: string[] = [];
    let continuation: string | undefined;
    do {
      const url = new URL(`${endpoint}/${this.config.bucket}`);
      url.searchParams.set("list-type", "2");
      if (prefix) url.searchParams.set("prefix", prefix);
      if (continuation) url.searchParams.set("continuation-token", continuation);
      const response = await this.signedFetch("GET", url);
      if (!response.ok) {
        throw new Error(`Object storage list failed (${response.status}).`);
      }
      const xml = await response.text();
      keys.push(...[...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1] ?? ""));
      const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      const next = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      if (truncated && !next?.[1]) {
        throw new Error("Object storage list was truncated without a continuation token.");
      }
      continuation = truncated ? next?.[1] : undefined;
    } while (continuation);
    const objects: BinaryObject[] = [];
    for (const key of keys) {
      if (!key) continue;
      const bytes = await this.get(key);
      objects.push({ key, size: bytes.byteLength, sha256: sha256Hex(bytes) });
    }
    return objects.sort((left, right) => left.key.localeCompare(right.key));
  }
}

function saltboxObjectStorageTouched(): boolean {
  return [
    "SALTBOX_OBJECT_STORAGE_BUCKET",
    "SALTBOX_OBJECT_STORAGE_ENDPOINT",
    "SALTBOX_OBJECT_STORAGE_REGION",
    "SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID",
    "SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY",
  ].some((name) => Boolean(process.env[name]?.trim()));
}

export function readS3StorageConfig(): S3StorageConfig | null {
  if (!saltboxObjectStorageTouched()) return null;
  const bucket = process.env.SALTBOX_OBJECT_STORAGE_BUCKET?.trim();
  const endpoint =
    process.env.SALTBOX_OBJECT_STORAGE_ENDPOINT?.trim() ||
    process.env.AWS_ENDPOINT_URL_S3?.trim();
  const accessKeyId =
    process.env.SALTBOX_OBJECT_STORAGE_ACCESS_KEY_ID?.trim() ||
    process.env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey =
    process.env.SALTBOX_OBJECT_STORAGE_SECRET_ACCESS_KEY?.trim() ||
    process.env.AWS_SECRET_ACCESS_KEY?.trim();
  const region =
    process.env.SALTBOX_OBJECT_STORAGE_REGION?.trim() ||
    process.env.AWS_REGION?.trim() ||
    "us-east-2";
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "Object storage is partially configured. Set SALTBOX_OBJECT_STORAGE_BUCKET, endpoint, access key, and secret together, or leave all of them unset.",
    );
  }
  return { bucket, endpoint, region, accessKeyId, secretAccessKey };
}
