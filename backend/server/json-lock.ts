import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";

const lockState = globalThis as typeof globalThis & { __saltboxJsonLock?: boolean };
const STALE_LOCK_MS = 30_000;

function jsonDataDir(): string {
  return process.env.SALTBOX_JSON_DATA_DIR?.trim() || path.join(process.cwd(), "data");
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function reclaimStaleLock(lockPath: string): Promise<void> {
  try {
    const info = await stat(lockPath);
    const raw = await readFile(lockPath, "utf8").catch(() => "");
    const pid = Number(raw.trim().split(/\s+/)[0]);
    const age = Date.now() - info.mtimeMs;
    if ((pid && !processAlive(pid)) || age > STALE_LOCK_MS) {
      await unlink(lockPath).catch(() => undefined);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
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
      await handle.writeFile(`${process.pid}\n`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await reclaimStaleLock(lockPath);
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
