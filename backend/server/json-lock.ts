import { mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";

const lockState = globalThis as typeof globalThis & { __saltboxJsonLock?: boolean };

function jsonDataDir(): string {
  return process.env.SALTBOX_JSON_DATA_DIR?.trim() || path.join(process.cwd(), "data");
}

/** Cross-process lock for JSON catalog and site-file commits. Reentrant in one process. */
export async function withJsonFileLock<T>(run: () => Promise<T>): Promise<T> {
  if (lockState.__saltboxJsonLock) return run();
  await mkdir(jsonDataDir(), { recursive: true });
  const lockPath = path.join(jsonDataDir(), ".inventory.lock");
  const started = Date.now();
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  while (!handle) {
    try {
      handle = await open(lockPath, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() - started > 15_000) {
        throw new Error("Timed out waiting for the inventory file lock.");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  lockState.__saltboxJsonLock = true;
  try {
    return await run();
  } finally {
    lockState.__saltboxJsonLock = false;
    await handle.close();
    await unlink(lockPath).catch(() => undefined);
  }
}
